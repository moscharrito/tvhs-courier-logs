/* The dispatch board, moving work between lanes, and auto-sequencing.
 *
 * The board is the screen a dispatcher watches during the noon wave, so the
 * rules under test are about what it must never get wrong: an order in the
 * pool and on a lane at the same time, a courier shown as present when they
 * are not, and a route that claims to be geographic when it is not. Names
 * are synthetic.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { asScreen } from './helpers/board.mjs';
import {
    haversineMiles, nearestNeighbour, byDue, sequenceStops, SequencingError,
} from '../src/modules/uh/sequencing.ts';

const BOARD = '/api/projects/uh/uh/board';
const RUNS = '/api/projects/uh/uh/runs';
const ORDERS = '/api/projects/uh/uh/orders';

let srv;
let admin;
let dischargeId;
let greenId;
let today;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    const sites = (await admin.get('/api/projects/uh/uh/sites')).body;
    dischargeId = sites.find((s) => s.code === 'discharge').id;
    greenId = sites.find((s) => s.code === 'green').id;
    for (const [username, name] of [['ada.courier', 'Ada Courier'], ['bo.courier', 'Bo Courier']]) {
        await admin.post('/api/users').send({ username, name, password: 'courier-pass-1', role: 'driver' });
        await admin.put(`/api/users/${username}/memberships/uh`).send({ role: 'courier', settings: {} });
    }
    today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
});
afterAll(async () => { await srv.stop(); });

const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

let seq = 0;
async function makeOrder(over = {}) {
    seq += 1;
    const res = await admin.post(ORDERS).send({
        siteId: dischargeId, serviceType: 'stat',
        recipientName: `Recipient ${seq}`, addressLine: `${seq} Test Street`, zip: '78215',
        description: 'Cold pack', quantity: 1, externalRef: `RX-${9000 + seq}`, ...over,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

async function makeRun(over = {}) {
    const res = await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Noon wave', ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

/* Rehydrated: the endpoint sends cards in a map and points at them by id,
   and these tests ask about the board rather than about its serialisation.
   See test/helpers/board.mjs; the wire shape is test/board-delta.test.mjs. */
const board = async (query = '') => asScreen(await admin.get(`${BOARD}${query}`));

/* ------------------------------------------------------------ pure routing */

describe('haversineMiles', () => {
    it('measures a known San Antonio distance', () => {
        // Medical Center to downtown is roughly seven miles as the crow flies.
        const medicalCenter = { lat: 29.5085, lng: -98.5768 };
        const downtown = { lat: 29.4241, lng: -98.4936 };
        const miles = haversineMiles(medicalCenter, downtown);
        expect(miles).toBeGreaterThan(6);
        expect(miles).toBeLessThan(9);
    });

    it('is zero for a point against itself, and symmetric', () => {
        const a = { lat: 29.5, lng: -98.5 };
        const b = { lat: 29.6, lng: -98.4 };
        expect(haversineMiles(a, a)).toBe(0);
        expect(haversineMiles(a, b)).toBeCloseTo(haversineMiles(b, a), 10);
    });
});

describe('nearestNeighbour', () => {
    const at = (orderId, lat, lng) => ({ orderId, lat, lng, dueAt: null, zip: '78215' });

    it('walks to the closest unvisited stop each time', () => {
        const origin = { lat: 0, lng: 0 };
        // Laid out along a line: 3 is nearest, then 1, then 2.
        const stops = [at(1, 0, 0.2), at(2, 0, 0.3), at(3, 0, 0.1)];
        expect(nearestNeighbour(origin, stops).orderIds).toEqual([3, 1, 2]);
    });

    it('gives the same answer every time, so a dispatcher can trust it', () => {
        const origin = { lat: 0, lng: 0 };
        // Two stops exactly equidistant: the lower id wins, not row order.
        const a = nearestNeighbour(origin, [at(5, 0, 0.1), at(4, 0, -0.1)]).orderIds;
        const b = nearestNeighbour(origin, [at(4, 0, -0.1), at(5, 0, 0.1)]).orderIds;
        expect(a).toEqual(b);
    });

    it('adds up the legs it drove', () => {
        const origin = { lat: 0, lng: 0 };
        const result = nearestNeighbour(origin, [at(1, 0, 0.1), at(2, 0, 0.2)]);
        const leg = haversineMiles(origin, { lat: 0, lng: 0.1 });
        expect(result.miles).toBeCloseTo(Math.round(leg * 2 * 10) / 10, 1);
    });

    it('handles an empty run', () => {
        expect(nearestNeighbour({ lat: 0, lng: 0 }, [])).toEqual({ orderIds: [], miles: 0 });
    });
});

