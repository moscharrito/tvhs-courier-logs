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

    it('still holds back one that cannot be measured at all, because zero miles is not a bill', async () => {
        /* THE ONE EXCEPTION THAT SURVIVES, and it is the one that has to.
           Per-mile billing with no miles is a line for $0.00, which looks
           settled and charges nothing -- the quiet write-off this change
           exists to stop, arriving by the other door.

           Reached only after BOTH measurements have been tried: no position
           recorded on arrival, and no located address either. */
        const DAY = '2026-07-09';
        const o = await delivered(DAY);
        const detail = await draftFor(DAY);

        expect(detail.lines.some((l) => l.orderId === o.id)).toBe(false);
        const mine = detail.exceptions.filter((e) => e.orderId === o.id);
        expect(mine).toHaveLength(1);
        /* The message names what is missing and what clears it, rather than
           describing the door. Until 29 November it said "no distance was
           recorded at the door" about every out-of-area delivery ever
           taken, which was true of all of them and useful about none. */
        expect(mine[0].reason).toMatch(/address lookup|no coordinates/i);
        /* And it is not counted as billed-but-unapproved, which it is not:
           it is not billed at all. */
        expect(detail.unauthorisedOutOfArea.count).toBe(0);
    });
});

/* ───────────────────────── WHY THE 28 NOVEMBER CHANGE BILLED NOTHING EXTRA
 *
 * The clause-9 change above was correct and made no difference. The next
 * draft still showed thirty deliveries unpriced, because they were not
 * failing on authorisation -- they were failing one line earlier, on having
 * no DISTANCE, and a per-mile rate with no miles bills nothing however the
 * gate above it is written.
 *
 * The miles were missing because the only thing that measures them,
 * measureOutOfArea, is reachable from one endpoint that no screen calls. It
 * has never run against production. Every out-of-area delivery since the
 * contract started has had out_of_area_miles NULL.
 *
 * So the draft measures them itself now. These tests are the proof that it
 * does it without anybody pressing anything.
 */
