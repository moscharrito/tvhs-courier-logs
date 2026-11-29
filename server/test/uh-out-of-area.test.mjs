/* A delivery outside every zone, and who said yes to it.
 *
 * Addendum 2 clause 9: "Delivery destinations outside all established
 * delivery zones require prior University Health authorization. Approved
 * Out-of-Area deliveries shall be billed only in accordance with the
 * contracted Out-of-Area rate."
 *
 * Prior. So this is an operational flag before it is a billing one: the
 * approval has to exist before somebody drives forty miles, and the first
 * place the absence must show is the board, not a disputed invoice.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';
const ORDERS = `${UH}/orders`;

let srv;
let admin;
let courier;
let dischargeId;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    dischargeId = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'discharge').id;
    await admin.post('/api/users').send({ username: 'ooa.courier', name: 'OOA Courier', password: 'courier-pass-6', role: 'driver' });
    await admin.put('/api/users/ooa.courier/memberships/uh').send({ role: 'courier', settings: {} });
    courier = srv.agent();
    await courier.post('/api/login').send({ username: 'ooa.courier', password: 'courier-pass-6' });
});
afterAll(async () => { await srv.stop(); });

let seq = 0;
/** 78006 is Boerne: a real ZIP, and outside every zone in the bid table. */
async function order(zip = '78006', over = {}) {
    seq += 1;
    const res = await admin.post(ORDERS).send({
        siteId: dischargeId, serviceType: 'adhoc', recipientName: `Recipient ${seq}`,
        addressLine: `${seq} Far Away Road`, zip,
        description: 'Oral solids', quantity: 1, externalRef: `OOA-${seq}`, ...over,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

describe('an order outside every zone', () => {
    it('says it is waiting on an authorisation', async () => {
        /* On the order itself, so a board can show the ones nobody has
           approved rather than a dispatcher learning from an invoice. */
        const o = await order();
        expect(o.zone).toBeNull();
        expect(o.outOfArea).toMatchObject({ authorised: false, reference: '', authorisedBy: '' });
    });

    it('says nothing at all for an order inside a zone', async () => {
        /* A field that is present and false on every ordinary delivery is a
           field a screen has to explain away nine hundred times a day. */
        const o = await order('78215');
        expect(o.zone).not.toBeNull();
        expect(o.outOfArea).toBeNull();
    });

    it('records their reference, not a bare yes', async () => {
        /* A boolean would say an approval existed without saying how to find
           it, which is the half that matters when a line is disputed. */
        const o = await order();
        const res = await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({
            authorisedBy: 'Jason Wong', reference: 'Email 2 Oct, re: Boerne delivery',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.outOfArea).toMatchObject({
            authorised: true,
            authorisedBy: 'Jason Wong',
            reference: 'Email 2 Oct, re: Boerne delivery',
        });
        expect(res.body.outOfArea.authorisedAt).toBeTruthy();
    });

    it('insists on both the person and the reference', async () => {
        const o = await order();
        expect((await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({ authorisedBy: 'Jason Wong' })).status).toBe(400);
        expect((await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({ reference: 'RE: something' })).status).toBe(400);
        expect((await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({ authorisedBy: '', reference: '' })).status).toBe(400);
    });

    it('refuses one for a delivery that is inside a zone', async () => {
        /* Recording an approval nobody needed would put a reference on a line
           that was never out of area, which reads as a mistake later. */
        const o = await order('78215');
        const res = await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({
            authorisedBy: 'Jason Wong', reference: 'RE: nothing',
        });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('outOfArea.notApplicable');
    });

    it('is not a courier’s to grant', async () => {
        /* The driver is the one who would be doing the forty miles. */
        const o = await order();
        const res = await courier.post(`${ORDERS}/${o.id}/out-of-area`).send({
            authorisedBy: 'Myself', reference: 'I asked nobody',
        });
        expect(res.status).toBe(403);
    });

    it('writes who recorded it and what they recorded', async () => {
        const o = await order();
        await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({
            authorisedBy: 'Jason Wong', reference: 'Ticket 4412',
        });
        const audit = (await srv.core.client.execute({
            sql: "SELECT detail FROM audit_events WHERE action = 'order.outOfArea.authorised' AND entity_id = ? ORDER BY id DESC LIMIT 1",
            args: [String(o.id)],
        })).rows[0];
        /* Contract parameters rather than patient data, so the values are in
           the detail: a dispute turns on who recorded what and when. */
        expect(String(audit.detail)).toContain('Ticket 4412');
        expect(String(audit.detail)).toContain('Jason Wong');
    });
});

/* ------------------------------------------------------- and the invoice
 *
 * "Approved Out-of-Area deliveries shall be billed only in accordance with
 * the contracted Out-of-Area rate."
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS USED TO ASSERT THAT AN UNAPPROVED ONE WAS HELD BACK. Changed on 28
 * November 2026 at the business owner's instruction, after a draft invoice
 * showed thirty deliveries done, driven, paid for by us and billed to
 * nobody: "we need to be able to bill these out of area items, make it bill
 * every mile based on what we submitted in the BAFO."
 *
 * The clause has not changed and the risk has not gone: University Health
 * can query a line they never approved. What changed is who decides. Held
 * back, the decision was made by this code, silently, in our own disfavour,
 * every time an invoice was drafted. Billed and flagged, it is made by the
 * person issuing the invoice -- who can see how many lines and how much
 * money the question is worth before they send it.
 *
 * So the tests below are about the flag as much as the money. A bill
 * without the warning would be the version of this that starts an argument.
 */
const BAFO_PER_MILE = 1.95;

describe('billing one nobody approved', () => {
    /* A closed period: an invoice cannot be drafted for a day that has not
       finished. Each test takes its own, because an invoice may not overlap
       another and these three each want their own draft. */
    async function delivered(day, { miles = null } = {}) {
        const o = await order('78006', { serviceDate: day });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'assigned', courierUsername: 'ooa.courier' });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'picked_up', signedName: 'Tech' });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'delivered', signedName: 'Recipient' });
        if (miles !== null) {
            /* Written directly rather than through measureOutOfArea: this
               file is about clause 9, and mileage.test.mjs already proves
               the measurement. What matters here is that a number exists. */
            await srv.core.client.execute({
                sql: "UPDATE orders SET out_of_area_miles = ?, out_of_area_basis = 'gps-straight-line' WHERE id = ?",
                args: [miles, o.id],
            });
        }
        return o;
    }

    const draftFor = async (day) => {
        const invoice = await admin.post(`${UH}/invoices`).send({ from: day, to: day });
        expect(invoice.status, JSON.stringify(invoice.body)).toBe(201);
        return (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;
    };

    it('bills every mile at the BAFO rate, approval or no approval', async () => {
        const DAY = '2026-07-06';
        const o = await delivered(DAY, { miles: 12 });
        const detail = await draftFor(DAY);

        /* IT IS ON THE INVOICE. That is the change. */
        const line = detail.lines.find((l) => l.orderId === o.id);
        expect(line, 'the delivery happened and is not billed').toBeTruthy();
        expect(detail.exceptions.some((e) => e.orderId === o.id)).toBe(false);

        /* AT THE BAFO RATE, MULTIPLIED OUT. $1.95 a one-way loaded mile,
           from the Izy BAFO schedule in migration 0007. Asserted as the
           arithmetic rather than against a constant read from the same
           place the code reads it, so a wrong rate cannot agree with
           itself. 12 x 1.95 = 23.40. */
        expect(line.outOfAreaMiles).toBe(12);
        expect(line.outOfAreaCents).toBe(Math.round(12 * BAFO_PER_MILE * 100));
        expect(line.outOfAreaCents).toBe(2340);
    });

    it('says on the line, and above the total, that nobody approved it', async () => {
        const DAY = '2026-07-07';
        const o = await delivered(DAY, { miles: 10 });
        const detail = await draftFor(DAY);
        const line = detail.lines.find((l) => l.orderId === o.id);

        /* ON THE LINE, so it survives issuing: the note is stored, and the
           question "which of these might they refuse" is asked months
           later, when the draft can no longer be rebuilt. */
        expect(line.note).toMatch(/no University Health authorisation/i);
        expect(line.note).toMatch(/clause 9/);
        /* And the pricing basis still reads first. */
        expect(line.note).toMatch(/^Destination ZIP is outside the published zone list/);

        /* ABOVE THE TOTAL, because a note on one line out of nineteen
           hundred is not a warning anybody sees. */
        expect(detail.unauthorisedOutOfArea.count).toBe(1);
        expect(detail.unauthorisedOutOfArea.cents).toBe(line.amountCents);
    });

    it('says nothing of the kind once somebody has approved it', async () => {
        /* The control. Without it the two above would pass against a build
           that flagged every out-of-area delivery, approved or not, which
           would make the warning worthless by crying wolf on all of them. */
        const DAY = '2026-07-08';
        const o = await delivered(DAY, { miles: 10 });
        await admin.post(`${ORDERS}/${o.id}/out-of-area`).send({
            authorisedBy: 'Jason Wong', reference: 'Email 8 Jul',
        });
        const detail = await draftFor(DAY);
        const line = detail.lines.find((l) => l.orderId === o.id);
        expect(line.outOfAreaCents).toBe(1950);
        expect(line.note).not.toMatch(/no University Health authorisation/i);
        expect(detail.unauthorisedOutOfArea.count).toBe(0);
        expect(detail.unauthorisedOutOfArea.cents).toBe(0);
    });

    it('still holds back one with no distance, because zero miles is not a bill', async () => {
        /* THE ONE EXCEPTION THAT SURVIVES, and it is the one that has to.
           Per-mile billing with no miles is a line for $0.00, which looks
           settled and charges nothing -- the quiet write-off this change
           exists to stop, arriving by the other door.

           A courier who denied the location permission, or had no fix
           indoors, recorded no position and there is no road distance
           coming: a patient address may not be sent to the geocoder this
           system has. So it stays a person's decision. */
        const DAY = '2026-07-09';
        const o = await delivered(DAY);
        const detail = await draftFor(DAY);

        expect(detail.lines.some((l) => l.orderId === o.id)).toBe(false);
        const mine = detail.exceptions.filter((e) => e.orderId === o.id);
        expect(mine).toHaveLength(1);
        expect(mine[0].reason).toMatch(/no distance was recorded at the door/);
        /* And it is not counted as billed-but-unapproved, which it is not:
           it is not billed at all. */
        expect(detail.unauthorisedOutOfArea.count).toBe(0);
    });
});
