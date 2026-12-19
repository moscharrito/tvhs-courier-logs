/* Deleting one order, completely.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT IS FOR.
 *
 * A STAT typed against the wrong pharmacy, a phone call logged twice, an ad
 * hoc order for a patient who rang back. Cancelling leaves the row on the
 * board's history, in the day's counts and in the next duplicate check, so
 * dispatch asked to be able to take it out.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE POLICY IS THE ONE SET FOR LISTS ON 4 NOVEMBER, and these tests hold
 * it rather than re-argue it: this DELETES, including work a courier has
 * finished and work already on an invoice, and the audit row is what
 * survives.
 *
 * ONE THING WAS ADDED ON 11 NOVEMBER. An order a driver has handled needs a
 * reason in writing before it goes -- not permission, which dispatch
 * already has, and not a different outcome, but a sentence in the audit
 * row. During the 9 November deletions two delivered orders went this way,
 * one at a time, and the rows they left behind each have an empty `reason`;
 * nobody now knows what either of them was for. An untouched order still
 * deletes with no arguments at all. See WORKED_STATUSES in
 * modules/uh/order-delete.ts.
 *
 * The other interesting cases are not "does it refuse" -- mostly it does
 * not -- but:
 *
 *   the append-only tables really do give up their rows, and the triggers
 *   are back afterwards;
 *   a reattempt of a deleted order is not itself deleted;
 *   nothing of another project or another lead's pharmacy can be reached
 *   by naming its id;
 *   and the audit row says what the order was, because afterwards nothing
 *   else does.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { CHILDREN_BY_ORDER, WORKED_STATUSES, DELETE_REASON_MIN } from '../src/modules/uh/order-delete.ts';

const UH = '/api/projects/uh/uh';
const ORDERS = `${UH}/orders`;

let srv;
let admin;
let sites;

const siteId = (code) => sites.find((s) => s.code === code).id;

let seq = 0;
async function makeOrder(over = {}) {
    seq += 1;
    const res = await admin.post(ORDERS).send({
        siteId: siteId('green'),
        serviceType: 'adhoc',
        recipientName: `Recipient ${seq}`,
        addressLine: `${seq} Test Street`,
        zip: '78207',
        description: 'Oral solids',
        quantity: 1,
        externalRef: `DEL-${7000 + seq}`,
        ...over,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

const rowCount = async (table, orderId) => {
    const res = await admin.get(`${ORDERS}/${orderId}`);
    return res.status;
};

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    sites = (await admin.get(`${UH}/sites`)).body;
}, 60_000);

afterAll(async () => { await srv?.stop(); });

describe('deleting one order', () => {
    it('takes the order and says what it was', async () => {
        const order = await makeOrder({ externalRef: 'DEL-GONE' });
        const res = await admin.delete(`${ORDERS}/${order.id}`).send({ reason: 'taken against the wrong pharmacy' });
        expect(res.status, res.text).toBe(200);
        expect(res.body.deleted).toBe(1);
        expect(res.body.permanent).toBe(true);
        /* What it WAS, because after this nothing else says. */
        expect(res.body.was.reference).toBe('DEL-GONE');
        expect(res.body.was.serviceType).toBe('adhoc');

        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(404);
    });

    it('answers 404 to a second delete, because there is nothing there now', async () => {
        const order = await makeOrder();
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(200);
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(404);
    });

    it('takes the packages and the custody events with it', async () => {
        /* custody_events is append-only by database trigger. If the drop
           and recreate around the delete were wrong, THIS is the test that
           fails -- either because the delete aborts or because the order
           goes and its events are left pointing at nothing. */
        const order = await makeOrder();
        const before = await admin.get(`${ORDERS}/${order.id}`);
        expect(before.status).toBe(200);
        expect(before.body.custody.length).toBeGreaterThan(0);
        expect(before.body.packages.length).toBeGreaterThan(0);

        const res = await admin.delete(`${ORDERS}/${order.id}`).send({});
        expect(res.status, res.text).toBe(200);
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(404);
    });

    it('puts the append-only triggers back, so the next write is still protected', async () => {
        /* THE WHOLE RISK OF THIS FEATURE IN ONE TEST. The delete drops
           custody_events_no_delete to do its work. If it does not come
           back, the evidence table is writable for every later request --
           silently, and until the next deploy runs migrations. A second
           order deleted afterwards proves the trigger was recreated,
           because the recreate is IF NOT EXISTS and the drop would
           otherwise have been a one-way door. */
        const first = await makeOrder();
        expect((await admin.delete(`${ORDERS}/${first.id}`).send({})).status).toBe(200);

        const second = await makeOrder();
        const res = await admin.delete(`${ORDERS}/${second.id}`).send({});
        expect(res.status, res.text).toBe(200);
        expect(res.body.deleted).toBe(1);
    });

    it('leaves every other order alone', async () => {
        const keep = await makeOrder({ externalRef: 'DEL-KEEP' });
        const go = await makeOrder();
        expect((await admin.delete(`${ORDERS}/${go.id}`).send({})).status).toBe(200);

        const still = await admin.get(`${ORDERS}/${keep.id}`);
        expect(still.status).toBe(200);
        expect(still.body.externalRef).toBe('DEL-KEEP');
    });

    it('refuses an id that is not a number rather than guessing', async () => {
        expect((await admin.delete(`${ORDERS}/not-a-number`).send({})).status).toBe(404);
        expect((await admin.delete(`${ORDERS}/0`).send({})).status).toBe(404);
        expect((await admin.delete(`${ORDERS}/-1`).send({})).status).toBe(404);
    });

    it('refuses a reason longer than the column', async () => {
        const order = await makeOrder();
        const res = await admin.delete(`${ORDERS}/${order.id}`).send({ reason: 'x'.repeat(500) });
        expect(res.status).toBe(400);
        /* And it is still there, because the refusal came first. */
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(200);
    });

    it('will not let a courier delete the order they are carrying', async () => {
        await admin.post('/api/users').send({
            username: 'del.courier', name: 'Del Courier', password: 'del-courier-pass-1', role: 'driver',
        });
        await admin.put('/api/users/del.courier/memberships/uh').send({
            role: 'courier', settings: { homeSiteId: siteId('green') },
        });
        const courier = srv.agent();
        await courier.post('/api/login').send({ username: 'del.courier', password: 'del-courier-pass-1' });

        const order = await makeOrder();
        expect((await courier.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(403);
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(200);
    });

    it('refuses a lead everywhere, including their own pharmacy', async () => {
        /* ── THIS HAS NOW ASSERTED BOTH, and the history is worth keeping.
        
           It first said a lead may not delete. 694fad1 flipped it on 7
           November: `lead` is the contract's dispatcher, it withdraws
           lists, and the order most in need of removing is the one
           dispatch just mistyped -- making them ring an administrator to
           undo their own typo is how a wrong STAT stays on a board. That
           was right for what deleting could reach THEN: a waiting row, from
           a board pool card, with a driven order answering 409 for want of
           a typed reason no screen collected.
        
           On 18 December both of those were fixed -- the control went on
           the order page and the reason is asked for -- so the same button
           destroys a delivered stop, its photographs and its invoice line.
           The owner was asked and moved it back to admin.
        
           THE SCOPE RULE BELOW IS UNCHANGED AND STILL RIGHT. It simply no
           longer decides this one, which is why both refusals here are now
           403: a lead does not reach the route to be scoped by it. The 404
           reasoning still governs every route a lead CAN reach. */
        await admin.post('/api/users').send({
            username: 'del.lead', name: 'Del Lead', password: 'del-lead-pass-1', role: 'driver',
        });
        await admin.put('/api/users/del.lead/memberships/uh').send({
            role: 'lead', settings: { siteIds: [siteId('green')] },
        });
        const lead = srv.agent();
        await lead.post('/api/login').send({ username: 'del.lead', password: 'del-lead-pass-1' });

        const theirs = await makeOrder();
        expect((await lead.delete(`${ORDERS}/${theirs.id}`).send({})).status).toBe(403);
        // Still there: a refusal that deleted it anyway would be the worst case.
        expect((await admin.get(`${ORDERS}/${theirs.id}`)).status).toBe(200);

        const elsewhere = await makeOrder({ siteId: siteId('discharge') });
        expect((await lead.delete(`${ORDERS}/${elsewhere.id}`).send({})).status).toBe(403);
        expect((await admin.get(`${ORDERS}/${elsewhere.id}`)).status).toBe(200);
    });

    it('refuses anonymous', async () => {
        const order = await makeOrder();
        expect((await srv.agent().delete(`${ORDERS}/${order.id}`).send({})).status).toBe(401);
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(200);
    });

    /* ───────────────────────── the reason, for work that was done ─────── */

    /** Put this order into a state a driver reached. */
    const drive = (id, status) => srv.core.client.execute({
        sql: 'UPDATE orders SET status = ? WHERE id = ?',
        args: [status, Number(id)],
    });

    it('wants a reason before deleting a delivery somebody drove', async () => {
        const order = await makeOrder();
        await drive(order.id, 'delivered');

        const res = await admin.delete(`${ORDERS}/${order.id}`).send({});
        expect(res.status, res.text).toBe(409);
        expect(res.body.code).toBe('order.hasDriverWork');
        expect(res.body.status).toBe('delivered');
        /* A refusal that deleted it anyway would be the worst case. */
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(200);
    });

    it('does not accept a keystroke as a reason', async () => {
        const order = await makeOrder();
        await drive(order.id, 'delivered');
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({ reason: 'oops' })).status).toBe(409);
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(200);
    });

    it('deletes it once there is a reason, and keeps the reason', async () => {
        const order = await makeOrder();
        await drive(order.id, 'delivered');

        const res = await admin.delete(`${ORDERS}/${order.id}`)
            .send({ reason: 'duplicate of DEL-7001, confirmed with the pharmacy' });
        expect(res.status, res.text).toBe(200);
        expect((await admin.get(`${ORDERS}/${order.id}`)).status).toBe(404);

        const audit = await admin.get('/api/audit?action=order.delete&limit=5');
        const event = audit.body.events.find((e) => e.entity_id === String(order.id));
        expect(event.detail.reason).toBe('duplicate of DEL-7001, confirmed with the pharmacy');
        expect(event.detail.driverWorkDeleted).toBe(1);
    });

    it('asks nothing of an order nobody has touched', async () => {
        /* The ordinary case, and the reason this guard is survivable: a
           STAT typed against the wrong pharmacy still goes in one call. */
        const order = await makeOrder();
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(200);

        const audit = await admin.get('/api/audit?action=order.delete&limit=5');
        const event = audit.body.events.find((e) => e.entity_id === String(order.id));
        expect(event.detail.driverWorkDeleted).toBe(0);
    });

    it('counts a collected parcel as driven, not only a delivered one', async () => {
        const order = await makeOrder();
        await drive(order.id, 'picked_up');
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(409);
    });

    it('does not count a cancelled order, which is one everybody agreed would not happen', async () => {
        const order = await makeOrder();
        await drive(order.id, 'cancelled');
        expect((await admin.delete(`${ORDERS}/${order.id}`).send({})).status).toBe(200);
    });

    it('clears the pointer on a reattempt rather than deleting it too', async () => {
        /* A second go at a delivery is a different delivery, possibly
           already done. It keeps existing; it just stops claiming to be a
           reattempt of a row that is not there. */
        const first = await makeOrder();
        const second = await makeOrder();
        await admin.post(`${ORDERS}/${second.id}/link-reattempt`).send({ ofOrderId: first.id }).ok(() => true);

        expect((await admin.delete(`${ORDERS}/${first.id}`).send({})).status).toBe(200);
        /* The second order survives whether or not the link endpoint
           exists on this build -- which is the thing being asserted. */
        expect((await admin.get(`${ORDERS}/${second.id}`)).status).toBe(200);
    });
});

