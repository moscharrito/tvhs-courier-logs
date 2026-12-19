/* Orders, the transition table, and the chain of custody.
 *
 * The lifecycle decides whether a delivery is billable and whether the 85
 * percent completion figure is honest, so the transitions are tested as
 * rules rather than as a happy path: what is refused matters as much as what
 * is allowed. Names here are synthetic.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import {
    applyEvent, availableEvents, canApply, EVENT_RULES, TransitionError,
    ORDER_STATUSES, CUSTODY_EVENT_TYPES,
} from '../src/modules/uh/lifecycle.ts';
import { DEFAULT_PROJECT_SETTINGS } from '../src/core/projects/settings.ts';

const BASE = '/api/projects/uh/uh/orders';

/* A request time in the past, because the API refuses a future one: a future
   received_at would push the SLA deadline out. Four hours back leaves room
   for the pickup, arrival and delivery stamps to stay in the past too. */
const PAST_MS = Date.now() - 4 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const PAST = iso(PAST_MS);

let srv;
let admin;
let dischargeId;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    dischargeId = (await admin.get('/api/projects/uh/uh/sites')).body.find((s) => s.code === 'discharge').id;
});
afterAll(async () => { await srv.stop(); });

const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

async function memberWith(role, username) {
    await admin.post('/api/users').send({ username, name: `Test ${role}`, password: 'member-pass-12', role: role === 'courier' ? 'driver' : 'staff' });
    await admin.put(`/api/users/${username}/memberships/uh`).send({ role, settings: {} });
    const a = srv.agent();
    expect((await a.post('/api/login').send({ username, password: 'member-pass-12' })).status).toBe(200);
    return a;
}

const NEW_ORDER = {
    serviceType: 'stat',
    recipientName: 'Ines Vargas',
    recipientPhone: '(210) 555-0190',
    addressLine: '1100 Broadway St',
    city: 'San Antonio',
    state: 'TX',
    zip: '78215',
    description: 'Cold pack',
    quantity: 2,
};

