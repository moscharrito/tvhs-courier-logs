/* What University Health sees, and what it must not.
 *
 * Two kinds of test here. The first kind is ordinary: a pharmacist can look at
 * their own day. The second kind is the point of the feature: a pharmacist
 * cannot look at anybody else's, and nothing about our couriers beyond a first
 * name reaches them. Those are written as assertions about what is ABSENT,
 * because a leak is always a field somebody added later without thinking about
 * who reads it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { courierFirstName, scopeFor } from '../src/modules/uh/client-portal.ts';

const CLIENT = '/api/projects/uh/uh/client';
const ORDERS = '/api/projects/uh/uh/orders';
const RUNS = '/api/projects/uh/uh/runs';

let srv;
let admin;
let discharge;
let green;
let today;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    const sites = (await admin.get('/api/projects/uh/uh/sites')).body;
    discharge = sites.find((s) => s.code === 'discharge');
    green = sites.find((s) => s.code === 'green');
    today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());

    // A courier with a full name, so the first-name rule has something to bite on.
    await admin.post('/api/users').send({ username: 'ada.courier', name: 'Ada Boleyn Fitzgerald', password: 'courier-pass-1', role: 'driver' });
    await admin.put('/api/users/ada.courier/memberships/uh').send({ role: 'courier', settings: {} });

    // A pharmacist who may see the Discharge Pharmacy and nothing else.
    await admin.post('/api/users').send({ username: 'uh.pharmacist', name: 'Karthik Pharmacist', password: 'client-pass-1', role: 'staff' });
    await admin.put('/api/users/uh.pharmacist/memberships/uh').send({ role: 'pharmacy', settings: { siteIds: [discharge.id] } });

    // And one with no pharmacies named at all.
    await admin.post('/api/users').send({ username: 'uh.newstarter', name: 'New Starter', password: 'client-pass-2', role: 'staff' });
    await admin.put('/api/users/uh.newstarter/memberships/uh').send({ role: 'pharmacy', settings: {} });
});
afterAll(async () => { await srv.stop(); });

const agentFor = async (username, password) => {
    const a = srv.agent();
    await a.post('/api/login').send({ username, password });
    return a;
};

let seq = 0;
async function delivered(over = {}) {
    seq += 1;
    const { siteId = discharge.id, ...rest } = over;
    const created = await admin.post(ORDERS).send({
        siteId, serviceType: 'stat', recipientName: `Recipient ${seq}`,
        addressLine: `${seq} Test Street`, zip: '78215', description: 'Oral solids',
        quantity: 2, externalRef: `RX-${5000 + seq}`, ...rest,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const order = created.body;
    await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Run', orderIds: [order.id] });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Pharmacy Tech' });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'arrived' });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'delivered', signedName: 'Ines Vargas' });
    return order;
}

/* ───────────────── A NUMBER TO RING THE COURIER ON ──────────────────────
 *
 * Asked for on 19 November 2026 by the people doing the ringing. A
 * pharmacist with a question about a delivery in progress was given a first
 * name and nothing else, so the call came to us, and we looked the number
 * up and read it back -- a telephone game with a prescription in the middle
 * of it.
 *
 * WHAT MUST NOT TRAVEL WITH IT. This file's whole subject is that a client
 * sees their own deliveries and nothing of ours, and a telephone number is
 * the most personal thing on a user row. Everybody who is not a courier is
 * already "Dispatch" to a client rather than a person; handing out a number
 * under that label would publish one of our office staff's phones to a
 * hospital under a name that is not even theirs.
 */
describe('the courier\'s telephone number', () => {
    it('reaches the pharmacy, because that is who rings it', async () => {
        await admin.put('/api/projects/uh/uh/roster/ada.courier/contact').send({ phone: '(210) 555-0143' });
        const order = await delivered();
        const client = await agentFor('uh.pharmacist', 'client-pass-1');

        const list = await client.get(`${CLIENT}/orders?serviceDate=${today}`);
        expect(list.status).toBe(200);
        const row = list.body.orders.find((o) => o.id === order.id);
        expect(row.courier).toBe('Ada');
        expect(row.courierPhone).toBe('(210) 555-0143');

        /* And on the delivery itself, which is the page somebody is looking
           at when they decide to ring. */
        const detail = await client.get(`${CLIENT}/orders/${order.id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.courierPhone).toBe('(210) 555-0143');
    });

    it('is empty for a driver the roster has no number for', async () => {
        /* The screen says "N/A" to this, rather than nothing: a bare name
           leaves a reader unable to tell "we have no number" from "this
           page is not showing it", and they ring us to find out -- which is
           the call the whole feature exists to stop. */
        await admin.post('/api/users').send({ username: 'unlisted.courier', name: 'Unlisted Driver', password: 'courier-pass-9', role: 'driver' });
        await admin.put('/api/users/unlisted.courier/memberships/uh').send({ role: 'courier', settings: {} });

        const created = await admin.post(ORDERS).send({
            siteId: discharge.id, serviceType: 'stat', recipientName: 'Nobody Here',
            addressLine: '9 Test Street', zip: '78215', description: 'Oral solids', quantity: 1,
        });
        expect(created.status).toBe(201);
        await admin.post(`${ORDERS}/${created.body.id}/events`).send({ type: 'assigned', courierUsername: 'unlisted.courier' });

        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const detail = await client.get(`${CLIENT}/orders/${created.body.id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.courier).toBe('Unlisted');
        expect(detail.body.courierPhone).toBe('');
    });

    it('is never given out for one of OUR staff, who are not a person here at all', async () => {
        /* A dispatcher records an event when a courier's phone dies, and
           the client sees "Dispatch" rather than a name -- deliberately.
           A number under that label would be a personal telephone of ours
           published to a hospital under a label that is not even theirs.
           So the office's own number is not here: the client rings us the
           way they always have, which is what "Dispatch" means. */
        await admin.put('/api/projects/uh/uh/roster/ada.courier/contact').send({ phone: '(210) 555-0143' });
        const order = await delivered();

        /* The admin IS a member of this project and has a number on file,
           and is not a courier. */
        await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'returned', signedName: 'Pharmacy Tech' });

        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const detail = await client.get(`${CLIENT}/orders/${order.id}`);
        expect(detail.status).toBe(200);
        for (const event of detail.body.timeline) {
            expect(event).not.toHaveProperty('byPhone');
        }
        /* And the one number on the document belongs to the courier. */
        expect(detail.body.courierPhone).toBe('(210) 555-0143');
    });
});

/* ------------------------------------------------------------------ rules */

describe('a courier first name', () => {
    it('is the first word and never more', () => {
        expect(courierFirstName('Ada Boleyn Fitzgerald')).toBe('Ada');
        expect(courierFirstName('Mohammed')).toBe('Mohammed');
        expect(courierFirstName('  Lucia   Herrera ')).toBe('Lucia');
    });

    it('falls back rather than inventing a name', () => {
        expect(courierFirstName('', 'Courier')).toBe('Courier');
        expect(courierFirstName(null)).toBe('');
    });
});