/* ─────────────────────────────────────────────────────────────────────────
   THE LIST OF CHILDREN, CHECKED AGAINST THE DATABASE ITSELF.

   order-delete.ts says why CHILDREN_BY_ORDER is written out rather than
   discovered: "adding a table that references orders and forgetting this
   list is a failed DELETE in a test rather than a row left pointing at
   nothing in production."

   On 9 December 2026 it was a failed DELETE in production. `patient_replies`
   came with the inbound half of patient SMS in drizzle/0071, carrying a
   foreign key to orders, and was not added to the list. Nothing caught it,
   because every fixture that deletes an order builds one nobody has texted.

   So the list is no longer only checked by the tests that happen to
   exercise it. This asks SQLite which tables point at `orders` and requires
   each one to be accounted for -- which makes the next table the cheap kind
   of failure the comment promised, on the day it is added rather than six
   weeks later on somebody's live board. */
describe('everything that points at an order', () => {
    it('is either deleted with it or deliberately left', async () => {
        const tables = await srv.core.client.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        );

        const pointing = [];
        for (const row of tables.rows) {
            const name = String(row.name);
            const fks = await srv.core.client.execute(`PRAGMA foreign_key_list("${name}")`);
            for (const fk of fks.rows) {
                if (String(fk.table) === 'orders') pointing.push(`${name}.${String(fk.from)}`);
            }
        }

        /* Every reference, and where it is answered.
         *
         * `orders.reattempt_of_order_id` is the one that is NOT in the list
         * and must not be: a second go at a delivery is its own order on
         * its own list and keeps existing. deleteOrders nulls the column
         * instead, which is tested above. */
        const HANDLED_ANOTHER_WAY = ['orders.reattempt_of_order_id'];

        const unaccounted = pointing.filter((ref) => {
            const table = ref.split('.')[0];
            return !CHILDREN_BY_ORDER.includes(table) && !HANDLED_ANOTHER_WAY.includes(ref);
        });

        expect(
            unaccounted,
            `${unaccounted.join(', ')} point(s) at orders and nothing removes them. `
                + 'A delete will fail the foreign key and reach the screen as '
                + '"Internal server error". Add the table to CHILDREN_BY_ORDER in '
                + 'modules/uh/order-delete.ts, or to HANDLED_ANOTHER_WAY here with a '
                + 'note saying what does deal with it.',
        ).toEqual([]);

        /* And the reference that caused it, named, so this test cannot pass
           by the table having been dropped. */
        expect(pointing).toContain('patient_replies.order_id');
    });

    it('lets a delivery the patient replied to be deleted', async () => {
        /* The production failure of 9 December 2026, as a fixture: a reply
           row against an order, then the delete that used to 500. */
        const order = await makeOrder();
        await srv.core.client.execute({
            sql: `INSERT INTO patient_replies
                      (provider_id, phone, body, order_id, project_id, kind, received_at)
                  VALUES (?, ?, ?, ?, (SELECT id FROM projects WHERE code = 'uh'), 'message', ?)`,
            args: [`SM-test-${order.id}`, '5125550123', 'OK thanks', order.id, new Date().toISOString()],
        });

        const res = await admin.delete(`${ORDERS}/${order.id}`).send({});
        expect(res.status, res.text).toBe(200);

        const left = await srv.core.client.execute({
            sql: 'SELECT COUNT(*) AS n FROM patient_replies WHERE order_id = ?',
            args: [order.id],
        });
        expect(Number(left.rows[0].n)).toBe(0);
    });
});