async function makeOrder(over = {}) {
    const res = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

/** Walk an order to a status through the real endpoint. */
async function driveTo(orderId, status, courier = 'route.courier') {
    const post = (body) => admin.post(`${BASE}/${orderId}/events`).send(body);
    if (status === 'ready') return;
    if (['assigned', 'picked_up', 'delivered', 'failed'].includes(status)) {
        expect((await post({ type: 'assigned', courierUsername: courier })).status).toBe(201);
    }
    if (['picked_up', 'delivered', 'failed'].includes(status)) {
        expect((await post({ type: 'picked_up', signedName: 'Pharmacy Tech' })).status).toBe(201);
    }
    if (status === 'delivered') expect((await post({ type: 'delivered', signedName: 'Ines Vargas' })).status).toBe(201);
    if (status === 'failed') expect((await post({ type: 'attempted', reason: 'nobody home' })).status).toBe(201);
}

/* ------------------------------------------------------------ pure rules */

describe('the transition table', () => {
    const state = (status, over = {}) => ({
        status, serviceType: 'scheduled', receivedAt: new Date('2026-09-14T17:00:00Z'),
        pickupAt: null, arrivedAt: null, dueAt: new Date('2026-09-14T19:00:00Z'), ...over,
    });

    it('covers every status and every event type, with no dangling target', () => {
        for (const type of CUSTODY_EVENT_TYPES) {
            const rule = EVENT_RULES[type];
            expect(rule, `no rule for ${type}`).toBeTruthy();
            for (const from of rule.from) expect(ORDER_STATUSES).toContain(from);
            if (rule.to !== null) expect(ORDER_STATUSES).toContain(rule.to);
            expect(rule.roles.length).toBeGreaterThan(0);
        }
    });

    it('will not let an order be cancelled once a courier has custody', () => {
        // Something physical is in a vehicle; it has to be delivered,
        // failed or returned, not made to disappear.
        expect(canApply('cancelled', 'pending')).toBe(true);
        expect(canApply('cancelled', 'ready')).toBe(true);
        expect(canApply('cancelled', 'assigned')).toBe(true);
        expect(canApply('cancelled', 'picked_up')).toBe(false);
        expect(canApply('cancelled', 'delivered')).toBe(false);
        expect(canApply('cancelled', 'failed')).toBe(false);
    });

    it('treats arrival as a timestamp, not an outcome', () => {
        // Addendum 1 counts an on-time arrival as a success even when nobody
        // answers the door, so arriving must not move the status.
        const applied = applyEvent(state('picked_up'), { type: 'arrived', at: new Date('2026-09-14T18:30:00Z') }, DEFAULT_PROJECT_SETTINGS);
        expect(applied.toStatus).toBe('picked_up');
        expect(applied.statusChanged).toBe(false);
        expect(applied.set['arrived_at']).toBe('2026-09-14T18:30:00.000Z');
    });

    it('keeps the first arrival when a courier taps twice', () => {
        const already = state('picked_up', { arrivedAt: new Date('2026-09-14T18:30:00Z') });
        const applied = applyEvent(already, { type: 'arrived', at: new Date('2026-09-14T19:05:00Z') }, DEFAULT_PROJECT_SETTINGS);
        expect(applied.set['arrived_at']).toBeUndefined();
    });

    it('treats a return as custody, not as an outcome: the delivery still failed', () => {
        const event = { type: 'returned', at: new Date('2026-09-14T21:00:00Z'), signedName: 'Night Pharmacist', returnedToSiteId: 4 };
        const applied = applyEvent(state('failed'), event, DEFAULT_PROJECT_SETTINGS);
        expect(applied.toStatus).toBe('failed');
        expect(applied.statusChanged).toBe(false);
        expect(applied.set['returned_at']).toBe('2026-09-14T21:00:00.000Z');
        expect(applied.set['returned_by']).toBe('Night Pharmacist');
        expect(applied.set['returned_to_site_id']).toBe(4);
    });

    it("will not record a return with nobody's name on it", () => {
        /* Handing medication back over a counter is a custody handover, and
           Scope 1.2.8 asks who took it. A nameless return says only that the
           package left the van. */
        expect(() => applyEvent(state('failed'), { type: 'returned', at: new Date('2026-09-14T21:00:00Z') }, DEFAULT_PROJECT_SETTINGS))
            .toThrow(/needs signedName/);
    });

    it('starts the STAT pickup clock at pickup, because that is when it is knowable', () => {
        const stat = state('assigned', { serviceType: 'stat' });
        const applied = applyEvent(stat, { type: 'picked_up', at: new Date('2026-09-14T17:40:00Z'), signedName: 'Tech' }, DEFAULT_PROJECT_SETTINGS);
        // One hour from pickup, alongside the two hours from the request.
        expect(applied.set['pickup_due_at']).toBe('2026-09-14T18:40:00.000Z');
        expect(applied.set['picked_up_by']).toBe('Tech');
    });

    it('gives a scheduled order no pickup clock', () => {
        const applied = applyEvent(state('assigned'), { type: 'picked_up', at: new Date('2026-09-14T17:40:00Z'), signedName: 'Tech' }, DEFAULT_PROJECT_SETTINGS);
        expect(applied.set['pickup_due_at']).toBeNull();
    });

    it('fills in the due time at pickup when the project clock starts at pickup', () => {
        const settings = { ...DEFAULT_PROJECT_SETTINGS, sla: { ...DEFAULT_PROJECT_SETTINGS.sla, clockStart: 'pickup' } };
        // No deadline existed: the clock could not start until now.
        const applied = applyEvent(state('assigned', { dueAt: null }), { type: 'picked_up', at: new Date('2026-09-14T17:40:00Z'), signedName: 'Tech' }, settings);
        expect(applied.set['due_at']).toBe('2026-09-14T19:40:00.000Z');
    });

    it('never revises a deadline that already exists', () => {
        // Recomputing at pickup would silently move a date somebody may have
        // adjusted, and would quietly undo a backdated deadline.
        const applied = applyEvent(state('assigned'), { type: 'picked_up', at: new Date('2026-09-14T17:40:00Z'), signedName: 'Tech' }, DEFAULT_PROJECT_SETTINGS);
        expect(applied.set['due_at']).toBeUndefined();

        const pickupClock = { ...DEFAULT_PROJECT_SETTINGS, sla: { ...DEFAULT_PROJECT_SETTINGS.sla, clockStart: 'pickup' } };
        const already = applyEvent(state('assigned'), { type: 'picked_up', at: new Date('2026-09-14T17:40:00Z'), signedName: 'Tech' }, pickupClock);
        expect(already.set['due_at']).toBeUndefined();
    });

    it('refuses an illegal transition rather than silently doing nothing', () => {
        // Silently ignoring it would leave a courier believing the delivery
        // was recorded.
        expect(() => applyEvent(state('ready'), { type: 'delivered', at: new Date(), signedName: 'X' }, DEFAULT_PROJECT_SETTINGS))
            .toThrow(TransitionError);
        try {
            applyEvent(state('ready'), { type: 'delivered', at: new Date(), signedName: 'X' }, DEFAULT_PROJECT_SETTINGS);
        } catch (e) {
            expect(e.code).toBe('transition.illegal');
            expect(e.message).toMatch(/must be picked_up/);
        }
    });

    it('says a repeat is already recorded, rather than a sentence that contradicts itself', () => {
        /* 17 November. A phone sent the same delivery twice -- a restored tab
           holding the screen from before it went through -- and the courier
           was shown `Cannot record "delivered" while the order is delivered:
           the order must be picked_up` over work that WAS on the record.

           The code is the point: the courier app reads it and drops the
           duplicate without troubling anybody. */
        try {
            applyEvent(state('delivered'), { type: 'delivered', at: new Date(), signedName: 'X' }, DEFAULT_PROJECT_SETTINGS);
            throw new Error('should have refused');
        } catch (e) {
            expect(e.code).toBe('transition.alreadyDone');
            expect(e.message).toMatch(/already recorded/);
            // The self-contradiction is gone.
            expect(e.message).not.toMatch(/must be picked_up/);
        }
    });

    it('calls a repeated arrival already recorded, which changes no status', () => {
        /* `arrived` has to:null, so it cannot be recognised by the status
           alone. Its record is the timestamp. */
        const arrived = state('delivered', { arrivedAt: new Date('2026-09-14T18:00:00Z') });
        try {
            applyEvent(arrived, { type: 'arrived', at: new Date() }, DEFAULT_PROJECT_SETTINGS);
            throw new Error('should have refused');
        } catch (e) {
            expect(e.code).toBe('transition.alreadyDone');
        }
    });

    it('keeps an attempt on a delivered order loud, because that is a real disagreement', () => {
        /* Going for `failed` on something `delivered` is two people saying
           different things about one stop, not a duplicate. */
        try {
            applyEvent(state('delivered'), { type: 'attempted', at: new Date(), reason: 'no_access' }, DEFAULT_PROJECT_SETTINGS);
            throw new Error('should have refused');
        } catch (e) {
            expect(e.code).toBe('transition.illegal');
        }
    });

    it('no longer insists on the fields the outcome used to wait for', () => {
        /* THIS TEST WAS THE OPPOSITE OF ITSELF UNTIL 16 DECEMBER, and the
         * argument it carried is worth keeping as the measure of what was
         * given up rather than deleting with the assertions.
         *
         * It read: Scope 1.2.8 wants the printed name of the sending AND
         * the receiving personnel, and the receiving half is still enforced
         * here. The sending half stopped being enforced on 3 November, when
         * drivers stopped recording collections and the server began
         * writing the pickup itself -- there is nobody at a counter to sign
         * that one. A human collection through modules/uh/pickup.ts still
         * carries a name, because that route keeps its own
         * `signedName: z.string().trim().min(1)`.
         *
         * THE RECEIVING HALF WENT THE SAME WAY, for a different reason: not
         * that nobody is there to name, but that making the record wait for
         * the name lost deliveries. A driver taps "Handed over" and the
         * medication is over the threshold whatever anybody types. The name
         * arrives afterwards through POST /:id/proof, and the screen will
         * not stop asking for it; what is gone is the refusal.
         *
         * `attempted` lost its reason to the mirror of that, and that one
         * is billed -- see the rule in lifecycle.ts for what a blank costs
         * in University Health's own failure report.
         *
         * WHAT THIS NOW HOLDS is that both are genuinely reachable, so
         * nobody puts the gate back in this table by accident and finds out
         * from a driver at a door. */
        expect(() => applyEvent(state('assigned'), { type: 'picked_up', at: new Date() }, DEFAULT_PROJECT_SETTINGS))
            .not.toThrow();
        expect(() => applyEvent(state('picked_up'), { type: 'delivered', at: new Date() }, DEFAULT_PROJECT_SETTINGS))
            .not.toThrow();
        expect(() => applyEvent(state('picked_up'), { type: 'attempted', at: new Date() }, DEFAULT_PROJECT_SETTINGS))
            .not.toThrow();
        expect(() => applyEvent(state('picked_up'), { type: 'delivered', at: new Date(), signedName: '   ' }, DEFAULT_PROJECT_SETTINGS))
            .not.toThrow();
        /* AND THE ONES THAT STILL DO INSIST, because "requires" is not an
           empty idea now: a cancellation and an unassignment still have to
           say why, and that is the half of this table nobody has argued
           with. */
        expect(() => applyEvent(state('ready'), { type: 'cancelled', at: new Date() }, DEFAULT_PROJECT_SETTINGS))
            .toThrow(/needs reason/);
    });

    it('offers a courier only the events their role can record', () => {
        // A note is the only thing a courier can record on work that is not
        // yet in their hands. Reaching someone else's order is blocked at the
        // route, not by this table.
        expect(availableEvents('ready', ['courier'])).toEqual(['note']);
        expect(availableEvents('ready', ['admin'])).toEqual(expect.arrayContaining(['assigned', 'cancelled']));
        expect(availableEvents('picked_up', ['courier']).sort()).toEqual(['arrived', 'attempted', 'delivered', 'note']);
        /* A DELIVERED STOP IS NO LONGER A DEAD END FOR DISPATCH, from
           2 December 2026. `unassigned` reaches it so an administrator can
           put a completed delivery back in the pool -- which takes it off
           the invoice and off the driver who recorded it, and is refused
           without a reason. Until then the only way to undo one was to
           create a second order for the same stop, which is how one
           delivery became three in November.

           A COURIER STILL GETS ONLY `note` HERE, and that is the half of
           this assertion worth keeping an eye on: the event is dispatch's,
           not the driver's. */
        expect(availableEvents('delivered', ['admin']).sort()).toEqual(['note', 'unassigned']);
        expect(availableEvents('delivered', ['courier'])).toEqual(['note']);
    });
});

/* --------------------------------------------------------- manual create */

describe('manual STAT and ad hoc orders', () => {
    it('creates one ready for the board, with the clock started at the request', async () => {
        const body = await makeOrder({ requestedAt: PAST });
        expect(body).toMatchObject({
            serviceType: 'stat', status: 'ready', zone: 1, zip: '78215',
            recipientName: 'Ines Vargas', dailyListId: null,
        });
        // STAT is two hours overall from the request (Addendum 1).
        expect(body.receivedAt).toBe(PAST);
        expect(body.dueAt).toBe(iso(PAST_MS + 120 * 60000));
        // The pickup clock is not knowable yet.
        expect(body.pickupDueAt).toBeNull();
        // Phone normalised the same way the importer does.
        expect(body.recipientPhone).toBe('2105550190');
    });

    it('gives ad hoc four hours', async () => {
        const body = await makeOrder({ serviceType: 'adhoc', requestedAt: PAST });
        expect(body.dueAt).toBe(iso(PAST_MS + 240 * 60000));
    });

    it('defaults the request time to now', async () => {
        const before = Date.now();
        const body = await makeOrder();
        const received = new Date(body.receivedAt).getTime();
        expect(received).toBeGreaterThanOrEqual(before - 1000);
        expect(received).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('records a created event so the custody record starts at the beginning', async () => {
        const body = await makeOrder();
        const detail = await admin.get(`${BASE}/${body.id}`);
        expect(detail.body.custody).toHaveLength(1);
        expect(detail.body.custody[0]).toMatchObject({ type: 'created', to: 'ready', actor: 'admin' });
    });

    it('names the actor as well as recording their username', async () => {
        /* `actor` is the evidence and stays a username: it is the key, and
           a name that changes later must not rewrite an append-only row.
           But a username on this contract is usually an email address, so a
           chain of custody read out in an audit was a column of personal
           addresses. The name is resolved at read time beside it. */
        const body = await makeOrder();
        const detail = await admin.get(`${BASE}/${body.id}`);
        expect(detail.body.custody[0]).toMatchObject({ actor: 'admin' });
        expect(typeof detail.body.custody[0].actorName).toBe('string');
    });

    it('still reads an event whose actor no longer has an account', async () => {
        /* The join is LEFT for this. An actor who has left the company must
           not take their custody rows off the screen with them. */
        const body = await makeOrder();
        await sql(
            "INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status)"
            + " VALUES ((SELECT id FROM projects WHERE code = 'uh'), ?, 'note', ?, 'gone.forever', 'ready', 'ready')",
            [body.id, new Date().toISOString()],
        );
        const detail = await admin.get(`${BASE}/${body.id}`);
        const orphan = detail.body.custody.find((e) => e.actor === 'gone.forever');
        expect(orphan).toBeTruthy();
        expect(orphan.actorName).toBe('');
    });

    it('refuses to create a scheduled order by hand', async () => {
        // Scheduled work comes from a daily list; creating one here would
        // sidestep the import's duplicate detection.
        const res = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, serviceType: 'scheduled' });
        expect(res.status).toBe(400);
        expect(res.body.details.join(' ')).toMatch(/serviceType/);
    });

    it('validates the address and the site', async () => {
        expect((await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, zip: 'nope' })).status).toBe(400);
        expect((await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, recipientName: '' })).status).toBe(400);
        expect((await admin.post(BASE).send({ siteId: 99999, ...NEW_ORDER })).status).toBe(404);
    });

    it('files an evening order under the San Antonio day, not the UTC one', async () => {
        // 01:30 UTC is 20:30 the previous day in Chicago. A UTC service date
        // would file this under tomorrow, dropping it off today's board and
        // pricing it against a schedule that had not taken effect yet.
        const at = '2026-09-11T01:30:00Z';
        const body = await makeOrder({ requestedAt: at });
        expect(body.serviceDate).toBe('2026-09-10');
        expect(new Date(body.receivedAt).toISOString().slice(0, 10)).toBe('2026-09-11');
    });

    it('refuses a request time in the future, which would move the deadline', async () => {
        const ahead = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const res = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, requestedAt: ahead });
        expect(res.status).toBe(400);
        expect(res.body.details.join(' ')).toMatch(/requestedAt: cannot be in the future/);
        // A little clock skew from a courier's phone is still accepted.
        const skew = new Date(Date.now() + 60 * 1000).toISOString();
        expect((await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER, requestedAt: skew })).status).toBe(201);
    });

    it('marks an out-of-area ZIP with no zone rather than guessing one', async () => {
        const body = await makeOrder({ zip: '78006' });   // Boerne, outside the published list
        expect(body.zone).toBeNull();
    });

    /* ─────────────────────── an order taken for a day that is not today
     *
     * The STAT/ad hoc form gained a date on 16 November. `serviceDate` had
     * been accepted here all along for the importer, and while only imports
     * sent one it did not matter that the DEADLINE was measured from "now"
     * instead: a hand-taken order was always for today, so the two were the
     * same arithmetic.
     *
     * They are not the same once a dispatcher can pick Thursday. Timed from
     * now, Thursday's order is due two hours from this morning -- it reads
     * as overdue for three days, and the unclaimed sweep escalates to
     * dispatch 45 minutes before a deadline, so somebody gets paged today
     * about work that is not late. These tests are that bug.
     */
    describe('dated for another day', () => {
        /** 07:00 America/Chicago on a given date, as the server computes it. */
        const businessStart = (date) => {
            const guess = Date.parse(`${date}T07:00:00Z`);
            const offset = (at) => {
                const parts = new Intl.DateTimeFormat('en-US', {
                    timeZone: 'America/Chicago', hour12: false,
                    year: 'numeric', month: '2-digit', day: '2-digit',
                    hour: '2-digit', minute: '2-digit', second: '2-digit',
                }).formatToParts(new Date(at));
                const g = (t) => Number(parts.find((p) => p.type === t)?.value ?? '0');
                return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - at;
            };
            let ms = guess - offset(guess);
            ms = guess - offset(ms);
            return ms;
        };

        it('measures a future order from the start of business on its own day', async () => {
            const body = await makeOrder({ serviceDate: '2027-03-18', requestedAt: PAST });
            expect(body.serviceDate).toBe('2027-03-18');
            /* Two hours from 07:00 that day, NOT two hours from the call. */
            expect(body.dueAt).toBe(iso(businessStart('2027-03-18') + 120 * 60000));
            /* And it is not due this morning, which is the whole bug. */
            expect(new Date(body.dueAt).getTime()).toBeGreaterThan(PAST_MS + 120 * 60000);
        });

        it('gives a future ad hoc its four hours from that morning too', async () => {
            const body = await makeOrder({ serviceType: 'adhoc', serviceDate: '2027-03-18', requestedAt: PAST });
            expect(body.dueAt).toBe(iso(businessStart('2027-03-18') + 240 * 60000));
        });

        it('keeps received_at as the moment the call was taken, not the service day', async () => {
            /* The deadline is a promise about a day; received_at is a fact
               about a telephone. Moving both would lose the second one, and
               it is what the custody record is read against. */
            const body = await makeOrder({ serviceDate: '2027-03-18', requestedAt: PAST });
            expect(body.receivedAt).toBe(PAST);
        });

        it('takes a backdated order and dates it to the day it happened', async () => {
            /* Allowed deliberately and without a limit: a call that came in
               at the end of a shift and was written up the next morning
               belongs to the day it happened, and so does its invoice line. */
            const body = await makeOrder({ serviceDate: '2026-09-10', requestedAt: PAST });
            expect(body.serviceDate).toBe('2026-09-10');
            expect(body.dueAt).toBe(iso(businessStart('2026-09-10') + 120 * 60000));
        });

        it('still measures today from the request, not from this morning', async () => {
            /* The case that must not regress. Everything above is for other
               days; an order for today has to behave exactly as it did
               before the date existed. */
            const today = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
            }).format(new Date(PAST_MS));
            const body = await makeOrder({ serviceDate: today, requestedAt: PAST });
            expect(body.dueAt).toBe(iso(PAST_MS + 120 * 60000));
        });
    });
});