describe('what a viewer is scoped to', () => {
    it('gives staff the whole project, so they can check what the client sees', () => {
        expect(scopeFor('admin', {})).toEqual({ siteIds: [], wholeProject: true });
    });

    it('gives a client viewer exactly the sites named on their membership', () => {
        expect(scopeFor('pharmacy', { siteIds: [4, 7, 4] })).toEqual({ siteIds: [4, 7], wholeProject: false });
    });

    it('gives an unscoped client viewer nothing, not everything', () => {
        /* The failure mode this prevents: a mistake in a settings form quietly
           handing one pharmacy the other eight pharmacies' patients. */
        expect(scopeFor('pharmacy', {})).toEqual({ siteIds: [], wholeProject: false });
        expect(scopeFor('pharmacy', { siteIds: 'all' })).toEqual({ siteIds: [], wholeProject: false });
        expect(scopeFor('pharmacy', { siteIds: [0, -3, 'x'] })).toEqual({ siteIds: [], wholeProject: false });
    });
});

/* ----------------------------------------------------------------- access */

describe('who may open the portal', () => {
    it('lets a pharmacist see their own pharmacy', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.orders.map((o) => o.id)).toContain(order.id);
        expect(res.body.pharmacies.map((p) => p.name)).toEqual([discharge.name]);
    });

    it('does not let them see another pharmacy, in the list or one at a time', async () => {
        const theirs = await delivered({ siteId: green.id });
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');

        const list = await uh.get(`${CLIENT}/orders?date=${today}`);
        expect(list.body.orders.map((o) => o.id)).not.toContain(theirs.id);

        // 404, not 403: a refusal would confirm the delivery exists.
        const one = await uh.get(`${CLIENT}/orders/${theirs.id}`);
        expect(one.status).toBe(404);

        const filtered = await uh.get(`${CLIENT}/orders?date=${today}&siteId=${green.id}`);
        expect(filtered.status).toBe(403);
    });

    it('shows an unscoped viewer nothing at all, and says why', async () => {
        await delivered();
        const uh = await agentFor('uh.newstarter', 'client-pass-2');
        const res = await uh.get(`${CLIENT}/orders?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.orders).toEqual([]);
        expect(res.body.notes.join(' ')).toMatch(/No pharmacies are assigned/);
    });

    it('keeps couriers out: a day of one pharmacy is not theirs to read', async () => {
        const ada = await agentFor('ada.courier', 'courier-pass-1');
        expect((await ada.get(`${CLIENT}/orders`)).status).toBe(403);
        expect((await ada.get(`${CLIENT}/summary`)).status).toBe(403);
    });

    it('keeps a client viewer out of everything else', async () => {
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        expect((await uh.get('/api/projects/uh/uh/board')).status).toBe(403);
        expect((await uh.get('/api/projects/uh/uh/orders')).status).toBe(403);
        expect((await uh.get('/api/projects/uh/uh/runs')).status).toBe(403);
        expect((await uh.post('/api/projects/uh/uh/orders').send({})).status).toBe(403);
    });

    it('lets staff see the portal, so they can check what the client is shown', async () => {
        const res = await admin.get(`${CLIENT}/orders?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.pharmacies.length).toBeGreaterThan(1);
    });
});

/* -------------------------------------------------------------- redaction */

describe('what reaches the client', () => {
    it('names the courier by first name only, nowhere else', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.status).toBe(200);
        expect(res.body.courier).toBe('Ada');

        const blob = JSON.stringify(res.body);
        expect(blob).not.toContain('Boleyn');
        expect(blob).not.toContain('Fitzgerald');
        expect(blob).not.toContain('ada.courier');
        /* Recorded by a dispatcher here, which the client sees as "Dispatch":
           their question is who handled the medication, and the answer is our
           office, not a named employee of ours. */
        expect(res.body.timeline.every((e) => e.by === 'Ada' || e.by === 'Dispatch')).toBe(true);
        expect(blob).not.toContain('admin');
    });

    it('leaves out where the courier was standing', async () => {
        /* Our record for a dispute, not the client's to browse. */
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        const blob = JSON.stringify(res.body);
        expect(blob).not.toMatch(/"lat"/);
        expect(blob).not.toMatch(/"lng"/);
        expect(res.body.timeline[0]).not.toHaveProperty('lat');
    });

    it('leaves out what the delivery cost', async () => {
        // Invoicing is Scope 1.2.11 and ticket 3.4: a number quoted off a
        // tracking screen is a number we never meant as a bill.
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        const blob = JSON.stringify(res.body).toLowerCase();
        for (const word of ['price', 'total', 'surcharge', 'cents']) {
            expect(blob).not.toContain(word);
        }
    });

    it('does show the zone, which is theirs and is not a price', async () => {
        /* `zone` WAS ON THE LIST ABOVE AND CAME OFF IT ON 6 OCTOBER 2026.
         *
         * It was there as a pricing dimension, which is half right: a zone
         * decides which rate applies. But the ZIP-to-zone mapping is
         * University Health's own published Bid Table BT-89AO. Showing it
         * back to them reveals nothing they did not define, and it is how
         * they think about where a delivery is going and how long it ought to
         * take. Operational, not commercial.
         *
         * What must still never appear is the RATE, which is what the loop
         * above is really protecting, and it still passes unchanged. */
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.body).toHaveProperty('zone');
        /* A number, or null for out of area, which is the value that matters
           to somebody scanning: nobody has agreed a price for it. */
        expect(res.body.zone === null || typeof res.body.zone === 'number').toBe(true);
    });

    it('names our office as Dispatch, never an individual member of staff', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        // The fixture records events as the admin, standing in for a
        // dispatcher recording an event because a phone died.
        expect(res.body.timeline.some((e) => e.by === 'Dispatch')).toBe(true);
        expect(JSON.stringify(res.body)).not.toMatch(/Karthik|Admin|admin/);
    });

    it('carries the five things Scope 1.2.6 asks for', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        // Time, location, description, quantity, and who signed.
        expect(res.body).toMatchObject({
            deliveredAt: expect.any(String),
            address: expect.stringContaining('Test Street'),
            receivedBy: 'Ines Vargas',
        });
        expect(res.body.packages[0]).toMatchObject({ description: 'Oral solids', quantity: 2 });
        expect(res.body.timeline.map((e) => e.type)).toEqual(['picked_up', 'arrived', 'delivered']);
    });

    it('offers the proof of delivery document', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.body.proofOfDelivery).toMatchObject({ available: true });

        const pdf = await uh.get(`${CLIENT}/orders/${order.id}/pod.pdf`);
        expect(pdf.status).toBe(200);
        expect(pdf.headers['content-type']).toBe('application/pdf');
    });

    it('records that a client read a patient record', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        await uh.get(`${CLIENT}/orders/${order.id}`);

        const audit = await admin.get('/api/audit?action=client.read&limit=5');
        expect(audit.body.events[0]).toMatchObject({ username: 'uh.pharmacist', entity: 'order', entity_id: String(order.id) });
        // And the audit row itself carries no patient data.
        expect(JSON.stringify(audit.body)).not.toMatch(/Recipient \d/);
    });
});

/* ------------------------------------------------------------------ shape */