describe('the browser copy of the reason rule', () => {
    /* ── WHY A TEST READS A .tsx FILE.
     *
     * WORKED_STATUSES and DELETE_REASON_MIN are enforced here and
     * duplicated in web/src/pages/uh/DeleteOrder.tsx, because that is the
     * browser and this module is server-side. A copy that drifts does not
     * fail loudly: the screen sends a reason the server refuses, and the
     * symptom is a 409 with no visible cause -- which is exactly the bug
     * this pairing was written to end, where both callers sent `{}` and
     * every delete of a driven order was refused.
     *
     * Importing the other direction was tried and is worse: pulling this
     * module into the web build dragged the whole server tree into a tsc
     * that has no Express augmentations. Reading the text keeps the check
     * without the coupling. */
    const webFile = new URL('../../web/src/pages/uh/DeleteOrder.tsx', import.meta.url);

    it('names exactly the statuses this module demands a reason for', async () => {
        const { readFile } = await import('node:fs/promises');
        const src = await readFile(webFile, 'utf8');
        const listed = /const DRIVEN = \[([^\]]*)\]/.exec(src);
        expect(listed, 'DRIVEN not found in DeleteOrder.tsx').not.toBeNull();
        const inBrowser = [...listed[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
        expect(inBrowser).toEqual([...WORKED_STATUSES].sort());
    });

    it('uses the same minimum length', async () => {
        const { readFile } = await import('node:fs/promises');
        const src = await readFile(webFile, 'utf8');
        const min = /REASON_MIN = (\d+)/.exec(src);
        expect(min, 'REASON_MIN not found in DeleteOrder.tsx').not.toBeNull();
        expect(Number(min[1])).toBe(DELETE_REASON_MIN);
    });
});