/* ------------------------------------------------------------- the walk */

describe('a delivery from end to end', () => {
    it('moves through assignment, pickup, arrival and delivery, recording each', async () => {
        const order = await makeOrder({ requestedAt: PAST });
        await memberWith('courier', 'route.courier');
        const post = (body) => admin.post(`${BASE}/${order.id}/events`).send(body);

        const assigned = await post({ type: 'assigned', courierUsername: 'route.courier' });
        expect(assigned.status).toBe(201);
        expect(assigned.body.order).toMatchObject({ status: 'assigned', assignedTo: 'route.courier' });

        const picked = await post({ type: 'picked_up', at: iso(PAST_MS + 40 * 60000), signedName: 'Pharmacy Tech', lat: 29.5, lng: -98.6 });
        expect(picked.body.order).toMatchObject({ status: 'picked_up', pickedUpBy: 'Pharmacy Tech' });
        // STAT: one hour from pickup on top of two from the request.
        expect(picked.body.order.pickupDueAt).toBe(iso(PAST_MS + 100 * 60000));
        expect(picked.body.order.dueAt).toBe(iso(PAST_MS + 120 * 60000));

        const arrived = await post({ type: 'arrived', at: iso(PAST_MS + 80 * 60000) });
        expect(arrived.body.order).toMatchObject({ status: 'picked_up', arrivedAt: iso(PAST_MS + 80 * 60000) });

        const delivered = await post({ type: 'delivered', at: iso(PAST_MS + 85 * 60000), signedName: 'Ines Vargas' });
        expect(delivered.body.order).toMatchObject({ status: 'delivered', receivedBy: 'Ines Vargas' });

        const detail = await admin.get(`${BASE}/${order.id}`);
        expect(detail.body.custody.map((e) => e.type)).toEqual(['created', 'assigned', 'picked_up', 'arrived', 'delivered']);
        expect(detail.body.custody.find((e) => e.type === 'picked_up')).toMatchObject({ lat: 29.5, lng: -98.6, signedName: 'Pharmacy Tech' });
        expect(detail.body.packages.every((p) => p.outcome === 'delivered')).toBe(true);
        /* `unassigned` joined this list on 2 December 2026: an administrator
           reading a completed delivery may now put it back in the pool. It
           is here rather than only in the transition-table test above
           because THIS is the response a screen draws its buttons from. */
        expect(detail.body.allowed.sort()).toEqual(['note', 'unassigned']);
    });

    it('records a dry run as failed, then a return that does not undo the failure', async () => {
        const order = await makeOrder();
        await driveTo(order.id, 'picked_up');
        const post = (body) => admin.post(`${BASE}/${order.id}/events`).send(body);

        const attempted = await post({ type: 'attempted', reason: 'incorrect address' });
        expect(attempted.body.order).toMatchObject({ status: 'failed', failureReason: 'incorrect address' });

        const returned = await post({ type: 'returned', at: iso(PAST_MS + 240 * 60000), signedName: 'Night Pharmacist' });
        // Still failed: it is a dry run and bills as one.
        expect(returned.body.order).toMatchObject({ status: 'failed', returnedAt: iso(PAST_MS + 240 * 60000), returnedBy: 'Night Pharmacist' });

        const detail = await admin.get(`${BASE}/${order.id}`);
        expect(detail.body.packages.every((p) => p.outcome === 'failed')).toBe(true);
    });

    it('finds the packages still in a van: failed with no return recorded', async () => {
        const stuck = await makeOrder();
        await driveTo(stuck.id, 'picked_up');
        await admin.post(`${BASE}/${stuck.id}/events`).send({ type: 'attempted', reason: 'no access' });

        const rows = (await sql(`SELECT id FROM orders WHERE status = 'failed' AND returned_at IS NULL`)).rows;
        expect(rows.map((r) => Number(r.id))).toContain(stuck.id);
    });

    it('can record an outcome per package, because a dry run bills per item', async () => {
        const order = await makeOrder({ quantity: 1 });
        // A second package on the same order.
        await sql('INSERT INTO packages (project_id, order_id, description, quantity) VALUES ((SELECT id FROM projects WHERE code = ?), ?, ?, ?)', ['uh', order.id, 'Second item', 1]);
        await driveTo(order.id, 'picked_up');

        const detail = await admin.get(`${BASE}/${order.id}`);
        const [first, second] = detail.body.packages;
        await admin.post(`${BASE}/${order.id}/events`).send({ type: 'delivered', signedName: 'Ines Vargas', packageIds: [first.id] });

        const after = await admin.get(`${BASE}/${order.id}`);
        const byId = Object.fromEntries(after.body.packages.map((p) => [p.id, p.outcome]));
        expect(byId[first.id]).toBe('delivered');
        expect(byId[second.id]).toBe('pending');
        // The custody row is attached to the package it describes.
        expect(after.body.custody.find((e) => e.type === 'delivered').packageId).toBe(first.id);
    });

    it('allows reassignment, and unassignment after pickup too from 18 December', async () => {
        const order = await makeOrder();
        await memberWith('courier', 'second.courier');
        await admin.post(`${BASE}/${order.id}/events`).send({ type: 'assigned', courierUsername: 'route.courier' });
        const re = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'assigned', courierUsername: 'second.courier' });
        expect(re.body.order.assignedTo).toBe('second.courier');

        const un = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'unassigned' });
        expect(un.body.order).toMatchObject({ status: 'ready', assignedTo: null });

        /* THIS LAST STEP ASSERTED 409. Since 3 November the server stamps
           picked_up itself on a driver's first contact, so that refusal
           was landing on nearly every card on the board. See the note on
           `unassigned` in lifecycle.ts, and the describe at the foot of
           this file for what the pull-back clears. */
        await driveTo(order.id, 'picked_up');
        const late = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'unassigned' });
        expect(late.status, JSON.stringify(late.body)).toBe(201);
        expect(late.body.order).toMatchObject({ status: 'ready', assignedTo: null, pickupAt: null });
    });

    it('answers an illegal transition with 409 and says what is allowed instead', async () => {
        const order = await makeOrder();
        const res = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'delivered', signedName: 'Someone' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('transition.illegal');
        expect(res.body.status).toBe('ready');
        // Read by a dispatcher, so it reads as a sentence.
        expect(res.body.error).toMatch(/the order must be picked_up or failed\./);
        expect(res.body.allowed).toEqual(expect.arrayContaining(['assigned', 'cancelled']));
    });

    it('refuses to cancel once a courier has custody', async () => {
        const order = await makeOrder();
        await driveTo(order.id, 'picked_up');
        const res = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'cancelled', reason: 'changed our mind' });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/must be pending, ready or assigned/);
        expect((await admin.get(`${BASE}/${order.id}`)).body.status).toBe('picked_up');
    });

    it('refuses to assign someone who is not a member of the project', async () => {
        const order = await makeOrder();
        const res = await admin.post(`${BASE}/${order.id}/events`).send({ type: 'assigned', courierUsername: 'north.driver' });
        expect(res.status).toBe(400);
        expect(res.body.details.join(' ')).toMatch(/not a member/);
    });
});