describe('the doorstep photograph', () => {
    /* Until this route existed, University Health could not see a photograph
       at all: the PDF writer embeds no images, and every core/files route is
       admin and courier only. The photograph existed and its owner could not
       look at it. */

    it('says nothing about a photograph when none was taken', async () => {
        const order = await delivered();
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders/${order.id}`);

        expect(res.status).toBe(200);
        expect(res.body.photo).toEqual({ available: false, reason: '' });
        /* And specifically NOT the old hardcoded sentence about storage,
           which was printed for every doorstep delivery whether or not
           storage was configured. */
        expect(res.body.proofOfDelivery.reason).toBe('');
    });

    it('answers 404, not 403, for another pharmacy\'s delivery', async () => {
        /* A 403 would confirm the delivery exists, which is itself something
           this viewer is not entitled to know. Same rule as the detail route,
           and worth its own test because it is a separate code path. */
        const other = await delivered({ siteId: green.id });
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');

        const res = await pharmacist.get(`${CLIENT}/orders/${other.id}/photo`);
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('Delivery not found');
    });

    it('answers 404 when the delivery is theirs and carries no photograph', async () => {
        const order = await delivered();
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');

        const res = await pharmacist.get(`${CLIENT}/orders/${order.id}/photo`);
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('No photograph was taken for this delivery');
    });

    it('answers 404 for a delivery that does not exist', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders/999999/photo`);
        expect(res.status).toBe(404);
    });

    it('does not let a courier read a pharmacy\'s photograph route', async () => {
        const order = await delivered();
        const courier = await agentFor('ada.courier', 'courier-pass-1');
        const res = await courier.get(`${CLIENT}/orders/${order.id}/photo`);
        expect(res.status).toBe(403);
    });
});