describe('byDue', () => {
    const at = (orderId, dueAt, zip = '78215') => ({ orderId, lat: null, lng: null, dueAt, zip });

    it('puts the tightest deadline first and no-deadline stops last', () => {
        const stops = [
            at(1, '2026-09-14T19:00:00Z'),
            at(2, null),
            at(3, '2026-09-14T18:00:00Z'),
        ];
        expect(byDue(stops)).toEqual([3, 1, 2]);
    });

    it('is stable when deadlines tie', () => {
        const same = '2026-09-14T19:00:00Z';
        expect(byDue([at(9, same, '78230'), at(4, same, '78215'), at(7, same, '78215')])).toEqual([4, 7, 9]);
    });
});

describe('sequenceStops', () => {
    const origin = { lat: 29.5, lng: -98.5 };
    const withPoint = (orderId, lat, lng) => ({ orderId, lat, lng, dueAt: null, zip: '78215' });
    const withoutPoint = (orderId) => ({ orderId, lat: null, lng: null, dueAt: '2026-09-14T19:00:00Z', zip: '78215' });

    it('refuses a distance route when a stop has no coordinates, rather than half doing it', () => {
        // A silently partial route is worse than none: the dispatcher would
        // believe the whole run was sequenced geographically.
        try {
            sequenceStops([withPoint(1, 29.51, -98.51), withoutPoint(2)], origin, 'nearest');
            throw new Error('should have refused');
        } catch (e) {
            expect(e).toBeInstanceOf(SequencingError);
            expect(e.code).toBe('sequencing.missingCoordinates');
            expect(e.detail.orderIds).toEqual([2]);
            /* IT USED TO SAY THIS WAS PERMANENT: delivery addresses are
               never sent to a lookup service, so a round will never be in
               driving order. True when it was written and false since the
               BAA of 20 November -- the clusterer looks them up itself now,
               so a round in deadline order is a fault to chase. A banner
               that tells dispatch not to expect a fix is how a fault
               becomes the weather, and the weather does not get reported.

               Ticket numbers still belong beside the code rather than in a
               banner somebody reads mid-shift, which is the assertion
               below. */
            expect(e.message).toMatch(/could not be placed on the map/);
            expect(e.message).toMatch(/deadline order rather than driving order/);
            expect(e.message).not.toMatch(/ticket|POST |GET /i);
        }
    });

    it('refuses when the pickup site itself has no coordinates', () => {
        try {
            sequenceStops([withPoint(1, 29.51, -98.51)], null, 'nearest');
            throw new Error('should have refused');
        } catch (e) {
            expect(e.code).toBe('sequencing.noOrigin');
        }
    });

    it('orders by deadline with no coordinates at all, and says what that costs', () => {
        const result = sequenceStops([withoutPoint(2), withoutPoint(1)], null, 'due');
        expect(result.orderIds).toEqual([1, 2]);
        expect(result.estimatedMiles).toBeNull();
        expect(result.notes.join(' ')).toMatch(/does not take account of geography/);
    });

    it('warns that a distance route ignores deadlines', () => {
        const result = sequenceStops([withPoint(1, 29.51, -98.51), withPoint(2, 29.52, -98.52)], origin, 'nearest');
        expect(result.orderIds).toEqual([1, 2]);
        expect(result.estimatedMiles).toBeGreaterThan(0);
        expect(result.notes.join(' ')).toMatch(/takes no account of deadlines/);
    });
});

/* ------------------------------------------------------------------- board */