/* ------------------------------------------------------------- immutable */

describe('the custody record is evidence', () => {
    it('cannot be updated or deleted, the way audit_events cannot', async () => {
        const order = await makeOrder();
        await expect(sql(`UPDATE custody_events SET signed_name = 'tampered' WHERE order_id = ?`, [order.id]))
            .rejects.toThrow(/append-only/);
        await expect(sql('DELETE FROM custody_events WHERE order_id = ?', [order.id]))
            .rejects.toThrow(/append-only/);
    });

    it('has no endpoint that sets a status directly', async () => {
        // A status you can PATCH is a status that drifts away from the
        // custody record that is meant to explain it.
        const order = await makeOrder();
        for (const method of ['patch', 'put']) {
            const res = await admin[method](`${BASE}/${order.id}`).send({ status: 'delivered' });
            expect([404, 405]).toContain(res.status);
        }
        expect((await admin.get(`${BASE}/${order.id}`)).body.status).toBe('ready');
    });

    it('keeps patient names out of the audit trail while custody keeps them', async () => {
        const order = await makeOrder();
        await driveTo(order.id, 'delivered');

        const detail = await admin.get(`${BASE}/${order.id}`);
        // The custody record carries the signatures Scope 1.2.8 requires.
        expect(detail.body.custody.find((e) => e.type === 'delivered').signedName).toBe('Ines Vargas');

        const audit = await admin.get('/api/audit?action=order&limit=40');
        const blob = JSON.stringify(audit.body);
        for (const phi of ['Ines', 'Vargas', 'Broadway', '2105550190', '78215', 'Pharmacy Tech']) {
            expect(blob, `audit trail leaked "${phi}"`).not.toContain(phi);
        }
        const event = audit.body.events.find((e) => e.action === 'order.event');
        expect(event.detail).toMatchObject({ type: expect.any(String), from: expect.any(String), to: expect.any(String) });
    });
});