describe('the list and the summary', () => {
    it('summarises the day by status for the viewer scope only', async () => {
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/summary?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.pharmacies).toHaveLength(1);
        expect(res.body.total).toBeGreaterThan(0);
        expect(res.body.delivered).toBeGreaterThan(0);

        const staff = await admin.get(`${CLIENT}/summary?date=${today}`);
        // The whole project has at least what one pharmacy has.
        expect(staff.body.total).toBeGreaterThanOrEqual(res.body.total);
    });

    it('searches by pharmacy reference and never by patient name', async () => {
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const found = await uh.get(`${CLIENT}/orders?date=${today}&reference=${order.externalRef}`);
        expect(found.body.orders.map((o) => o.id)).toEqual([order.id]);

        // There is no name parameter: asking by name simply does not filter.
        const byName = await uh.get(`${CLIENT}/orders?date=${today}&recipientName=Recipient%201`);
        expect(byName.body.orders.length).toBeGreaterThan(1);
    });

    it('reads a range of days, and refuses an unreasonable one', async () => {
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        /* ───── RELATIVE TO TODAY, AND IT USED TO BE 2026-09-01.
         *
         * MAX_RANGE_DAYS is 92 and that date was inside it when this was
         * written. It stopped being so on 2 December 2026 -- 93 days
         * inclusive -- and the suite went red on a morning when nothing
         * had been changed anywhere near the client portal.
         *
         * A test with a fixed past date in it and a limit measured from
         * NOW is a test with an expiry date, and the failure arrives
         * looking like a regression in whatever was being worked on that
         * day. Sixty days back is comfortably inside the limit and stays
         * there. */
        const sixtyBack = new Date(Date.parse(`${today}T00:00:00Z`) - 60 * 86400000)
            .toISOString().slice(0, 10);
        const ok = await uh.get(`${CLIENT}/orders?from=${sixtyBack}&to=${today}`);
        expect(ok.status, ok.text).toBe(200);

        const tooLong = await uh.get(`${CLIENT}/orders?from=2020-01-01&to=${today}`);
        expect(tooLong.status).toBe(400);
        expect(tooLong.body.code).toBe('client.rangeTooLong');

        const backwards = await uh.get(`${CLIENT}/orders?from=${today}&to=2026-01-01`);
        expect(backwards.status).toBe(400);
    });

    it('shows a failed delivery with the reason, because that is what a pharmacist rings about', async () => {
        const order = await delivered();
        const second = await admin.post(ORDERS).send({
            siteId: discharge.id, serviceType: 'stat', recipientName: 'Unreachable Person',
            addressLine: '9 Locked Gate', zip: '78215', description: 'Oral solids', quantity: 1,
        });
        await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Run', orderIds: [second.body.id] });
        await admin.post(`${ORDERS}/${second.body.id}/events`).send({ type: 'picked_up', signedName: 'Pharmacy Tech' });
        await admin.post(`${ORDERS}/${second.body.id}/events`).send({ type: 'attempted', reason: 'no_access' });

        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${second.body.id}`);
        expect(res.body.status).toBe('failed');
        expect(res.body.failureReason).toBe('no_access');
        expect(order.id).toBeDefined();
    });
});

/* ------------------------------------------------------- the access matrix */

describe('what each role may read across the whole module', () => {
    /* Written as a table because the failure this catches is a route added
       later with no gate on it at all. Three of the rows below were 200 when
       this table was first written: the staff order search, the run list and
       the import list were open to any member of the project, which meant a
       client viewer could read every patient address in the contract. That is
       the kind of hole a role nobody had yet keeps hidden. */
    const READS = [
        '/api/projects/uh/uh/orders',
        '/api/projects/uh/uh/orders/summary',
        '/api/projects/uh/uh/runs',
        '/api/projects/uh/uh/runs/mine',
        /* /imports is NOT on this list any more, and that is a deliberate
           narrowing rather than a hole. A pharmacy uploads its own daily list
           now, so the endpoint answers them: what it answers with is their
           own counters and nothing else, which is asserted on its own below
           and in uh-client-import.test.mjs. Leaving the row here would have
           been simpler and would have been a lie. */
        '/api/projects/uh/uh/pricing',
        '/api/projects/uh/uh/pricing/zones',
        '/api/projects/uh/uh/board',
    ];

    it('shuts a client viewer out of every staff and courier read', async () => {
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        for (const path of READS) {
            expect(`${path} -> ${(await uh.get(path)).status}`).toBe(`${path} -> 403`);
        }
    });

    it('lets a client viewer read imports, and only its own', async () => {
        /* The row taken out of the table above, written out properly. The
           endpoint used to refuse them outright; now it answers, so the thing
           worth pinning is what it leaves out. An import holds a pharmacy's
           whole list, patients included, so one counter seeing another's is
           the same disclosure as handing over the spreadsheet. */
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get('/api/projects/uh/uh/imports');
        expect(res.status).toBe(200);
        for (const l of res.body) {
            expect(l.site.id, 'only the counter on their membership').toBe(discharge.id);
        }
    });

    it('still shuts a courier out of imports entirely', async () => {
        /* Widening the role to let a pharmacy in must not have let anybody
           else in on the way past. */
        const ada = await agentFor('ada.courier', 'courier-pass-1');
        expect((await ada.get('/api/projects/uh/uh/imports')).status).toBe(403);
    });

    it("shuts a courier out of the rate card, the board and other people's runs", async () => {
        const ada = await agentFor('ada.courier', 'courier-pass-1');
        for (const path of [
            '/api/projects/uh/uh/pricing',
            '/api/projects/uh/uh/pricing/zones',
            '/api/projects/uh/uh/board',
            '/api/projects/uh/uh/imports',
        ]) {
            expect(`${path} -> ${(await ada.get(path)).status}`).toBe(`${path} -> 403`);
        }
        // But their own work is still theirs to read.
        expect((await ada.get('/api/projects/uh/uh/runs/mine')).status).toBe(200);
        expect((await ada.get('/api/projects/uh/uh/orders')).status).toBe(200);
    });

    it('still lets staff read everything they need', async () => {
        for (const path of READS) {
            expect(`${path} -> ${(await admin.get(path)).status}`).toBe(`${path} -> 200`);
        }
    });

    it('gives a client viewer the portal and nothing but the portal', async () => {
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        expect((await uh.get(`${CLIENT}/orders`)).status).toBe(200);
        expect((await uh.get(`${CLIENT}/summary`)).status).toBe(200);
    });
});

/* ------------------------------------------------ what the client reports */

describe('the reporting Karthik asked for', () => {
    /* His list, in his order. Each of these was already computed for the
       administrator's screen; what was missing was the client being able to
       read their own, scoped to the counters they are entitled to see. */

    it('answers every figure on his list', async () => {
        await delivered();
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/reports?from=${today}&to=${today}`);

        expect(res.status).toBe(200);
        expect(res.body.totals.orders).toBeGreaterThan(0);          // total deliveries
        expect(res.body.totals).toHaveProperty('delivered');         // completed
        expect(res.body.totals).toHaveProperty('onTimeMet');         // on time
        expect(res.body.totals).toHaveProperty('onTimeMissed');      // delayed
        expect(res.body.totals).toHaveProperty('notDelivered');      // failed
        expect(res.body).toHaveProperty('failureReasons');           // why they failed
        expect(res.body.turnaround).toHaveProperty('inOurHands');    // turnaround
        expect(res.body).toHaveProperty('bySite');                   // by location
        expect(res.body).toHaveProperty('byServiceType');            // by service level
        expect(res.body).toHaveProperty('byPeriod');                 // by date range
        expect(res.body.followUp).toHaveProperty('reattempts');      // reattempted
        expect(res.body.totals).toHaveProperty('cancelled');         // cancelled
        expect(res.body.followUp).toHaveProperty('returned');        // returned
    });

    it('carries the definition behind every rate', async () => {
        /* The standing rule here: a figure whose basis is a click away is a
           figure somebody quotes without the basis. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/reports?from=${today}&to=${today}`);
        expect(Array.isArray(res.body.definitions)).toBe(true);
        expect(res.body.definitions.length).toBeGreaterThan(3);
    });

    it('lets them choose the window and how it is broken up', async () => {
        /* "Report frequency, customization options" in his words. A client
           who can ask for last quarter by month needs nobody to run it. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/reports?from=2026-01-01&to=${today}&groupBy=month`);
        expect(res.status).toBe(200);
        expect(res.body.grouping).toBe('month');
    });

    it('shows one pharmacy only their own numbers', async () => {
        /* Scoped in the SQL, not filtered afterwards. A pharmacist at one
           counter cannot see another counter's failures even by asking. */
        await delivered({ siteId: green.id });
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/reports?from=${today}&to=${today}`);

        const names = res.body.bySite.map((s) => s.label);
        expect(names.every((n) => !/green/i.test(n)), `saw another pharmacy: ${names.join(', ')}`).toBe(true);
    });

    it('shows an unscoped account nothing rather than everything', async () => {
        /* The failure that matters: a mistake in a settings form must not
           hand somebody the whole contract. */
        const newStarter = await agentFor('uh.newstarter', 'client-pass-2');
        const res = await newStarter.get(`${CLIENT}/reports?from=${today}&to=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.totals.orders).toBe(0);
        expect(res.body.notes.join(' ')).toMatch(/no pharmacies/i);
    });

    it('refuses a range longer than a year', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/reports?from=2020-01-01&to=${today}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reports.rangeTooLong');
    });

    it('is not something a courier may read', async () => {
        const courier = await agentFor('ada.courier', 'courier-pass-1');
        expect((await courier.get(`${CLIENT}/reports`)).status).toBe(403);
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * THE FIGURES AT THE TOP, AND THE ROWS BEHIND THEM.
 *
 * The counts and the list were both right about different questions and did
 * not add up to each other. The page showed sent to us, still out, delivered
 * and not delivered, and CANCELLED was in the total and in none of the other
 * three. On any day something was cancelled, a pharmacist adding the figures
 * up got less than the total with nothing on the page to explain where the
 * difference had gone.
 *
 * So the tests here are arithmetic: each figure equals the rows you get by
 * clicking it, and they equal the total between them. That is the property
 * the drill-down on the portal screen rests on, and the reason the drill-down
 * was worth having at all: a figure nobody can open is a figure somebody
 * rings us about.
 */
describe('the figures reconcile', () => {
    /* Its own service date, so the counts belong to this block alone and
       other tests creating orders cannot move them. */
    const day = '2026-10-19';

    beforeAll(async () => {
        /* One still out, one delivered and one cancelled, which is the
           combination the old four figures could not account for. */
        await admin.post(ORDERS).send({
            siteId: discharge.id, serviceType: 'stat', recipientName: 'Waiting Patient',
            addressLine: '1 Waiting Street', zip: '78215', serviceDate: day, externalRef: 'RX-9001',
        });
        await delivered({ serviceDate: day, externalRef: 'RX-9002' });

        const doomed = await admin.post(ORDERS).send({
            siteId: discharge.id, serviceType: 'stat', recipientName: 'Cancelled Patient',
            addressLine: '2 Waiting Street', zip: '78215', serviceDate: day, externalRef: 'RX-9003',
        });
        expect(doomed.status, JSON.stringify(doomed.body)).toBe(201);
        const killed = await admin.post(`${ORDERS}/${doomed.body.id}/events`)
            .send({ type: 'cancelled', reason: 'The pharmacy withdrew it' });
        expect(killed.status, JSON.stringify(killed.body)).toBe(201);
    });

    const summaryFor = async (agent) => (await agent.get(`${CLIENT}/summary?date=${day}`)).body;

    it('gives a cancelled delivery a figure of its own', async () => {
        /* THE BUG. It was in the total and in none of the figures, so the
           page quietly failed to account for it. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const s = await summaryFor(pharmacist);
        expect(s.byStatus.cancelled, 'the fixture should leave one cancelled').toBe(1);
        expect(s.cancelled).toBe(1);
    });

    it('counts anything without an outcome as still out', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const s = await summaryFor(pharmacist);
        /* The one created and left alone. Orders are inserted as 'ready', so
           that is the status this is really asserting about; pending is in
           OPEN_STATUSES for completeness and nothing produces it. */
        expect(s.outstanding).toBeGreaterThanOrEqual(1);
        expect(s.outstanding).toBe(
            (s.byStatus.pending ?? 0) + (s.byStatus.ready ?? 0)
            + (s.byStatus.assigned ?? 0) + (s.byStatus.picked_up ?? 0),
        );
    });

    it('adds up to the total, which is what a reader will check', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const s = await summaryFor(pharmacist);
        expect(s.outstanding + s.delivered + s.notDelivered + s.cancelled).toBe(s.total);
    });

    it('gives the same number of rows when the still out figure is opened', async () => {
        /* The figure and the list have to be one question. Two numbers that
           disagree on one screen is how a figure ends up quoted in a contract
           meeting without the basis it was counted on. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const s = await summaryFor(pharmacist);
        const open = await pharmacist.get(`${CLIENT}/orders?from=${day}&to=${day}&status=open`);
        expect(open.status).toBe(200);
        expect(open.body.orders.length).toBe(s.outstanding);
    });

    it('gives the same number of rows for delivered and for not delivered', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const s = await summaryFor(pharmacist);
        for (const [status, figure] of [['delivered', s.delivered], ['failed', s.notDelivered]]) {
            const res = await pharmacist.get(`${CLIENT}/orders?from=${day}&to=${day}&status=${status}`);
            expect(res.body.orders.length, `${status} should match its figure`).toBe(figure);
        }
    });
});

describe('the filters the drill-down needs', () => {
    it('reads open as every status without an outcome', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?status=open`);
        expect(res.status).toBe(200);
        for (const o of res.body.orders) {
            expect(['delivered', 'failed', 'cancelled'], `status ${o.status}`).not.toContain(o.status);
        }
    });

    it('still treats a real status as exactly that one', async () => {
        /* "open" is a group, and adding it must not have turned every status
           into a fuzzy match. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?status=delivered`);
        expect(res.body.orders.length).toBeGreaterThan(0);
        for (const o of res.body.orders) expect(o.status).toBe('delivered');
    });

    it('filters by service level, for the rows the performance page slices', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?serviceType=stat`);
        expect(res.status).toBe(200);
        expect(res.body.orders.length).toBeGreaterThan(0);
        for (const o of res.body.orders) expect(o.serviceType).toBe('stat');
    });

    /* ── OUT OF AREA, WHICH THIS ROUTE DID NOT UNDERSTAND ───────────────
     *
     * Added 3 December 2026 with the order screen's Out of zone box. That
     * box was specified as a frontend-only change and was not one: the
     * screen's "Export with proof of delivery" button hands its filters to
     * this route, which read status, pharmacy, service level, reference
     * and the search box, and silently ignored a zone. So the file would
     * have been the whole day under a heading saying thirty-nine
     * deliveries -- and a bundle that is wider than the list it came from
     * is the kind of thing nobody checks until an invoice is argued over. */
    it('filters to the deliveries outside every priced zone', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        /* 78006 is Boerne, which is in no zone of the bid table. */
        await delivered({ zip: '78006', externalRef: 'RX-9310' });

        const res = await pharmacist.get(`${CLIENT}/orders?zone=out_of_area`);
        expect(res.status, res.text).toBe(200);
        expect(res.body.orders.length).toBeGreaterThan(0);
        for (const o of res.body.orders) expect(o.zone).toBeNull();
        expect(res.body.orders.map((o) => o.reference)).toContain('RX-9310');
    });

    it('still takes a numbered zone, rather than honouring half the parameter', async () => {
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?zone=1`);
        expect(res.status, res.text).toBe(200);
        for (const o of res.body.orders) expect(o.zone).toBe(1);
    });

    it('ignores a zone that is not a number and not the words', async () => {
        /* Dropped rather than passed to SQL. The alternative is an empty
           list, which reads as "there are none out there" rather than as a
           broken link. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?zone=somewhere`);
        expect(res.status, res.text).toBe(200);
        expect(res.body.orders.length).toBeGreaterThan(0);
    });

    it('cannot reach another pharmacy with a zone filter either', async () => {
        /* The scope is applied before every caller-set filter and this is
           one more chance to get that ordering wrong. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        await delivered({ siteId: green.id, zip: '78006', recipientName: 'Other Counter Patient', externalRef: 'RX-9311' });

        const res = await pharmacist.get(`${CLIENT}/orders?zone=out_of_area`);
        expect(res.status).toBe(200);
        for (const o of res.body.orders) {
            expect(o.pharmacy).not.toBe('Robert B. Green Pharmacy');
        }
        expect(res.body.orders.map((o) => o.reference)).not.toContain('RX-9311');
    });

    it('answers an unknown status with nothing rather than with everything', async () => {
        /* A typo in a link must not quietly widen the list. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await pharmacist.get(`${CLIENT}/orders?status=nonsense`);
        expect(res.status).toBe(200);
        expect(res.body.orders).toHaveLength(0);
    });

    it('does not let either new filter reach another pharmacy', async () => {
        /* THE PROPERTY THE WHOLE PORTAL HOLDS. Two new parameters are two new
           chances to widen a query that is supposed to be narrowed by a
           membership. The scope is applied before them and neither can
           undo it. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        await delivered({ siteId: green.id, recipientName: 'Other Counter Patient', externalRef: 'RX-9100' });

        for (const qs of ['status=open', 'status=delivered', 'serviceType=stat', 'status=open&serviceType=stat']) {
            const res = await pharmacist.get(`${CLIENT}/orders?${qs}`);
            expect(res.status).toBe(200);
            const names = res.body.orders.map((o) => o.recipientName).join(' | ');
            expect(names, `with ${qs}`).not.toContain('Other Counter Patient');
            for (const o of res.body.orders) {
                expect(o.pharmacy, `with ${qs}`).not.toBe('Robert B. Green Pharmacy');
            }
        }
    });

    it('carries both filters into the export, which runs the same query', async () => {
        /* gatherOrders is shared on purpose. A filter that narrowed the
           screen and not the file would hand somebody a spreadsheet that did
           not match what they were looking at when they pressed the button. */
        const pharmacist = await agentFor('uh.pharmacist', 'client-pass-1');
        const list = await pharmacist.get(`${CLIENT}/orders?status=open&serviceType=stat`);
        expect(list.status).toBe(200);
        const file = await pharmacist
            .get(`${CLIENT}/orders.xlsx?status=open&serviceType=stat`)
            .buffer()
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            });
        expect(file.status).toBe(200);
        /* The audited row count is the comparable figure without parsing the
           workbook again, and uh-client-export.test.mjs already pins that
           the file is the list. */
        const audit = (await admin.get('/api/audit?action=client.export')).body.events[0];
        const detail = typeof audit.detail === 'string' ? JSON.parse(audit.detail) : audit.detail;
        expect(detail.rows).toBe(list.body.orders.length);
    });
});