describe('the board', () => {
    it('puts unassigned work in the pool, grouped by pharmacy', async () => {
        const a = await makeOrder();
        const b = await makeOrder({ siteId: greenId });
        const res = await board();
        expect(res.status).toBe(200);
        expect(res.body.serviceDate).toBe(today);

        const sites = res.body.pool.map((g) => g.site.code);
        expect(sites).toContain('discharge');
        expect(sites).toContain('green');
        /* Sorted by the pharmacy NAME a dispatcher reads, not by its code, and
           the two disagree here: "University Health Robert B. Green" sorts
           before "University Hospital Discharge". A stable order matters
           because the board repolls every fifteen seconds and must not
           reshuffle under the cursor. */
        const names = res.body.pool.map((g) => g.site.name);
        expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
        expect(sites.indexOf('green')).toBeLessThan(sites.indexOf('discharge'));
        const discharge = res.body.pool.find((g) => g.site.code === 'discharge');
        expect(discharge.orders.map((o) => o.id)).toContain(a.id);
        expect(res.body.pool.find((g) => g.site.code === 'green').orders.map((o) => o.id)).toContain(b.id);
    });

    it('never shows an order in the pool and on a lane at once', async () => {
        const order = await makeOrder();
        const run = await makeRun();
        await admin.post(`${RUNS}/${run.id}/stops`).send({ orderIds: [order.id] });

        const res = await board();
        const poolIds = res.body.pool.flatMap((g) => g.orders.map((o) => o.id));
        const laneIds = res.body.lanes.flatMap((l) => l.stops.map((s) => s.order.id));
        expect(laneIds).toContain(order.id);
        expect(poolIds).not.toContain(order.id);
        expect(poolIds.filter((id) => laneIds.includes(id))).toEqual([]);
    });

    it('gives each run a lane with its stops in sequence and its counts', async () => {
        const [a, b] = [await makeOrder(), await makeOrder()];
        const run = await makeRun({ label: 'Lane test', orderIds: [a.id, b.id] });
        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);

        expect(lane.run.label).toBe('Lane test');
        expect(lane.stops.map((s) => s.sequence)).toEqual([1, 2]);
        expect(lane.stops.map((s) => s.order.id)).toEqual([a.id, b.id]);
        expect(lane.counts).toMatchObject({ total: 2, remaining: 2, done: 0 });
        // The current stop is the next one that still needs doing.
        expect(lane.currentStop.order.id).toBe(a.id);
    });

    it('moves the current stop along as work is completed', async () => {
        const [a, b] = [await makeOrder(), await makeOrder()];
        const run = await makeRun({ orderIds: [a.id, b.id] });
        await admin.post(`${ORDERS}/${a.id}/events`).send({ type: 'picked_up', signedName: 'Tech' });
        await admin.post(`${ORDERS}/${a.id}/events`).send({ type: 'delivered', signedName: 'Someone' });

        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);
        expect(lane.counts).toMatchObject({ total: 2, done: 1, remaining: 1 });
        expect(lane.currentStop.order.id).toBe(b.id);
    });

    it('has no current stop once the run is finished', async () => {
        const order = await makeOrder();
        const run = await makeRun({ orderIds: [order.id] });
        await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Tech' });
        await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'delivered', signedName: 'Someone' });
        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);
        expect(lane.currentStop).toBeNull();
        expect(lane.counts.remaining).toBe(0);
    });

    it('reports courier presence from when they last used the app', async () => {
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        const res = await board();
        const adaRow = res.body.couriers.find((c) => c.username === 'ada.courier');
        expect(adaRow.present).toBe(true);
        expect(adaRow.minutesSinceSeen).toBeLessThanOrEqual(1);

        // Someone who has genuinely never signed in has no last-seen at all,
        // and is not reported as present on the strength of nothing.
        const bo = res.body.couriers.find((c) => c.username === 'bo.courier');
        expect(bo.lastSeenAt).toBeNull();
        expect(bo.present).toBe(false);
    });

    it('says when a courier who signed out was last seen, not that they never were', async () => {
        /* Signing out revokes the session. The presence query used to skip
           revoked sessions, so a courier who finished their round and signed
           out came back with last_seen null, and the board printed "never
           signed in" next to the run they had just completed. Never and
           not-any-more are different answers to a dispatcher deciding whether
           to ring somebody. Found by walking docs/day-rehearsal.md. */
        const bo = srv.agent();
        await bo.post('/api/login').send({ username: 'bo.courier', password: 'courier-pass-1' });
        await bo.post('/api/logout');

        const row = (await board()).body.couriers.find((c) => c.username === 'bo.courier');
        expect(row.lastSeenAt).not.toBeNull();
        expect(row.minutesSinceSeen).toBeLessThanOrEqual(1);
    });

    it('stops calling a courier present once they have been quiet', async () => {
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        await sql("UPDATE sessions SET last_seen_at = ? WHERE user_id = (SELECT id FROM users WHERE username = 'ada.courier')",
            [new Date(Date.now() - 45 * 60 * 1000).toISOString()]);
        const adaRow = (await board()).body.couriers.find((c) => c.username === 'ada.courier');
        expect(adaRow.present).toBe(false);
        expect(adaRow.minutesSinceSeen).toBeGreaterThan(10);
    });

    it('lists couriers with no run, so a dispatcher can start one', async () => {
        const idle = (await board()).body.idleCouriers.map((c) => c.username);
        expect(idle).toContain('bo.courier');
        expect(idle).not.toContain('ada.courier');
    });

    it('counts the day, and the counts match what is on the board', async () => {
        const res = await board();
        const { summary, pool, lanes } = res.body;
        expect(summary.unassigned).toBe(pool.reduce((n, g) => n + g.orders.length, 0));
        const laneOrders = lanes.flatMap((l) => l.stops.map((s) => s.order));
        expect(summary.delivered).toBe(laneOrders.filter((o) => o.status === 'delivered').length);
        expect(summary.total).toBeGreaterThanOrEqual(summary.unassigned + laneOrders.length);
    });

    it('filters both sides of the board together, so the counts stay honest', async () => {
        const res = await board(`?siteId=${greenId}`);
        const poolSites = new Set(res.body.pool.map((g) => g.site.id));
        expect([...poolSites].every((id) => id === greenId)).toBe(true);
        expect(res.body.lanes.flatMap((l) => l.stops).every((s) => s.order.siteId === greenId)).toBe(true);
        expect(res.body.summary.unassigned).toBe(res.body.pool.reduce((n, g) => n + g.orders.length, 0));
    });

    it('finds what is out of area', async () => {
        const boerne = await makeOrder({ zip: '78006' });
        const res = await board('?zone=out_of_area');
        const ids = res.body.pool.flatMap((g) => g.orders.map((o) => o.id));
        expect(ids).toContain(boerne.id);
        expect(res.body.pool.flatMap((g) => g.orders).every((o) => o.zone === null)).toBe(true);
    });

    it('leaves out a counter that bills flat, which has no out-of-area rate', async () => {
        /* BC3 goes by FedEx, so its unzoned rows bill the flat band and
           there is nothing to chase on them. "Show me what needs
           authorising" must not return a hundred of them.

           This filter is shared by four queries on this endpoint -- two
           aggregates and two row reads -- and it names the sites table, so
           all four have to join it. They did not, and the first run of this
           change returned a 500 here. */
        const site = await srv.core.client.execute(
            "SELECT s.id FROM sites s JOIN projects p ON p.id = s.project_id WHERE p.code = 'uh' AND s.code = 'bc3'",
        );
        if (site.rows.length === 0) return; // no BC3 on this seed, nothing to assert

        const flat = await makeOrder({ siteId: Number(site.rows[0].id), zip: '78006' });
        const real = await makeOrder({ zip: '78006' });

        const res = await board('?zone=out_of_area');
        expect(res.status).toBe(200);
        const ids = res.body.pool.flatMap((g) => g.orders.map((o) => Number(o.id)));

        expect(ids).toContain(Number(real.id));
        expect(ids).not.toContain(Number(flat.id));
    });

    it('shows another day when asked', async () => {
        const res = await board('?serviceDate=2001-01-01');
        expect(res.body.serviceDate).toBe('2001-01-01');
        expect(res.body.summary.total).toBe(0);
        expect(res.body.pool).toEqual([]);
    });

    it('is staff only: a courier has no business seeing every address for the day', async () => {
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        expect((await ada.get(BOARD)).status).toBe(403);
        expect((await srv.agent().get(BOARD)).status).toBe(401);
        const north = await srv.login('north');
        expect((await north.get(BOARD)).status).toBe(403);
    });

    it('keeps patient data out of the audit trail', async () => {
        await board();
        const audit = await admin.get('/api/audit?action=board&limit=5');
        expect(audit.body.events[0].detail).toMatchObject({ orders: expect.any(Number), lanes: expect.any(Number) });
        expect(JSON.stringify(audit.body)).not.toMatch(/Recipient \d/);
    });
});