describe('the miles, with nobody having run anything', () => {
    const PHARMACY = { lat: 29.4241, lng: -98.4936 };
    /* Boerne, outside every zone: about 26 miles straight-line. */
    const BOERNE = { lat: 29.7947, lng: -98.7320 };

    const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

    beforeAll(async () => {
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, dischargeId]);
    });

    /** Delivered out of area, with whichever points are given and no
     *  out_of_area_miles -- the state every real order is in. */
    async function unmeasured(day, { arrival = null, located = null } = {}) {
        const o = await order('78006', { serviceDate: day });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'assigned', courierUsername: 'ooa.courier' });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'picked_up', signedName: 'Tech' });
        await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'delivered', signedName: 'Recipient' });
        if (located) {
            await sql("UPDATE orders SET lat = ?, lng = ?, geocode_status = 'ok' WHERE id = ?", [located.lat, located.lng, o.id]);
        }
        if (arrival) {
            const pid = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
            await sql(
                `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, lat, lng)
                 VALUES (?, ?, 'arrived', ?, 'ooa.courier', 'picked_up', 'picked_up', ?, ?)`,
                [pid, o.id, `${day}T15:00:00.000Z`, arrival.lat, arrival.lng],
            );
        }
        const row = (await sql('SELECT out_of_area_miles FROM orders WHERE id = ?', [o.id])).rows[0];
        expect(row.out_of_area_miles, 'the fixture must start from the real state: no miles').toBeNull();
        return o;
    }

    const draftFor = async (day) => {
        const invoice = await admin.post(`${UH}/invoices`).send({ from: day, to: day });
        expect(invoice.status, JSON.stringify(invoice.body)).toBe(201);
        return (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;
    };

    it('bills a delivery nobody ever measured, from where the courier stood', async () => {
        const DAY = '2026-07-13';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        const detail = await draftFor(DAY);

        const line = detail.lines.find((l) => l.orderId === o.id);
        expect(line, 'this is the bug: the delivery happened and was not billed').toBeTruthy();
        expect(detail.exceptions.some((e) => e.orderId === o.id)).toBe(false);

        /* Roughly 26 miles to Boerne, and the money is that distance at the
           BAFO rate. Asserted as the arithmetic against the line's own
           reported mileage, so a wrong distance shows up as a wrong
           distance rather than hiding inside a total. */
        expect(line.outOfAreaMiles).toBeGreaterThan(20);
        expect(line.outOfAreaMiles).toBeLessThan(32);
        expect(line.outOfAreaCents).toBe(Math.round(line.outOfAreaMiles * BAFO_PER_MILE * 100));
        expect(line.amountCents).toBeGreaterThan(3500);
    });

    it('bills one with no arrival fix from the located address instead', async () => {
        const DAY = '2026-07-14';
        const o = await unmeasured(DAY, { located: BOERNE });
        const detail = await draftFor(DAY);

        const line = detail.lines.find((l) => l.orderId === o.id);
        expect(line, 'the address was located, so the distance is known').toBeTruthy();
        expect(line.outOfAreaCents).toBe(Math.round(line.outOfAreaMiles * BAFO_PER_MILE * 100));
    });

    it('says on the line which measurement the money came from', async () => {
        /* A STRAIGHT LINE UNDER-STATES THE ROAD, by a fifth to a third in a
           city laid out like San Antonio. A figure that under-states may go
           on a bill; one that under-states without saying so on the bill
           may not, because the first question in a dispute is what the
           number is a measurement of. */
        const DAY = '2026-07-15';
        const o = await unmeasured(DAY, { located: BOERNE });
        const line = (await draftFor(DAY)).lines.find((l) => l.orderId === o.id);

        expect(line.note).toMatch(/straight-line/i);
        expect(line.note).toMatch(/under-states/i);
        expect(line.note).toMatch(/located delivery address/i);
        /* The pricing basis still reads first and the clause-9 marker still
           reads last, so neither is displaced by the new sentence. */
        expect(line.note).toMatch(/^Destination ZIP is outside the published zone list/);
        expect(line.note).toMatch(/clause 9\); billed at the BAFO per-mile rate\.$/);
    });

    it('does not write the measurement back when a draft is merely read', async () => {
        /* THE INVARIANT THAT MAKES THIS SAFE IN A GET. Reading a draft must
           not change what anything else will later report, or a page
           refresh becomes an edit to a bill. The figure is frozen when the
           invoice is ISSUED, onto the stored line, which is where a billed
           number belongs. */
        const DAY = '2026-07-16';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        const detail = await draftFor(DAY);
        expect(detail.lines.some((l) => l.orderId === o.id)).toBe(true);

        const row = (await sql('SELECT out_of_area_miles, out_of_area_basis FROM orders WHERE id = ?', [o.id])).rows[0];
        expect(row.out_of_area_miles).toBeNull();
        /* The column defaults to the empty string rather than null, so the
           assertion is that nothing recorded a basis, not that it is null. */
        expect(row.out_of_area_basis === null || row.out_of_area_basis === '').toBe(true);
    });

    it('reads the same on a second opening, which is what lets it not write', async () => {
        /* The other half of the invariant above. An unwritten measurement
           is only safe if it is deterministic; one that drifted between
           openings would move a subtotal under somebody mid-review. */
        const DAY = '2026-07-17';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        const invoice = await admin.post(`${UH}/invoices`).send({ from: DAY, to: DAY });
        const once = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;
        const twice = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;

        const a = once.lines.find((l) => l.orderId === o.id);
        const b = twice.lines.find((l) => l.orderId === o.id);
        expect(b.outOfAreaMiles).toBe(a.outOfAreaMiles);
        expect(b.amountCents).toBe(a.amountCents);
        expect(twice.subtotalCents).toBe(once.subtotalCents);
    });

    it('bills one located hundreds of miles out, and flags it on the line', async () => {
        /* 29 NOVEMBER, EVENING. Seventeen deliveries were being held back
           for being measured past a hundred miles from a lookup alone, and
           the instruction was "just use patient address to calculate". So
           they bill.

           WHAT THE LINE STILL HAS TO SAY. Four hundred miles from an
           address nobody confirmed is the line University Health query
           first. Billed and flagged is the same bargain the clause-9
           marker struck beside it: the money goes on the invoice, and the
           person signing it can see which lines carry a question. */
        const DAY = '2026-07-18';
        const ANOTHER_STATE = { lat: 34.5, lng: -92.3 };
        const o = await unmeasured(DAY, { located: ANOTHER_STATE });
        const detail = await draftFor(DAY);

        const line = detail.lines.find((l) => l.orderId === o.id);
        expect(line, 'it must not be withheld any more').toBeTruthy();
        expect(detail.exceptions.some((e) => e.orderId === o.id)).toBe(false);
        expect(line.outOfAreaMiles).toBeGreaterThan(400);
        expect(line.outOfAreaCents).toBe(Math.round(line.outOfAreaMiles * BAFO_PER_MILE * 100));

        expect(line.note).toMatch(/no position recorded at the door/i);
        expect(line.note).toMatch(/further out than a courier round usually reaches/i);
    });

    it('says nothing of the kind about an ordinary out-of-area run', async () => {
        /* The control. Without it the flag above would pass against a
           build that marked every address-measured line, which would make
           it worthless by crying wolf on all of them -- and on this
           contract most out-of-area work is Boerne, twenty-six miles. */
        const DAY = '2026-07-19';
        const o = await unmeasured(DAY, { located: BOERNE });
        const line = (await draftFor(DAY)).lines.find((l) => l.orderId === o.id);

        expect(line.outOfAreaMiles).toBeLessThan(100);
        expect(line.note).not.toMatch(/further out than a courier round usually reaches/i);
        /* The basis is still named, which is a different thing: every
           straight-line figure says what it is. */
        expect(line.note).toMatch(/straight-line/i);
    });

    it('never recomputes a figure already recorded against the order', async () => {
        /* An agreed number wins over a measured one. This is how a disputed
           line gets settled: somebody writes the distance UH accepted, and
           nothing in the draft is allowed to argue with it afterwards. */
        const DAY = '2026-07-20';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        await sql("UPDATE orders SET out_of_area_miles = 40, out_of_area_basis = 'agreed-with-uh' WHERE id = ?", [o.id]);

        const line = (await draftFor(DAY)).lines.find((l) => l.orderId === o.id);
        expect(line.outOfAreaMiles).toBe(40);
        expect(line.outOfAreaCents).toBe(Math.round(40 * BAFO_PER_MILE * 100));
        /* And it carries no measurement note, because nothing was measured. */
        expect(line.note).not.toMatch(/straight-line/i);
    });

    it('freezes the measured figure onto the invoice when it is issued', async () => {
        /* Because the draft does not write, issuing is the moment the
           number stops moving. If the stored line did not carry it, an
           issued invoice would re-derive its own total months later from
           whatever the coordinates said by then. */
        const DAY = '2026-07-21';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        const invoice = await admin.post(`${UH}/invoices`).send({ from: DAY, to: DAY });
        const drafted = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;
        const before = drafted.lines.find((l) => l.orderId === o.id);

        const issued = await admin.post(`${UH}/invoices/${invoice.body.id}/issue`).send({});
        expect(issued.status, JSON.stringify(issued.body)).toBe(200);

        /* Moved out from under it. The arrival fix cannot be edited --
           custody_events is append-only, and rightly -- so the PHARMACY is
           moved two degrees away instead, which is the other end of the
           same measurement and changes it by well over a hundred miles. An
           issued invoice must not notice. */
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?',
            [PHARMACY.lat + 2, PHARMACY.lng + 2, dischargeId]);
        try {
            const after = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body;
            const line = after.lines.find((l) => l.orderId === o.id);
            expect(line.outOfAreaMiles).toBe(before.outOfAreaMiles);
            expect(line.amountCents).toBe(before.amountCents);
            expect(after.subtotalCents).toBe(drafted.subtotalCents);
        } finally {
            await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, dischargeId]);
        }
    });

    it('and a still-open draft does notice, which is how we know that proved something', async () => {
        /* THE CONTROL FOR THE TEST ABOVE. Without it, "the figure did not
           change" would pass just as happily against a build where moving
           the pharmacy changed nothing anywhere -- a measurement wired to
           the wrong origin, say. A draft is live by design, so moving the
           origin must move its figure. */
        const DAY = '2026-07-22';
        const o = await unmeasured(DAY, { arrival: BOERNE });
        const invoice = await admin.post(`${UH}/invoices`).send({ from: DAY, to: DAY });
        const before = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body
            .lines.find((l) => l.orderId === o.id);

        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?',
            [PHARMACY.lat + 2, PHARMACY.lng + 2, dischargeId]);
        try {
            const after = (await admin.get(`${UH}/invoices/${invoice.body.id}`)).body
                .lines.find((l) => l.orderId === o.id);
            expect(after.outOfAreaMiles).not.toBe(before.outOfAreaMiles);
        } finally {
            await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, dischargeId]);
        }
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * A PHARMACY THAT BILLS FLAT HAS NOTHING OUT OF AREA TO AUTHORISE.
 *
 * Clause 9 exists to get a long drive agreed before somebody drives it and
 * before it is billed per mile. BC3 despatches by FedEx: nobody drives it,
 * and from 15 November 2026 every one of its lines bills the flat band
 * however far out the patient's address sits.
 *
 * The rule went in on the invoice first, and that left the app disagreeing
 * with the bill -- the order page drew the ZIP's band under the heading
 * "Zone (billing)" while the charges table beneath it, priced by the
 * function that writes the invoice, said Zone 1. These are the tests that
 * the whole system now gives one answer.
 */