/* ────────────────────────────────────── proof that it came back
 *
 * A pharmacy's question about a failed delivery is "where is my
 * medication", not "show me the door". The courier has photographed the
 * signed part 3 at the counter on every return since the signature came
 * off glass, and no screen showed it to the people whose medication it
 * was -- the same hole the doorstep photograph was in before 1.2.8.
 */
describe('the return form', () => {
    const client = () => srv.core.client;
    const projectId = () => srv.core.uhProjectId ?? null;

    /** A failed delivery that was carried back to a counter, with the one
     *  sheet that covers everything returned together. */
    async function broughtBack({ photographed = true } = {}) {
        const order = await delivered();
        /* Recorded through the API so the row is the shape the real thing
           produces, not one this test invented. */
        await admin.post(`${ORDERS}/${order.id}/events`).send({
            type: 'attempted', reason: 'nobody_home',
        });
        const pid = Number((await client().execute({
            sql: 'SELECT project_id FROM orders WHERE id = ?', args: [order.id],
        })).rows[0].project_id);

        let fileId = null;
        if (photographed) {
            const at = new Date().toISOString();
            /* order_id NULL: one sheet, several deliveries. That shape is
               the whole reason this needed its own lookup. */
            fileId = Number((await client().execute({
                sql: `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
                      VALUES (?, NULL, 'courier_form', ?, 'image/jpeg', 2048, 'stored', 'ada.courier', ?, ?) RETURNING id`,
                args: [pid, `uh/test/return/${Math.random()}.jpg`, at, at],
            })).rows[0].id);
        }
        await client().execute({
            sql: `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, file_id)
                  VALUES (?, ?, 'returned', ?, 'ada.courier', 'failed', 'failed', ?)`,
            args: [pid, order.id, new Date().toISOString(), fileId],
        });
        await client().execute({
            sql: 'UPDATE orders SET returned_at = ? WHERE id = ?',
            args: [new Date().toISOString(), order.id],
        });
        void projectId;
        return { order, fileId };
    }

    it('tells the pharmacy the signed sheet exists', async () => {
        const { order } = await broughtBack();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.status).toBe(200);
        expect(res.body.returnForm).toBeTruthy();
        /* Storage is unconfigured in tests, so it cannot be shown -- and
           saying why is the point. A flag the server guesses is a link to
           a 404. */
        expect(res.body.returnForm.available).toBe(false);
        expect(res.body.returnForm.reason).toMatch(/file storage is not configured/i);
    });

    it('says plainly when something came back with no photograph', async () => {
        const { order } = await broughtBack({ photographed: false });
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.body.returnForm.available).toBe(false);
        expect(res.body.returnForm.reason).toMatch(/no photograph of the signed return form/i);
    });

    it('says nothing at all about a delivery that never came back', async () => {
        /* A return is a custody fact, never an outcome: a delivery that
           arrived has no return form and the panel must not imply one is
           missing. */
        const order = await delivered();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}`);
        expect(res.body.returnForm).toEqual({ available: false, reason: '' });
    });

    it('refuses the photograph when storage cannot serve it, rather than 404', async () => {
        /* The two are different answers: "there is none" and "there is one
           and this server cannot reach it". A pharmacist told the first
           when the second is true stops asking. */
        const { order } = await broughtBack();
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}/return-form`);
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('files.unavailable');
    });

    it('has none to offer when nothing was photographed', async () => {
        const { order } = await broughtBack({ photographed: false });
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        expect((await uh.get(`${CLIENT}/orders/${order.id}/return-form`)).status).toBe(404);
    });

    it('is not found for another pharmacy, never forbidden', async () => {
        /* A 403 would confirm the delivery exists, which is itself
           something this viewer is not entitled to know. */
        const { order } = await broughtBack();
        await client().execute({
            sql: 'UPDATE orders SET site_id = ? WHERE id = ?', args: [green.id, order.id],
        });
        const uh = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await uh.get(`${CLIENT}/orders/${order.id}/return-form`);
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toMatch(/forbidden|not allowed/i);
    });

    it('shows an unscoped account nothing, as everywhere else', async () => {
        const { order } = await broughtBack();
        const nobody = await agentFor('uh.newstarter', 'client-pass-2');
        expect((await nobody.get(`${CLIENT}/orders/${order.id}/return-form`)).status).toBe(404);
    });
});