/* -------------------------------------------------------------- move lanes */

describe('moving an order between lanes', () => {
    it('unassigns from the old run and assigns to the new one, in one request', async () => {
        const order = await makeOrder();
        const from = await makeRun({ courierUsername: 'ada.courier', orderIds: [order.id] });
        const to = await makeRun({ courierUsername: 'bo.courier' });

        const res = await admin.post(`${RUNS}/${to.id}/stops`).send({ orderIds: [order.id], allowMove: true });
        expect(res.status).toBe(200);
        expect(res.body.added).toEqual([order.id]);

        expect((await admin.get(`${RUNS}/${from.id}`)).body.stops).toEqual([]);
        expect((await admin.get(`${RUNS}/${to.id}`)).body.stops.map((s) => s.orderId)).toEqual([order.id]);

        const detail = await admin.get(`${ORDERS}/${order.id}`);
        expect(detail.body.assignedTo).toBe('bo.courier');
        expect(detail.body.status).toBe('assigned');
        // Both halves of the move are in the record.
        expect(detail.body.custody.map((e) => e.type)).toEqual(['created', 'assigned', 'unassigned', 'assigned']);
        expect(detail.body.custody[2].reason).toMatch(/Moved to run/);
    });

    it('still refuses without allowMove, so a move is deliberate', async () => {
        const order = await makeOrder();
        const from = await makeRun({ orderIds: [order.id] });
        const to = await makeRun({ courierUsername: 'bo.courier' });
        const res = await admin.post(`${RUNS}/${to.id}/stops`).send({ orderIds: [order.id] });
        expect(res.status).toBe(409);
        expect(res.body.rejected[0].code).toBe('stop.onAnotherRun');
        expect((await admin.get(`${RUNS}/${from.id}`)).body.stops.map((s) => s.orderId)).toEqual([order.id]);
    });

    it('moves a picked-up stop to another run, and the pickup goes with the old run, from 18 December 2026', async () => {
        /* Until 18 December this test said the opposite: a picked_up stop
           could not be moved. Since 3 November the server stamps picked_up
           itself on a driver's first contact, so by mid-morning nearly every
           card is picked_up underneath "Assigned" and the refusal met
           dispatch on almost any move. A move is return-to-pool followed by
           assign, and return-to-pool now accepts picked_up (lifecycle.ts),
           so this follows; refusing it here would only send dispatch through
           two clicks to meet the same end. Whether the package is physically
           in a van is the dispatcher's to know. */
        const order = await makeOrder();
        const from = await makeRun({ orderIds: [order.id] });
        await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Tech' });
        const to = await makeRun({ courierUsername: 'bo.courier' });

        const res = await admin.post(`${RUNS}/${to.id}/stops`).send({ orderIds: [order.id], allowMove: true });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.rejected).toEqual([]);
        expect(res.body.stops.map((s) => s.orderId)).toEqual([order.id]);
        // Off the old run, on the new one, assigned afresh with the old pickup cleared.
        expect((await admin.get(`${RUNS}/${from.id}`)).body.stops).toEqual([]);
        const after = (await admin.get(`${ORDERS}/${order.id}`)).body;
        expect(after).toMatchObject({ status: 'assigned', assignedTo: 'bo.courier', pickupAt: null });
    });

    it('closes the gap on the run it left', async () => {
        const [a, b, c] = [await makeOrder(), await makeOrder(), await makeOrder()];
        const from = await makeRun({ orderIds: [a.id, b.id, c.id] });
        const to = await makeRun({ courierUsername: 'bo.courier' });
        await admin.post(`${RUNS}/${to.id}/stops`).send({ orderIds: [b.id], allowMove: true });
        const stops = (await admin.get(`${RUNS}/${from.id}`)).body.stops;
        expect(stops.map((s) => s.orderId)).toEqual([a.id, c.id]);
        expect(stops.map((s) => s.sequence)).toEqual([1, 2]);
    });
});