describe('a counter that bills flat, across the app', () => {
    let uh;
    let bc3;
    let flatSeq = 0;

    beforeAll(async () => {
        const pr = await srv.core.client.execute("SELECT id FROM projects WHERE code = 'uh'");
        uh = Number(pr.rows[0].id);
        const find = async () => {
            const rs = await srv.core.client.execute({
                sql: "SELECT id FROM sites WHERE project_id = ? AND code = 'bc3'", args: [uh],
            });
            return rs.rows.length > 0 ? Number(rs.rows[0].id) : null;
        };
        bc3 = await find();
        if (bc3 === null) {
            await srv.core.client.execute({
                sql: `INSERT INTO sites (project_id, code, name, address_line, city, state, zip)
                      VALUES (?, 'bc3', 'Business Center III', '4502 Medical Dr', 'San Antonio', 'TX', '78229')`,
                args: [uh],
            });
            bc3 = await find();
        }
    });

    /** A BC3 order. 78109 carries a band; 78006 is outside every zone. */
    async function bc3Order(over = {}) {
        flatSeq += 1;
        const res = await admin.post(ORDERS).send({
            siteId: bc3, serviceType: 'adhoc', recipientName: `Flat ${flatSeq}`,
            addressLine: `${flatSeq} Rehearsal Way`, zip: '78109',
            description: 'Oral solids', quantity: 1, externalRef: `FLAT-${flatSeq}`, ...over,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return res.body;
    }

    it('bills the flat band, whatever the destination ZIP maps to', async () => {
        const made = await bc3Order();
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.status).toBe(200);
        expect(got.body.billingZone.zone).toBe(1);
        expect(got.body.billingZone.flat).toBe(true);
    });

    it('names the ZIP band it is NOT billing, rather than hiding it', async () => {
        /* Swapping one number for another with no explanation is how
           somebody concludes the system is wrong. */
        const made = await bc3Order();
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.body.billingZone.zipZone).toBe(got.body.zone);
        expect(got.body.billingZone.because).toMatch(/FedEx/);
    });

    it('leaves the ZIP column itself untouched', async () => {
        /* `zone` is what the address mapped to and stays the record of it:
           the pay band is measured against it and geocoding fills it. */
        const made = await bc3Order();
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.body.zone).not.toBeNull();
        expect(got.body.zone).not.toBe(got.body.billingZone.zone);
    });

    it('stops reporting an unzoned one as waiting on an authorisation', async () => {
        const made = await bc3Order({ zip: '78006' });
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.body.zone).toBeNull();
        expect(got.body.billingZone.zone).toBe(1);
        expect(got.body.outOfArea).toBeNull();
    });

    it('refuses to record an authorisation, and names the rule in the refusal', async () => {
        /* A 200 here would leave somebody believing they had cleared the
           order for billing, against a charge that does not exist. */
        const made = await bc3Order({ zip: '78006' });
        const res = await admin.post(`${ORDERS}/${made.id}/out-of-area`)
            .send({ reference: 'EMAIL-1', authorisedBy: 'Someone at UH' });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('outOfArea.flatZone');
        expect(res.body.error).toMatch(/zone 1 from 2026-11-15/);
    });

    it('keeps its unzoned deliveries out of the out-of-area filter', async () => {
        /* "Show me what needs chasing" must not hand a dispatcher a hundred
           FedEx despatches they can do nothing about. */
        const flat = await bc3Order({ zip: '78006' });
        const real = await order('78006');

        const res = await admin.get(`${ORDERS}?zone=out_of_area&limit=1000`);
        expect(res.status).toBe(200);
        const ids = res.body.orders.map((o) => Number(o.id));

        expect(ids).toContain(Number(real.id));
        expect(ids).not.toContain(Number(flat.id));
    });

    it('prices a delivery from before the rule started exactly as it did then', async () => {
        /* Dated, so a November draft reopened in March still comes out as
           it did at the time. */
        const made = await bc3Order({ serviceDate: '2026-11-14' });
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.body.billingZone.flat).toBe(false);
        expect(got.body.billingZone.zone).toBe(got.body.zone);
    });

    it('leaves another pharmacy on the same day alone', async () => {
        const made = await order('78109');
        const got = await admin.get(`${ORDERS}/${made.id}`);

        expect(got.body.billingZone.flat).toBe(false);
        expect(got.body.billingZone.zone).toBe(got.body.zone);
    });

    it('answers the same on the 201 from creating one by hand', async () => {
        /* The create response is built from an INSERT ... RETURNING on
           `orders` with no join to take the pharmacy's code from, and the
           cast to OrderRow would have swallowed its absence. */
        const made = await bc3Order();

        expect(made.billingZone.zone).toBe(1);
        expect(made.billingZone.flat).toBe(true);
    });
});