/* ───────────────────────────────────────────── how much of it comes back
 *
 * THE CONTRACT MANAGER COULD NOT SEE HIS OWN CONTRACT.
 *
 * The list stopped at five hundred rows with "narrow the dates to see the
 * rest", which is sound advice for a pharmacist looking at today and useless
 * to the person who oversees nine pharmacies and reconciles a month. He
 * reported it on 12 November 2026: he could not load more than five hundred
 * deliveries, and nothing told him how many there were.
 *
 * Two separate faults, and both are tested here, because fixing only the
 * first leaves somebody paging blind:
 *
 *   he may now ask for more than the first page;
 *   and the answer says how many there are either way.
 */
describe('the size of a list', () => {
    const rowsOf = async (query) => {
        const manager = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await manager.get(`${CLIENT}/orders?${query}`);
        expect(res.status).toBe(200);
        return res.body;
    };

    it('says how many deliveries the range holds, not only that there were more', async () => {
        await delivered();
        const body = await rowsOf(`from=${today}&to=${today}`);
        expect(body.total).toBe(body.orders.length);
        expect(body.truncated).toBe(false);
    });

    it('honours a smaller ceiling and reports the whole figure beside it', async () => {
        /* Stands in for the manager's month: ask for less than there is, and
           the figure still has to be the truth about the range. */
        await delivered();
        await delivered();
        const all = await rowsOf(`from=${today}&to=${today}`);
        expect(all.orders.length).toBeGreaterThan(1);

        const one = await rowsOf(`from=${today}&to=${today}&limit=1`);
        expect(one.orders).toHaveLength(1);
        expect(one.truncated).toBe(true);
        expect(one.total).toBe(all.total);
        expect(one.limit).toBe(1);
    });

    it('serves ten thousand rather than five hundred, and says what the ceiling is', async () => {
        /* The change itself. A browser handed a quarter of a million rows
           renders nothing and the reader concludes the portal is broken,
           which is where this started -- so there is still a ceiling, and
           the screen is told what it is rather than discovering it. */
        const body = await rowsOf(`from=${today}&to=${today}&limit=999999`);
        expect(body.maxRows).toBe(10000);
        expect(body.limit).toBe(10000);
    });

    it('treats nonsense as the first page rather than as nothing', async () => {
        /* A limit of 0, of -3 or of "all" must not produce an empty list that
           reads as a day with no deliveries in it. */
        await delivered();
        for (const limit of ['0', '-3', 'all', '']) {
            const body = await rowsOf(`from=${today}&to=${today}&limit=${limit}`);
            expect(body.limit, `limit=${limit}`).toBe(500);
            expect(body.orders.length, `limit=${limit}`).toBeGreaterThan(0);
        }
    });

    it('counts what the filters count, not the whole day', async () => {
        /* The figure is what the screen offers to load. If it counted the
           range while the rows were filtered, "show all 40" would load four
           and the reader would conclude deliveries had gone missing. */
        await delivered();
        const all = await rowsOf(`from=${today}&to=${today}`);
        const open = await rowsOf(`from=${today}&to=${today}&status=delivered&limit=1`);
        expect(open.total).toBeLessThanOrEqual(all.total);
        expect(open.total).toBeGreaterThan(0);
    });
});

/* ──────────────────────────────────── one end of a range, given on its own
 *
 * Found by filling the To box in a browser and leaving From empty, which is
 * how a person asks for everything up to a date. The reply was 400 and the
 * page rendered it as "Invalid request" with the filters gone -- no rows, no
 * boxes, nothing to undo it with except the browser button.
 *
 * The cause was the order of two fallbacks: `from` fell back to today and
 * `to` fell back to `from`, so a To in the past described a range running
 * backwards. /reports next door had always anchored on `to`, so the same two
 * dates worked on Performance and killed Deliveries.
 *
 * These four are the whole truth table, because the fix is a reordering and
 * a reordering is exactly the kind of change that quietly moves a case
 * nobody was looking at.
 */