/* ---------------------------------------------------------- auto-sequence */

describe('auto-sequencing a run', () => {
    it('refuses a distance route today, in words a dispatcher can act on', async () => {
        // Nothing has coordinates: the site lookup has not run.
        const [a, b] = [await makeOrder(), await makeOrder()];
        const run = await makeRun({ orderIds: [a.id, b.id] });
        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'nearest' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('sequencing.noOrigin');
        expect(res.body.error).toMatch(/addresses have not been looked up/);
        expect(res.body.error).toMatch(/Order by deadline instead/);
        /* This one lands in a banner on the board. Telling somebody mid-shift
           to POST to a URL, or naming a ticket they cannot read, is not an
           instruction they can follow; the code is what a developer greps. */
        expect(res.body.error).not.toMatch(/ticket|POST |GET /i);
        // And points at the strategy that does work now.
        expect(res.body.alternative).toBe('due');
    });

    it('orders by deadline instead, which needs nothing', async () => {
        const later = await makeOrder({ serviceType: 'adhoc' });   // four hours
        const sooner = await makeOrder({ serviceType: 'stat' });   // two hours
        const run = await makeRun({ orderIds: [later.id, sooner.id] });

        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'due' });
        expect(res.status).toBe(200);
        expect(res.body.applied).toBe(true);
        expect(res.body.proposal.orderIds).toEqual([sooner.id, later.id]);
        expect(res.body.stops.map((s) => s.orderId)).toEqual([sooner.id, later.id]);
    });

    it('sequences by distance once the coordinates exist', async () => {
        const [near, far] = [await makeOrder(), await makeOrder()];
        const run = await makeRun({ orderIds: [far.id, near.id] });
        // Stand in for the sites being geocoded (1.4, done) and the stops
        // being geocoded (1.9, which needs a vendor that may be sent one).
        await sql('UPDATE sites SET lat = 29.5085, lng = -98.5768 WHERE id = ?', [dischargeId]);
        await sql('UPDATE orders SET lat = 29.5100, lng = -98.5800 WHERE id = ?', [near.id]);
        await sql('UPDATE orders SET lat = 29.4241, lng = -98.4936 WHERE id = ?', [far.id]);

        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'nearest' });
        expect(res.status).toBe(200);
        expect(res.body.proposal.orderIds).toEqual([near.id, far.id]);
        expect(res.body.proposal.estimatedMiles).toBeGreaterThan(0);
        expect(res.body.stops.map((s) => s.orderId)).toEqual([near.id, far.id]);

        await sql('UPDATE sites SET lat = NULL, lng = NULL WHERE id = ?', [dischargeId]);
    });

    it('can propose without applying, so a dispatcher can look first', async () => {
        const [a, b] = [await makeOrder({ serviceType: 'adhoc' }), await makeOrder({ serviceType: 'stat' })];
        const run = await makeRun({ orderIds: [a.id, b.id] });
        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'due', preview: true });
        expect(res.body.applied).toBe(false);
        expect(res.body.proposal.orderIds).toEqual([b.id, a.id]);
        // Untouched.
        expect(res.body.stops.map((s) => s.orderId)).toEqual([a.id, b.id]);
    });

    it('says so when a run collects from more than one pharmacy', async () => {
        const a = await makeOrder();
        const b = await makeOrder({ siteId: greenId });
        const run = await makeRun({ orderIds: [a.id, b.id] });
        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'nearest' });
        // No single origin to measure from, so it refuses rather than picking one.
        expect(res.status).toBe(409);
    });

    it('refuses an empty run rather than pretending it sequenced it', async () => {
        const run = await makeRun();
        const res = await admin.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'due' });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/no stops/);
    });

    it('needs a staff role', async () => {
        const order = await makeOrder();
        const run = await makeRun({ orderIds: [order.id] });
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        expect((await ada.post(`${RUNS}/${run.id}/sequence/auto`).send({ strategy: 'due' })).status).toBe(403);
    });
});