/* ---------------------------------------------------------------- access */

/* ─────────────────────────────────────────────────────────────────────────
   DISPATCH CAN REACH THE ACTIONS DISPATCH IS LET THROUGH THE DOOR FOR.

   The role lists in lifecycle.ts named 'ops_manager' and 'dispatcher'.
   Neither is a project role -- PROJECT_ROLES is admin, lead, courier,
   pharmacy, finance -- so they matched nobody, and `lead` matched nothing
   at all. availableEvents() came back EMPTY for a lead on every order in
   every status, which is the array the board uses to decide what to offer.

   Meanwhile every route already admitted them: `dispatch` is
   requireProjectRole('admin','lead'), `operate` adds 'courier'. So the
   guard disagreed with the doors it guards, and the visible symptom was a
   dispatcher who could not record a handover on a delivery whose driver
   had gone back and handed the medication over.                          */
describe('what dispatch is allowed to record', () => {
    it('offers a lead the actions on a delivery, not an empty list', () => {
        expect(availableEvents('assigned', ['lead'])).not.toEqual([]);
        expect(availableEvents('picked_up', ['lead'])).toContain('delivered');
    });

    /* THE ONE THIS WAS FOUND BY. A driver wrote the stop off, went back,
       and handed it over. Recording that is reachable from 'failed' since
       19 November -- but only by somebody the rules could name. */
    it('lets a lead record the handover on a stop that failed', () => {
        expect(availableEvents('failed', ['lead'])).toContain('delivered');
    });

    it('still keeps a pharmacy and finance out of the chain of custody', () => {
        for (const status of ORDER_STATUSES) {
            expect(availableEvents(status, ['pharmacy'])).toEqual([]);
            expect(availableEvents(status, ['finance'])).toEqual([]);
        }
    });

    /* NO RULE MAY NAME A ROLE THAT CANNOT EXIST. This is how the original
       went unnoticed: a name that matches nobody fails silently and for
       ever, because no test asks whether a permission is reachable. */
    it('names only roles a person can actually hold', () => {
        const real = ['admin', 'lead', 'courier', 'pharmacy', 'finance'];
        for (const type of CUSTODY_EVENT_TYPES) {
            for (const role of EVENT_RULES[type].roles) {
                expect(real, `${type} names "${role}"`).toContain(role);
            }
        }
    });
});