describe('a date range with only one end filled in', () => {
    const ask = async (query) => {
        const portal = await agentFor('uh.pharmacist', 'client-pass-1');
        return portal.get(`${CLIENT}/orders${query ? `?${query}` : ''}`);
    };

    /* IT HAS TO BE IN THE PAST. The first version of this asked for
       to=today, which passed before the fix as well: `from` fell back to
       today and the range came out as today..today by accident. The bug
       only appears once the To date is behind today, which is also the only
       way anybody would use the box on its own. */
    const past = '2026-01-15';

    it('takes a To with no From as that single day', async () => {
        /* THE BUG. Anything other than 200 here is the dead page again. */
        const res = await ask(`to=${past}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.from).toBe(past);
        expect(res.body.to).toBe(past);
    });

    it('still takes a From with no To as that single day', async () => {
        await delivered();
        const res = await ask(`from=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.from).toBe(today);
        expect(res.body.to).toBe(today);
    });

    it('still reads neither as today', async () => {
        const res = await ask('');
        expect(res.status).toBe(200);
        expect(res.body.from).toBe(today);
        expect(res.body.to).toBe(today);
    });

    it('still refuses a range that genuinely runs backwards', async () => {
        /* The check earns its place only if something can still trip it.
           Both ends given, the later one first, is a typed mistake and
           should be told rather than quietly reversed: a reader who meant
           one of the two dates would otherwise get the wrong month and no
           sign of it. */
        const res = await ask(`from=${today}&to=2020-01-01`);
        expect(res.status).toBe(400);
        expect(res.body.details).toContain('to: is before from');
    });

    it('carries the same rule into both exports', async () => {
        /* gatherOrders feeds the spreadsheet and the proof bundle as well as
           the screen, so a To on its own has to reach all three. */
        await delivered();
        const portal = await agentFor('uh.pharmacist', 'client-pass-1');
        const sheet = await portal.get(`${CLIENT}/orders.xlsx?to=${past}`);
        expect(sheet.status).toBe(200);
        /* The bundle refuses an empty range on its own terms -- there is
           nothing finished back then -- and that refusal is the proof the
           dates were accepted. A 400 saying the range runs backwards is the
           failure this test is for, so the two are told apart by name. */
        const bundle = await portal.get(`${CLIENT}/orders-with-pod.zip?to=${past}`);
        expect([200, 400]).toContain(bundle.status);
        if (bundle.status === 400) expect(bundle.body.code).toBe('client.bundleEmpty');
    });
});

/* ─────────────── WHO IS CARRYING THIS COUNTER'S WORK ──────────────
 *
 * Asked for on 24 November 2026: a pharmacist could see who had each
 * delivery only by opening the deliveries one at a time, and what they
 * wanted was the dispatch board's lane list -- the drivers, and how far
 * along each one is.
 *
 * WHAT THESE TESTS ARE FOR IS THE DIFFERENCE BETWEEN THAT LIST AND THIS
 * ONE. The board's "19 of 23 done" is a driver's whole day across every
 * counter, and handing that to one pharmacy tells them how much the other
 * eight sent. The counts here are over the caller's own orders, the name is
 * a first name, and there is no last-seen clock. Each of those is a
 * disclosure if it regresses, and none of them would make a page look
 * broken -- so none of them would be noticed without a test.
 *
 * AND FROM 26 NOVEMBER, A FIFTH THING THAT WOULD NOT LOOK BROKEN EITHER:
 * who the section is for. It came off the whole portal on the 25th and
 * came back for counters only, because the accounts that rejected it
 * oversee nine pharmacies between them. A regression that served it to
 * the contract manager again would draw a perfectly correct screen that
 * three people have already said they do not want.
 */