/* ------------------------------------------------------------- live status */

describe('what the board says is happening now', () => {
    /** Drive an order through to a courier event carrying a position. */
    async function stopWithEvents(over = {}) {
        const order = await makeOrder(over);
        const run = await makeRun({ orderIds: [order.id], label: 'Feed run' });
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        /* The collection endpoint went on 3 November with the screen that
           called it; the generic event path records the same custody row,
           which is all this helper ever wanted. */
        await ada.post(`${ORDERS}/${order.id}/events`).send({
            type: 'picked_up', signedName: 'Pharmacy Tech',
            /* The position came with the collection before 3 November. The
               board reads it to say where a courier last was, so it still
               has to arrive on something. */
            lat: 29.5085, lng: -98.5768,
        });
        return { order, run, ada };
    }

    it('carries the courier events a dispatcher could not otherwise see', async () => {
        const { order, ada } = await stopWithEvents();
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({ lat: 29.42, lng: -98.49 });

        const res = await board();
        expect(res.status).toBe(200);
        const mine = res.body.activity.filter((a) => a.orderId === order.id);
        // Newest first: a dispatcher reads the top of the list.
        expect(mine.map((a) => a.type)).toEqual(['arrived', 'picked_up']);
        // And by when it happened, not by when the row was written: a queued
        // phone delivers old events late, and they must not jump the feed.
        const times = res.body.activity.map((a) => Date.parse(a.at));
        expect([...times].sort((x, y) => y - x)).toEqual(times);
        expect(mine[0]).toMatchObject({ courierName: 'Ada Courier', recipientName: expect.stringMatching(/Recipient/) });
    });

    it('leaves out what the dispatcher just did themselves', async () => {
        /* Echoing back `created` and `assigned` would bury the courier events,
           which are the only ones a dispatcher cannot already see. */
        const order = await makeOrder();
        await makeRun({ orderIds: [order.id], label: 'Quiet run' });
        const types = (await board()).body.activity.map((a) => a.type);
        expect(types).not.toContain('created');
        expect(types).not.toContain('assigned');
    });

    it("carries the courier's own words about a failure", async () => {
        const { order, ada } = await stopWithEvents();
        const detail = await admin.get(`${ORDERS}/${order.id}`);
        await ada.post(`${ORDERS}/${order.id}/attempt`).send({
            packages: detail.body.packages.map((p) => ({ packageId: p.id, reasonCode: 'other', note: 'Gate code failed and the office was shut' })),
        });
        const entry = (await board()).body.activity.find((a) => a.orderId === order.id && a.type === 'attempted');
        // The code is what the invoice rests on; the words are what a
        // dispatcher can act on. The feed carries both.
        expect(entry.reason).toBe('other');
        expect(entry.note).toMatch(/Gate code failed/);
    });

    it('shows where a courier was when they last sent a position, with its age', async () => {
        /* Not tracking: the position comes from the events they sent, and the
           age travels with it so nobody reads an old fix as a live one. */
        const { run } = await stopWithEvents();
        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);
        expect(lane.courier.position).toMatchObject({
            lat: 29.5085, lng: -98.5768, fresh: true, event: 'picked_up',
        });
        expect(lane.courier.position.minutesAgo).toBeLessThan(2);
    });

    it('marks a position as old rather than dropping it', async () => {
        const { run } = await stopWithEvents();
        // Backdate the only positioned event for this courier.
        const old = new Date(Date.now() - 45 * 60000).toISOString();
        await sql(
            `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, lat, lng)
             SELECT project_id, order_id, 'note', ?, actor, from_status, to_status, 29.1, -98.1
             FROM custody_events WHERE actor = 'ada.courier' AND lat IS NOT NULL ORDER BY id DESC LIMIT 1`,
            [old],
        );
        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);
        expect(lane.courier.position).toMatchObject({ lat: 29.1, fresh: false });
        expect(lane.courier.position.minutesAgo).toBeGreaterThan(40);
    });

    it('has no position for a courier who has sent no events', async () => {
        const run = await makeRun({ courierUsername: 'bo.courier', label: 'Idle run' });
        const lane = (await board()).body.lanes.find((l) => l.run.id === run.id);
        expect(lane.courier.position).toBeNull();
    });

    it('puts a late-arriving event where it happened, not at the top', async () => {
        /* An offline courier's events reach the server long after the fact but
           carry the time they really happened. A feed that sorted by arrival
           would headline something from an hour ago. */
        const { order } = await stopWithEvents();
        await sql(
            `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, reason)
             VALUES ((SELECT id FROM projects WHERE code = 'uh'), ?, 'note', ?, 'ada.courier', 'picked_up', 'picked_up', 'Recorded from the queue')`,
            [order.id, new Date(Date.now() - 90 * 60000).toISOString()],
        );
        const feed = (await board()).body.activity;
        expect(feed[0].reason).not.toBe('Recorded from the queue');
        expect(feed.some((a) => a.reason === 'Recorded from the queue')).toBe(true);
    });

    it('keeps the feed to a readable length', async () => {
        expect((await board()).body.activity.length).toBeLessThanOrEqual(30);
    });

    it('is staff only, like the rest of the board', async () => {
        const ada = srv.agent();
        await ada.post('/api/login').send({ username: 'ada.courier', password: 'courier-pass-1' });
        expect((await ada.get(BOARD)).status).toBe(403);
    });
});