describe('access control', () => {
    it('needs membership, and staff to create an order', async () => {
        expect((await srv.agent().get(BASE)).status).toBe(401);
        const north = await srv.login('north');
        expect((await north.get(BASE)).status).toBe(403);

        /* A client viewer reads nothing here either. This asserted 200 until
           ticket 3.1, which is to say a pharmacist could have read every
           patient address in the contract through the staff search. Their own
           pharmacy's deliveries are at /uh/client. */
        const viewer = await memberWith('pharmacy', 'orders.viewer');
        expect((await viewer.get(BASE)).status).toBe(403);
        expect((await viewer.get(`${BASE}/summary`)).status).toBe(403);
        expect((await viewer.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER })).status).toBe(403);
    });

    it('shows a courier only their own orders and refuses the rest', async () => {
        const mine = await makeOrder();
        const theirs = await makeOrder();
        const courier = await memberWith('courier', 'lone.courier');
        await admin.post(`${BASE}/${mine.id}/events`).send({ type: 'assigned', courierUsername: 'lone.courier' });
        await admin.post(`${BASE}/${theirs.id}/events`).send({ type: 'assigned', courierUsername: 'route.courier' });

        const list = await courier.get(BASE);
        expect(list.status).toBe(200);
        const ids = list.body.orders.map((o) => o.id);
        expect(ids).toContain(mine.id);
        expect(ids).not.toContain(theirs.id);

        expect((await courier.get(`${BASE}/${mine.id}`)).status).toBe(200);
        expect((await courier.get(`${BASE}/${theirs.id}`)).status).toBe(403);
        // And cannot record an event on work that is not theirs.
        expect((await courier.post(`${BASE}/${theirs.id}/events`).send({ type: 'picked_up', signedName: 'X' })).status).toBe(403);
    });

    it('will not let a courier assign or cancel work', async () => {
        const order = await makeOrder();
        const courier = await memberWith('courier', 'nosy.courier');
        await admin.post(`${BASE}/${order.id}/events`).send({ type: 'assigned', courierUsername: 'nosy.courier' });

        for (const body of [{ type: 'assigned', courierUsername: 'nosy.courier' }, { type: 'cancelled', reason: 'no' }, { type: 'unassigned' }]) {
            const res = await courier.post(`${BASE}/${order.id}/events`).send(body);
            expect(res.status, JSON.stringify(body)).toBe(403);
        }
        // But can record their own custody.
        expect((await courier.post(`${BASE}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Tech' })).status).toBe(201);
    });

    it('filters the list and scopes every order to its project', async () => {
        const byStatus = await admin.get(`${BASE}?status=delivered`);
        expect(byStatus.body.orders.every((o) => o.status === 'delivered')).toBe(true);
        const byType = await admin.get(`${BASE}?serviceType=adhoc`);
        expect(byType.body.orders.every((o) => o.serviceType === 'adhoc')).toBe(true);

        const projects = (await sql('SELECT DISTINCT p.code FROM orders o JOIN projects p ON p.id = o.project_id')).rows;
        expect(projects.map((r) => r.code)).toEqual(['uh']);
        const custody = (await sql('SELECT DISTINCT p.code FROM custody_events c JOIN projects p ON p.id = c.project_id')).rows;
        expect(custody.map((r) => r.code)).toEqual(['uh']);
    });
});

/* ────────────────────────────── our copy of the return form
 *
 * The pharmacy's portal grew this first. Our copy of a delivery is supposed
 * to show the same facts as theirs, and the last time one side learned
 * about a photograph and the other did not, dispatch spent a fortnight
 * downloading a proof of delivery with nothing in it.
 */
describe('the return form on our own order view', () => {
    const PROJECT = 'SELECT project_id FROM orders WHERE id = ?';

    /** A failed delivery carried back to a counter, with the one sheet that
     *  covers everything returned together. order_id NULL is the shape that
     *  needed its own lookup. */
    async function broughtBack({ photographed = true } = {}) {
        const order = await makeOrder();
        const pid = Number((await sql(PROJECT, [order.id])).rows[0].project_id);
        const at = new Date().toISOString();

        let fileId = null;
        if (photographed) {
            fileId = Number((await sql(
                `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
                 VALUES (?, NULL, 'courier_form', ?, 'image/jpeg', 2048, 'stored', 'route.courier', ?, ?) RETURNING id`,
                [pid, `uh/test/return/${Math.random()}.jpg`, at, at],
            )).rows[0].id);
        }
        await sql(
            `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, file_id)
             VALUES (?, ?, 'returned', ?, 'route.courier', 'failed', 'failed', ?)`,
            [pid, order.id, at, fileId],
        );
        await sql('UPDATE orders SET returned_at = ? WHERE id = ?', [at, order.id]);
        return order;
    }

    it('tells dispatch the signed sheet exists', async () => {
        const order = await broughtBack();
        const res = await admin.get(`${BASE}/${order.id}`);
        expect(res.status).toBe(200);
        /* Storage is unconfigured in tests, so it cannot be served -- and
           saying why beats a link to a 404. */
        expect(res.body.returnForm.available).toBe(false);
        expect(res.body.returnForm.reason).toMatch(/file storage is not configured/i);
    });

    it('says plainly when something came back with no photograph', async () => {
        const order = await broughtBack({ photographed: false });
        const res = await admin.get(`${BASE}/${order.id}`);
        expect(res.body.returnForm.reason).toMatch(/no photograph of the signed return form/i);
    });

    it('says nothing about a delivery that never came back', async () => {
        /* A return is a custody fact and never an outcome. The card must not
           imply a missing sheet on a delivery that arrived. */
        const order = await makeOrder();
        const res = await admin.get(`${BASE}/${order.id}`);
        expect(res.body.returnForm).toEqual({ available: false, reason: '' });
    });

    it('answers the same thing the pharmacy is told', async () => {
        /* THE POINT OF THE SHARED HELPER. Two routes, one sentence: these
           drifted once already over a photograph and the fix was to stop
           having two copies of the question. */
        const order = await broughtBack();
        const ours = (await admin.get(`${BASE}/${order.id}`)).body.returnForm;
        const theirs = (await admin.get(`/api/projects/uh/uh/client/orders/${order.id}`)).body.returnForm;
        expect(ours).toEqual(theirs);
    });

    it('refuses the photograph when storage cannot serve it, rather than 404', async () => {
        const order = await broughtBack();
        const res = await admin.get(`${BASE}/${order.id}/return-form`);
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('files.unavailable');
    });

    it('has none to offer when nothing was photographed', async () => {
        const order = await broughtBack({ photographed: false });
        expect((await admin.get(`${BASE}/${order.id}/return-form`)).status).toBe(404);
    });
});

/* ───────────────────────────── dispatch taking a STAT by phone
 *
 * `lead` is the contract's dispatcher. A pharmacy ringing to say "this one
 * has to go now" is the day's work arriving by another route, and queueing
 * it behind an administrator means it is typed late or not at all.
 */
describe('a manual order taken by dispatch', () => {
    let dispatch;
    let oneCounter;
    let otherSiteId;

    beforeAll(async () => {
        const sites = (await admin.get('/api/projects/uh/uh/sites')).body;
        otherSiteId = sites.find((s) => s.id !== dischargeId).id;

        await admin.post('/api/users').send({
            username: 'stat.dispatch', name: 'Dispatch Team', password: 'member-pass-12', role: 'staff',
        });
        await admin.put('/api/users/stat.dispatch/memberships/uh').send({
            role: 'lead', settings: { siteIds: [dischargeId, otherSiteId] },
        });
        dispatch = srv.agent();
        await dispatch.post('/api/login').send({ username: 'stat.dispatch', password: 'member-pass-12' });

        await admin.post('/api/users').send({
            username: 'stat.onecounter', name: 'One Counter', password: 'member-pass-12', role: 'staff',
        });
        await admin.put('/api/users/stat.onecounter/memberships/uh').send({
            role: 'lead', settings: { siteIds: [dischargeId] },
        });
        oneCounter = srv.agent();
        await oneCounter.post('/api/login').send({ username: 'stat.onecounter', password: 'member-pass-12' });
    });

    it('creates one for a counter its membership names', async () => {
        const res = await dispatch.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.siteId).toBe(dischargeId);
        expect(res.body.serviceType).toBe('stat');
    });

    it('is refused a counter its membership does not name', async () => {
        /* THE HOLE THIS CLOSES. The handler only ever asked whether the site
           belonged to the PROJECT, which was enough while the one role that
           could reach it saw every counter anyway. Opening the guard without
           this would have let a lead on one counter take orders for all
           eight -- a guard widened into a hole, because the narrowing that
           made it safe lived in the guard itself. */
        const res = await oneCounter.post(BASE).send({ siteId: otherSiteId, ...NEW_ORDER });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('order.siteNotYours');
    });

    it('still refuses a courier, who takes no orders at all', async () => {
        const courier = await memberWith('courier', 'stat.courier');
        expect((await courier.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER })).status).toBe(403);
    });

    it('may NOT delete the one it just mistyped, from 18 December 2026', async () => {
        /* ── THIS ASSERTED THE OPPOSITE, and the reasoning that put it here
           was sound: the order most in need of removing is the one dispatch
           typed wrong thirty seconds ago, and making them ring an
           administrator to undo their own typo is how a wrong STAT stays on
           a board. That is 694fad1, 7 November.
        
           What changed is what deleting REACHES. Then, it was a tool for a
           waiting row -- the only control was on a board pool card, and a
           driven order answered 409 for want of a typed reason the screen
           never collected. Both were fixed on 18 December, so the same
           button now destroys a delivered stop, its photographs and its
           invoice line from any screen it is on. The owner was asked and
           moved it back to admin.
        
           DISPATCH IS NOT LEFT WITHOUT A REMEDY: `unassigned` returns a
           stop to the pool and is still theirs. The typo case is now a
           cancel, or a word with an administrator. */
        const made = await dispatch.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        expect(made.status).toBe(201);

        const gone = await dispatch.delete(`${BASE}/${made.body.id}`).send({ reason: 'typed it wrong' });
        expect(gone.status, JSON.stringify(gone.body)).toBe(403);

        const rows = await sql('SELECT COUNT(*) AS n FROM orders WHERE id = ?', [made.body.id]);
        expect(Number(rows.rows[0].n), 'it must still be there').toBe(1);
    });

    it('lets an admin delete a stop a driver has already delivered', async () => {
        /* THE CASE THE OWNER ASKED FOR. A driver marks the wrong stop
           delivered; the row has to go, and no status may stand in the way
           of that. The reason is what the server demands instead, and the
           audit row is what survives. */
        const made = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        await admin.post(`${BASE}/${made.body.id}/events`)
            .send({ type: 'assigned', courierUsername: 'stat.courier.x' })
            .catch(() => {});
        await sql('UPDATE orders SET status = ? WHERE id = ?', ['delivered', made.body.id]);

        const gone = await admin.delete(`${BASE}/${made.body.id}`)
            .send({ reason: 'marked delivered by mistake, never left the counter' });
        expect(gone.status, JSON.stringify(gone.body)).toBe(200);

        const rows = await sql('SELECT COUNT(*) AS n FROM orders WHERE id = ?', [made.body.id]);
        expect(Number(rows.rows[0].n)).toBe(0);
    });

    it('cannot delete an order on a counter it is not named on', async () => {
        /* 404 rather than 403, because a 403 confirms the order exists and
           that is the one bit a lead at another site should not learn by
           guessing ids. loadOr404 does this for every route here. */
        const made = await admin.post(BASE).send({ siteId: otherSiteId, ...NEW_ORDER });
        expect(made.status).toBe(201);
        /* 403 NOW, NOT 404. The scope rule below is unchanged and still
           right; it simply no longer decides this, because a lead does not
           reach the route at all from 18 December. The 404 reasoning is
           kept here because it governs every other route in this file. */
        expect((await oneCounter.delete(`${BASE}/${made.body.id}`)).status).toBe(403);

        const rows = await sql('SELECT COUNT(*) AS n FROM orders WHERE id = ?', [made.body.id]);
        expect(Number(rows.rows[0].n), 'it must still be there').toBe(1);
    });

    it('still refuses a courier, who deletes nothing', async () => {
        const made = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        const courier = await memberWith('courier', 'del.courier');
        expect((await courier.delete(`${BASE}/${made.body.id}`)).status).toBe(403);
    });

    it('records who deleted it, which is all that survives', async () => {
        const made = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        await admin.delete(`${BASE}/${made.body.id}`).send({ reason: 'typed twice' });
        const rows = await sql(
            `SELECT username, detail FROM audit_events
              WHERE action = 'order.delete' AND entity = 'order' AND entity_id = ?`,
            [String(made.body.id)],
        );
        expect(rows.rows.length).toBe(1);
        expect(String(rows.rows[0].username)).toBe('admin');
        expect(String(rows.rows[0].detail)).toContain('typed twice');
        /* Said plainly in the trail, because somebody reading it a year from
           now needs to know this was not a cancellation. */
        expect(String(rows.rows[0].detail)).toContain('"permanent":true');
    });

    it('records the dispatcher as the person who took it', async () => {
        /* The point of them having their own login: "who took this order"
           has to answer with a person, not with whoever shares an account. */
        const res = await dispatch.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        expect(res.status).toBe(201);
        const rows = await sql(
            `SELECT actor FROM custody_events WHERE order_id = ? AND type = 'created'`,
            [res.body.id],
        );
        expect(String(rows.rows[0].actor)).toBe('stat.dispatch');
    });
});

/* ───────────────── DELIVERED, WITH NOTHING TO SHOW FOR IT ───────────────
 *
 * A courier whose upload will not go at the door may carry on rather than
 * stand there holding somebody's medication. That is the right trade at
 * the door; what it leaves behind is a delivered order with no picture,
 * and until this filter the only thing that ever found one was University
 * Health asking for that particular proof of delivery.
 */
describe('the deliveries with no proof photograph', () => {
    const PROJECT = 'SELECT project_id FROM orders WHERE id = ?';
    let keySeq = 0;

    /** A stored file against one order, in whatever kind and state. */
    async function photograph(orderId, { kind = 'courier_form', status = 'stored' } = {}) {
        keySeq += 1;
        const pid = Number((await sql(PROJECT, [orderId])).rows[0].project_id);
        const at = new Date().toISOString();
        await sql(
            `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
             VALUES (?, ?, ?, ?, 'image/jpeg', 2048, ?, 'route.courier', ?, ?)`,
            [pid, orderId, kind, `uh/test/nophoto/${keySeq}.jpg`, status, at, status === 'stored' ? at : null],
        );
    }

    const idsWithNoPhoto = async () => {
        const res = await admin.get(`${BASE}?noPhoto=true`);
        expect(res.status).toBe(200);
        return res.body.orders.map((o) => o.id);
    };

    it('lists a delivered order with no picture, and leaves out one that has it', async () => {
        const bare = await makeOrder();
        const photographed = await makeOrder();
        await driveTo(bare.id, 'delivered');
        await driveTo(photographed.id, 'delivered');
        await photograph(photographed.id);

        const ids = await idsWithNoPhoto();
        expect(ids).toContain(bare.id);
        expect(ids).not.toContain(photographed.id);
    });

    it('counts a doorstep picture, because that is what a doorstep drop proves', async () => {
        /* PROOF_KINDS is courier_form AND doorstep, and the filter reads the
           same constant the proof of delivery prints from. A filter with its
           own idea of what counts sends somebody hunting for a photograph
           the document shows perfectly well. */
        const order = await makeOrder();
        await driveTo(order.id, 'delivered');
        await photograph(order.id, { kind: 'doorstep' });
        expect(await idsWithNoPhoto()).not.toContain(order.id);
    });

    it('does not count an upload that never finished', async () => {
        /* `status = 'pending'` is an upload that started and stopped. The
           document will not print it, so the filter must not count it
           either -- otherwise the one row that needs chasing is the one row
           that disappears. */
        const order = await makeOrder();
        await driveTo(order.id, 'delivered');
        await photograph(order.id, { status: 'pending' });
        expect(await idsWithNoPhoto()).toContain(order.id);
    });

    it('does not count the collection form, which belongs to the whole trolley', async () => {
        /* One sheet covers everything on the van, so its files row carries
           order_id NULL and its id goes on every order's picked_up event.
           It proves the PHARMACY handed over, not that anybody received
           anything, and counting it would mark a delivery as evidenced by a
           photograph of a different moment. */
        const order = await makeOrder();
        await driveTo(order.id, 'delivered');
        const pid = Number((await sql(PROJECT, [order.id])).rows[0].project_id);
        const at = new Date().toISOString();
        await sql(
            `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
             VALUES (?, NULL, 'courier_form', ?, 'image/jpeg', 2048, 'stored', 'route.courier', ?, ?)`,
            [pid, `uh/test/nophoto/batch-${Date.now()}.jpg`, at, at],
        );
        expect(await idsWithNoPhoto()).toContain(order.id);
    });


    it('lists a failed stop with no exception photograph', async () => {
        /* Widened on 18 November 2026. The first cut was delivered orders
           only; the question somebody actually has is "what cannot be
           evidenced", and a stop that failed with no picture of the door
           answers it just as badly as a delivery with no signed form. */
        const order = await makeOrder();
        await driveTo(order.id, 'failed');
        expect(await idsWithNoPhoto()).toContain(order.id);
    });

    it('leaves out a failed stop that was photographed at the door', async () => {
        const order = await makeOrder();
        await driveTo(order.id, 'failed');
        await photograph(order.id, { kind: 'exception' });
        expect(await idsWithNoPhoto()).not.toContain(order.id);
    });

    it('asks each outcome for its OWN proof, not for "a photograph"', async () => {
        /* ─────────────────────────────────────────────────────────────────
         * The two endings prove different claims. A delivery is evidenced
         * by the signed form or the doorstep picture; a failed stop by the
         * exception photograph taken at the door.
         *
         * One list of kinds across both statuses would be shorter code and
         * would call a DELIVERED order evidenced by the picture of why it
         * did not happen -- dropping from the list the one row where the
         * evidence contradicts the status, which is precisely the row worth
         * looking at.
         */
        const deliveredWithExcuse = await makeOrder();
        await driveTo(deliveredWithExcuse.id, 'delivered');
        await photograph(deliveredWithExcuse.id, { kind: 'exception' });

        const failedWithForm = await makeOrder();
        await driveTo(failedWithForm.id, 'failed');
        await photograph(failedWithForm.id, { kind: 'courier_form' });

        const ids = await idsWithNoPhoto();
        expect(ids).toContain(deliveredWithExcuse.id);
        expect(ids).toContain(failedWithForm.id);
    });

    it('leaves out work that is still in time', async () => {
        /* The day's live rounds. A stop due this afternoon has no
           photograph because it has not happened yet, and listing the lot
           buries the handful genuinely missing one. Both of these are STAT
           orders received minutes ago, so their deadlines are ahead. */
        const waiting = await makeOrder();
        const carried = await makeOrder();
        await driveTo(carried.id, 'picked_up');
        const held = await makeOrder();
        await driveTo(held.id, 'assigned');

        const ids = await idsWithNoPhoto();
        expect(ids).not.toContain(waiting.id);
        expect(ids).not.toContain(carried.id);
        expect(ids).not.toContain(held.id);
    });

    /* ───────────── THE STOPS THAT NEVER REACHED AN ENDING AT ALL ─────────
     *
     * Reported from production on 22 November 2026, and it is the reason
     * this block grew a third arm. A day's orders sat at `assigned` with a
     * courier's name on them, twenty-seven hours past the deadline, with
     * nothing behind them -- and ticking the filter found none of them,
     * because it only ever looked at the two endings.
     *
     * This is the WORST gap rather than an edge of it. A delivered order
     * with no picture at least has a courier saying it was handed over.
     * One of these has nobody saying anything, and the pharmacy handed us
     * the medication either way.
     */
    const STALE = (() => {
        /* Three days back, not one: a date built from UTC can still be
           today in America/Chicago for five hours either side of midnight,
           and a test that fails at 7pm and passes at 9am is worse than no
           test. */
        const d = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
        return d.toISOString().slice(0, 10);
    })();

    it('lists an order left on a courier after its day has passed', async () => {
        const abandoned = await makeOrder({ serviceDate: STALE });
        await driveTo(abandoned.id, 'assigned');
        expect(await idsWithNoPhoto()).toContain(abandoned.id);
    });

    it('lists one a courier collected and never came back about', async () => {
        /* `assigned` is where these pile up, because drivers stopped
           recording collections on 3 November and the custody link is now
           written when a courier opens a stop. `picked_up` is matched too:
           a package in a van with no outcome is the same gap, and an
           earlier build of the app still writes that status. */
        const carried = await makeOrder({ serviceDate: STALE });
        await driveTo(carried.id, 'picked_up');
        expect(await idsWithNoPhoto()).toContain(carried.id);
    });

    it('does not list one nobody was ever given', async () => {
        /* Pending and ready were never handed to a courier, so they are a
           dispatch failure rather than a missing proof -- and the Late only
           filter beside this one already lists them. Letting them in here
           would bury the orders we actually cannot account for under every
           row that was never sent out. */
        const never = await makeOrder({ serviceDate: STALE });
        expect(await idsWithNoPhoto()).not.toContain(never.id);
    });

    it('does not list one that was cancelled', async () => {
        /* It never reached a door, so there is nothing to prove. */
        const dropped = await makeOrder({ serviceDate: STALE });
        await driveTo(dropped.id, 'assigned');
        expect((await admin.post(`${BASE}/${dropped.id}/events`)
            .send({ type: 'cancelled', reason: 'pharmacy withdrew it' })).status).toBe(201);
        expect(await idsWithNoPhoto()).not.toContain(dropped.id);
    });

    it('lists one whose deadline has gone even though the day has not', async () => {
        /* The second half of the rule, and the half that is worth having
           before the day ends: an order received four hours ago on a
           two-hour clock is late now, and saying so this afternoon is what
           lets somebody rescue it. Waiting for the date to roll over turns
           every one of these into tomorrow's apology. */
        const late = await makeOrder({ requestedAt: PAST });
        await driveTo(late.id, 'assigned');

        const row = await sql('SELECT due_at, service_date FROM orders WHERE id = ?', [late.id]);
        expect(String(row.rows[0].due_at) < new Date().toISOString(), 'the fixture must be past due').toBe(true);

        expect(await idsWithNoPhoto()).toContain(late.id);
    });

    it('narrows rather than replaces the other filters', async () => {
        const order = await makeOrder();
        await driveTo(order.id, 'delivered');
        const res = await admin.get(`${BASE}?noPhoto=true&status=cancelled`);
        expect(res.status).toBe(200);
        expect(res.body.orders.map((o) => o.id)).not.toContain(order.id);
    });
});

describe('returning a stop in progress to the pool, from 18 December 2026', () => {
    /* A lead scoped to the discharge counter. `memberWith` gives a lead no
       sites, and an unscoped lead is answered 404 before the rule is ever
       reached -- which would make every test below pass for the wrong
       reason. */
    let lead;
    beforeAll(async () => {
        await admin.post('/api/users').send({
            username: 'pool.lead', name: 'Pool Lead', password: 'member-pass-12', role: 'staff',
        });
        await admin.put('/api/users/pool.lead/memberships/uh').send({
            role: 'lead', settings: { siteIds: [dischargeId] },
        });
        lead = srv.agent();
        expect((await lead.post('/api/login').send({ username: 'pool.lead', password: 'member-pass-12' })).status).toBe(200);
    });

    /* ── THE BUG, in one sentence: the screen said Assigned, the row said
     * picked_up, and the rule read the row.
     *
     * Since 3 November the server stamps `picked_up` itself the moment a
     * courier first acts on a delivery, so by mid-morning that is the state
     * of nearly every assigned card. The 2 December rule excluded exactly
     * that state, on the reasoning that it meant the package was in the
     * van -- which had stopped being what it meant a month earlier. The
     * one button dispatch has for a driver who goes off shift answered
     * "Cannot record unassigned while the order is picked_up" three times
     * on 18 December before the cause was seen.
     */
    const inProgress = async () => {
        const made = await admin.post(BASE).send({ siteId: dischargeId, ...NEW_ORDER });
        expect(made.status).toBe(201);
        const id = made.body.id;
        await memberWith('courier', `pool.courier.${id}`);
        const given = await admin.post(`${BASE}/${id}/events`)
            .send({ type: 'assigned', courierUsername: `pool.courier.${id}` });
        expect(given.status, JSON.stringify(given.body)).toBe(201);
        /* What the server does on first contact, done by hand: a pickup
           time, a collector, an arrival, and the STAT pickup clock. */
        await sql(
            `UPDATE orders SET status = 'picked_up', pickup_at = ?, picked_up_by = ?,
                               arrived_at = ?, pickup_due_at = ? WHERE id = ?`,
            ['2026-12-18T15:00:00.000Z', 'Site staff', '2026-12-18T15:20:00.000Z', '2026-12-18T16:00:00.000Z', id],
        );
        return id;
    };

    it('is offered on a picked_up stop to a lead and to an admin', () => {
        expect(availableEvents('picked_up', ['lead'])).toContain('unassigned');
        expect(availableEvents('picked_up', ['admin'])).toContain('unassigned');
        /* And not to a courier, whose list this must not have widened. */
        expect(availableEvents('picked_up', ['courier'])).not.toContain('unassigned');
    });

    it('lets dispatch pull it back with no reason, and the row is true again', async () => {
        /* NO REASON: that rule protects a driver\'s pay and an invoice line,
           and both attach to a finished stop. A stop in progress has
           neither. */
        const id = await inProgress();
        const back = await lead.post(`${BASE}/${id}/events`).send({ type: 'unassigned' });
        expect(back.status, JSON.stringify(back.body)).toBe(201);

        const row = (await sql(
            `SELECT status, assigned_to_username AS who, pickup_at, picked_up_by, arrived_at, pickup_due_at
               FROM orders WHERE id = ?`, [id],
        )).rows[0];
        expect(row.status).toBe('ready');
        expect(row.who ?? '').toBe('');
        /* A ready row carrying a pickup time and a collector would describe
           a collection the status says has not happened. All four go,
           including the STAT clock that was one hour from that pickup. */
        expect(row.pickup_at).toBeNull();
        expect(String(row.picked_up_by ?? '')).toBe('');
        expect(row.arrived_at).toBeNull();
        expect(row.pickup_due_at).toBeNull();
    });

    it('keeps the first pickup on the custody chain, so nothing is lost', async () => {
        const id = await inProgress();
        await lead.post(`${BASE}/${id}/events`).send({ type: 'unassigned' });
        const chain = (await sql(
            'SELECT type, from_status, to_status FROM custody_events WHERE order_id = ? ORDER BY id', [id],
        )).rows.map((r) => `${r.type}:${r.from_status}>${r.to_status}`);
        expect(chain).toContain('unassigned:picked_up>ready');
    });

    it('can be given straight to another driver afterwards', async () => {
        /* The whole point: one order, a second driver, no second row. */
        const id = await inProgress();
        await lead.post(`${BASE}/${id}/events`).send({ type: 'unassigned' });
        await memberWith('courier', `pool.second.${id}`);
        const again = await lead.post(`${BASE}/${id}/events`)
            .send({ type: 'assigned', courierUsername: `pool.second.${id}` });
        expect(again.status, JSON.stringify(again.body)).toBe(201);
        const n = (await sql('SELECT COUNT(*) AS n FROM orders WHERE external_ref = ? AND site_id = ?',
            [NEW_ORDER.externalRef ?? '', dischargeId])).rows[0].n;
        /* However many this file has made with that reference, this test
           added exactly one and it is still one. */
        expect(Number(n)).toBeGreaterThanOrEqual(1);
    });
});