describe('the drivers carrying a pharmacy\'s own deliveries', () => {
    let bump = 0;
    /** A second counter, so "scoped out" can be told from "not there". */
    let greenclerk;
    /** All nine pharmacies AND the oversight setting: the contract manager. */
    let oversight;

    beforeAll(async () => {
        await admin.post('/api/users').send({
            username: 'uh.greenclerk', name: 'Green Clerk', password: 'client-pass-3', role: 'staff',
        });
        await admin.put('/api/users/uh.greenclerk/memberships/uh').send({
            role: 'pharmacy', settings: { siteIds: [green.id] },
        });
        greenclerk = await agentFor('uh.greenclerk', 'client-pass-3');

        const every = (await admin.get('/api/projects/uh/uh/sites')).body.map((s) => s.id);
        await admin.post('/api/users').send({
            username: 'uh.oversight', name: 'Contract Manager', password: 'client-pass-4', role: 'staff',
        });
        await admin.put('/api/users/uh.oversight/memberships/uh').send({
            role: 'pharmacy', settings: { siteIds: every, overseesContract: true },
        });
        oversight = await agentFor('uh.oversight', 'client-pass-4');
    });

    /** An order at a site, on a run for a courier, left open. */
    async function waiting(siteId, courierUsername = 'ada.courier') {
        bump += 1;
        const created = await admin.post(ORDERS).send({
            siteId, serviceType: 'stat', recipientName: `Waiting ${bump}`,
            addressLine: `${bump} Rehearsal Way`, zip: '78215', description: 'Oral solids',
            quantity: 1, externalRef: `RX-${8000 + bump}`,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const run = await admin.post(RUNS).send({
            courierUsername, label: 'Run', orderIds: [created.body.id],
        });
        return { order: created.body, run: run.body };
    }

    /* A driver gets a lane per run, exactly as they do on the board, so
       every count here is read across their lanes rather than off one. */
    const lanesOf = (body, name) => body.lanes.filter((l) => l.courier.name === name);
    const sum = (body, name, field) =>
        lanesOf(body, name).reduce((n, l) => n + l.counts[field], 0);
    const stopsOf = (body, name) =>
        lanesOf(body, name).flatMap((l) => l.stops);

    it('names the driver by their first name and nothing more', async () => {
        await waiting(discharge.id);
        const client = await agentFor('uh.pharmacist', 'client-pass-1');

        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.forCounter, 'a pharmacy is a counter').toBe(true);

        expect(lanesOf(res.body, 'Ada').length, JSON.stringify(res.body.lanes)).toBeGreaterThan(0);
        /* The courier is "Ada Boleyn Fitzgerald" on the roster. */
        expect(JSON.stringify(res.body)).not.toMatch(/Boleyn|Fitzgerald/);
        /* And the handle they sign in with is not a client's to hold. */
        expect(JSON.stringify(res.body)).not.toMatch(/ada\.courier/);
    });

    it('counts this pharmacy\'s deliveries, not the driver\'s whole round', async () => {
        /* THE ONE THAT MATTERS. One van, two counters: if the total were
           the run's, Discharge could read off how much Green sent today by
           subtracting what it can see. */
        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const before = sum((await client.get(`${CLIENT}/drivers?date=${today}`)).body, 'Ada', 'total');

        await waiting(discharge.id);
        await waiting(green.id);
        await waiting(green.id);

        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(sum(res.body, 'Ada', 'total')).toBe(before + 1);
    });

    it('lists the stops themselves, and only this pharmacy\'s', async () => {
        /* The section is the board's lane, so the rows inside it are the
           point of it. A stop belonging to another counter appearing in
           this list would hand over a patient's name and address. */
        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const mine = await waiting(discharge.id);
        const theirs = await waiting(green.id);

        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        const ids = stopsOf(res.body, 'Ada').map((s) => s.order.id);
        expect(ids).toContain(mine.order.id);
        expect(ids).not.toContain(theirs.order.id);
        /* Not merely absent from the list: absent from the payload. */
        expect(JSON.stringify(res.body)).not.toContain(`Waiting ${bump}`);
    });

    it('gives each stop what a row needs and nothing that acts', async () => {
        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const made = await waiting(discharge.id);

        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        const stop = stopsOf(res.body, 'Ada').find((s) => s.order.id === made.order.id);
        expect(stop, JSON.stringify(res.body.lanes)).toBeTruthy();
        expect(typeof stop.sequence).toBe('number');
        for (const field of ['recipientName', 'address', 'city', 'zip', 'status', 'serviceType', 'sla']) {
            expect(stop.order, field).toHaveProperty(field);
        }
        /* Nothing a pharmacy could press, and no handle to press it with.
           The screen draws no control; this is the other half of that. */
        expect(JSON.stringify(res.body)).not.toMatch(/unassign|canAssign|allowMove|returnToPool/i);
    });

    it('says how many are still out, over those same orders', async () => {
        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        await waiting(discharge.id);
        await delivered();

        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(sum(res.body, 'Ada', 'done') + sum(res.body, 'Ada', 'remaining'))
            .toBe(sum(res.body, 'Ada', 'total'));
        expect(sum(res.body, 'Ada', 'remaining')).toBeGreaterThan(0);
        expect(sum(res.body, 'Ada', 'done')).toBeGreaterThan(0);
    });

    it('says whether they are working, and never when they were last seen', async () => {
        /* "on shift · 11 min ago" on the dispatch board is a presence
           trace. Whether somebody has started today is operational; where
           they were eleven minutes ago is not a client's business. */
        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        await waiting(discharge.id);

        const off = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(lanesOf(off.body, 'Ada').every((l) => l.courier.onShift === false)).toBe(true);

        const started = await admin.post('/api/projects/uh/uh/shifts/for/ada.courier/start').send({});
        expect(started.status, JSON.stringify(started.body)).toBe(201);

        const on = await client.get(`${CLIENT}/drivers?date=${today}`);
        const lane = lanesOf(on.body, 'Ada')[0];
        expect(lane.courier.onShift).toBe(true);
        /* Not "no clock in this field" -- no such field at all, and no
           position either. A map pin on a member of staff is a different
           thing to hand a client than a list of their own parcels. */
        expect(lane.courier).not.toHaveProperty('lastSeenAt');
        expect(lane.courier).not.toHaveProperty('position');
        expect(JSON.stringify(on.body)).not.toMatch(/lastSeen|minutesSince|shiftStarted|"lat"|"lng"/);
    });

    it('leaves out a driver who is carrying nothing of theirs', async () => {
        await admin.post('/api/users').send({
            username: 'bo.courier', name: 'Bo Courier', password: 'courier-pass-1', role: 'driver',
        });
        await admin.put('/api/users/bo.courier/memberships/uh').send({ role: 'courier', settings: {} });
        await waiting(green.id, 'bo.courier');

        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.body.lanes.map((l) => l.courier.name)).not.toContain('Bo');

        /* THE COUNTER THAT SENT IT DOES SEE BO, which is what makes the
           line above about scope rather than about the run having failed
           to be built. It used to be the admin who proved this; an admin
           now gets the empty answer below, deliberately, so the proof had
           to move to somebody who is actually a counter. */
        const theirs = await greenclerk.get(`${CLIENT}/drivers?date=${today}`);
        expect(theirs.body.forCounter).toBe(true);
        expect(theirs.body.lanes.map((l) => l.courier.name)).toEqual(expect.arrayContaining(['Bo']));
    });

    it('tells an account with no pharmacies why it is empty', async () => {
        const nobody = await agentFor('uh.newstarter', 'client-pass-2');
        const res = await nobody.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.lanes).toEqual([]);
        /* forCounter STAYS TRUE, and that is not a slip. It answers
           "are these figures this caller's own counters' work", not
           "may this caller see anything" -- and for a client account
           with no pharmacies the honest answer is yes, there just are
           not any. The empty lane list above is what the page acts on.
           Asserted rather than left implied because the field was a
           permission for the first hour of its life and the next reader
           will assume it still is. */
        expect(res.body.forCounter, 'a client, however few sites').toBe(true);
        expect(res.body.notes.join(' ')).toMatch(/No pharmacies are assigned/);
    });

    /* ─────────────────── AND WHO IT IS NOT FOR ──────────────────
     *
     * One kind of account, and it is the whole reason the section could
     * come back: it was shipped to everybody on 24 November and rejected
     * on the 25th by the three accounts that oversee nine counters
     * between them, for whom it is a roster of our staff rather than a
     * list of their own parcels.
     *
     * AN EMPTY ANSWER AND NOT A REFUSAL, deliberately: a 403 on a portal
     * route is a page that errors, and nothing here is forbidden to
     * them. They are simply not the reader it is written for.
     */
    it('is not for the contract manager or billing, who asked for it off', async () => {
        await waiting(discharge.id);

        const res = await oversight.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.lanes).toEqual([]);
        /* NOT EMPTY FOR WANT OF WORK. This account is scoped to all nine
           pharmacies including the one that has a driver out on it right
           now, so without the gate it would be the fullest lane list on
           the contract. */
        const counter = await agentFor('uh.pharmacist', 'client-pass-1');
        expect((await counter.get(`${CLIENT}/drivers?date=${today}`)).body.lanes.length)
            .toBeGreaterThan(0);
    });

    it('shows our own staff the whole contract, and says that is what it is', async () => {
        /* THIS WAS AN EMPTY ANSWER FOR THE FIRST HOUR OF THE SECTION'S
           LIFE AND THAT WAS A MISTAKE. It was gated on wholeProject too,
           reasoning that "3 of 5 of YOUR deliveries" is meaningless to a
           viewer with no counter. True -- but it made the section
           invisible to the only people who could check it, and the first
           thing that happened was somebody opening the portal as an
           administrator, seeing nothing, and reporting it broken.

           So staff get lanes, over the project rather than a counter,
           and `forCounter` is what stops the page claiming otherwise. */
        const mine = await waiting(discharge.id);
        const elsewhere = await waiting(green.id);

        const res = await admin.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.status).toBe(200);
        expect(res.body.forCounter, 'these figures are not one counter\'s').toBe(false);
        expect(res.body.lanes.length).toBeGreaterThan(0);

        /* AND IT REALLY IS THE WHOLE PROJECT, not the caller's sites --
           an admin has no sites, so a scoped query would have returned
           nothing and still satisfied the line above. Two counters'
           stops have to be in there. */
        const ids = res.body.lanes.flatMap((l) => l.stops.map((s) => s.order.id));
        expect(ids).toContain(mine.order.id);
        expect(ids).toContain(elsewhere.order.id);
    });

    it('still narrows a counter to its own stops, now that staff are not narrowed', async () => {
        /* The branch added for staff is one `if` away from widening
           every caller to the project, which would hand one pharmacy
           another's patient names and would look entirely normal. */
        const mine = await waiting(discharge.id);
        const theirs = await waiting(green.id);

        const client = await agentFor('uh.pharmacist', 'client-pass-1');
        const res = await client.get(`${CLIENT}/drivers?date=${today}`);
        expect(res.body.forCounter).toBe(true);
        const ids = res.body.lanes.flatMap((l) => l.stops.map((s) => s.order.id));
        expect(ids).toContain(mine.order.id);
        expect(ids).not.toContain(theirs.order.id);
    });
});