/* ------------------------------------------------- how much the board sends
 *
 * The board loaded every order for the service date, unbounded, and polls
 * every fifteen seconds. University Health run 500 to 1500 deliveries a day,
 * so a dispatcher leaving it open was about to pull a quarter of a megabyte
 * four times a minute, per dispatcher.
 *
 * The cards are capped. The counts are not, because the header is the thing a
 * dispatcher trusts, and a total that quietly meant "of the first 750" would
 * be worse than no total at all. */
describe('a day too big for one screen', () => {
    const DAY = '2027-05-06';
    let projectId;
    const TOTAL = 60;
    const SETTLED = 25;

    beforeAll(async () => {
        projectId = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
        const now = new Date().toISOString();
        for (let i = 0; i < TOTAL; i += 1) {
            /* The last of them are finished work, which is what the cap is
               supposed to drop first. */
            const done = i >= TOTAL - SETTLED;
            await sql(
                `INSERT INTO orders (project_id, site_id, external_ref, service_type, service_date,
                                     recipient_name, address_line, city, state, zip, status,
                                     received_at, due_at, delivered_at, signature_required, zone,
                                     created_at, updated_at)
                 VALUES (?, ?, ?, 'adhoc', ?, ?, '1 Board Way', 'San Antonio', 'TX', '78215', ?,
                         ?, ?, ?, 1, 1, ?, ?)`,
                [
                    projectId, dischargeId, `BOARD-${i}`, DAY, `Recipient ${i}`,
                    done ? 'delivered' : 'ready', now,
                    `2027-05-06T${String(8 + (i % 12)).padStart(2, '0')}:00:00.000Z`,
                    done ? now : null, now, now,
                ],
            );
        }
    });

    it('counts every order of the day, however few cards it carries', async () => {
        const res = await board(`?serviceDate=${DAY}&limit=10`);
        expect(res.status).toBe(200);
        /* The number that must not shrink with the cap. */
        expect(res.body.summary.total).toBe(TOTAL);
        expect(res.body.summary.delivered).toBe(SETTLED);
        expect(res.body.carrying).toMatchObject({ shown: 10, of: TOTAL, limit: 10, truncated: true });
    });

    it('drops finished work before it drops anything a dispatcher can act on', async () => {
        /* A delivered order on a dispatch board is history. An unassigned one
           at four in the afternoon is the job. */
        const res = await board(`?serviceDate=${DAY}&limit=20`);
        const shown = res.body.pool.flatMap((p) => p.orders);
        expect(shown.length).toBe(20);
        expect(shown.every((o) => o.status === 'ready')).toBe(true);
    });

    it('says plainly when it is carrying everything', async () => {
        const res = await board(`?serviceDate=${DAY}&limit=500`);
        expect(res.body.carrying).toMatchObject({ shown: TOTAL, of: TOTAL, truncated: false });
    });

    it('keeps the counts right under a filter, not just overall', async () => {
        /* The filters apply to both sides, so a filtered board that counted
           the unfiltered day would be worse than the cap ever was. */
        const res = await board(`?serviceDate=${DAY}&siteId=${greenId}`);
        expect(res.body.summary.total).toBe(0);
        expect(res.body.carrying).toMatchObject({ shown: 0, of: 0, truncated: false });
    });

    it('will not be talked into carrying an unbounded page', async () => {
        const res = await board(`?serviceDate=${DAY}&limit=999999`);
        expect(res.status).toBe(200);
        expect(res.body.carrying.limit).toBeLessThanOrEqual(2000);
    });

    it('defaults to a bound rather than to everything', async () => {
        const res = await board(`?serviceDate=${DAY}`);
        expect(res.body.carrying.limit).toBe(750);
        /* Sixty fits, so this day is whole; the point is that the field is
           there and finite. */
        expect(res.body.carrying.truncated).toBe(false);
    });
});

/* ------------------------------------------------ a day worked one counter
 *
 * At University Health's real volume a whole-contract board is 1,417 cards on
 * a Tuesday across eight pharmacies, where the largest single counter is 241.
 * Raising the card limit trades a truncated board for an unusable one, so the
 * board has to be able to say what is on each counter. */
describe('what is on each counter', () => {
    const DAY = '2027-07-08';
    let projectId;

    beforeAll(async () => {
        projectId = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
        const now = new Date().toISOString();
        const make = async (siteId, n, status) => {
            for (let i = 0; i < n; i += 1) {
                await sql(
                    `INSERT INTO orders (project_id, site_id, external_ref, service_type, service_date,
                                         recipient_name, address_line, city, state, zip, status,
                                         received_at, due_at, signature_required, zone, created_at, updated_at)
                     VALUES (?, ?, ?, 'adhoc', ?, ?, '1 Counter Way', 'San Antonio', 'TX', '78215', ?,
                             ?, ?, 1, 1, ?, ?)`,
                    [projectId, siteId, `COUNTER-${siteId}-${i}-${status}`, DAY, `Recipient ${i}`, status,
                        now, '2027-07-08T18:00:00.000Z', now, now],
                );
            }
        };
        await make(dischargeId, 9, 'ready');
        await make(dischargeId, 3, 'delivered');
        await make(greenId, 4, 'ready');
    });

    it('counts every pharmacy over the whole day, busiest first', async () => {
        const res = await board(`?serviceDate=${DAY}`);
        expect(res.status).toBe(200);
        const names = res.body.bySite.map((s) => s.site.id);
        expect(names[0]).toBe(dischargeId);
        const discharge = res.body.bySite.find((s) => s.site.id === dischargeId);
        /* Total is the day; open is what a dispatcher can still act on. The
           difference is the point: a counter with 200 delivered and 2 open
           does not need somebody sent to it. */
        expect(discharge).toMatchObject({ total: 12, open: 9 });
        expect(res.body.bySite.find((s) => s.site.id === greenId)).toMatchObject({ total: 4, open: 4 });
    });

    it('counts the day, not the cards it managed to carry', async () => {
        const res = await board(`?serviceDate=${DAY}&limit=2`);
        expect(res.body.carrying.truncated).toBe(true);
        expect(res.body.carrying.shown).toBe(2);
        /* The whole reason this exists: the picker has to be right when the
           board is not. */
        expect(res.body.bySite.find((s) => s.site.id === dischargeId).total).toBe(12);
    });

    it('narrows to one counter when asked, counts and all', async () => {
        const res = await board(`?serviceDate=${DAY}&siteId=${greenId}`);
        expect(res.body.summary.total).toBe(4);
        expect(res.body.bySite).toHaveLength(1);
        expect(res.body.bySite[0].site.id).toBe(greenId);
    });
});
