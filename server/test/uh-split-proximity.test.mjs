/* Does the Cluster button actually put nearby stops on one driver?
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE OTHER TESTS PROVE THE PLUMBING, NOT THE POINT.
 *
 * uh-runs-split-road.test.mjs shows the request reaches Google, the answer
 * comes back and the whole list arrives. Its stand-in splits the stops
 * round-robin, so it would pass just as happily if the split were random.
 * That is worth saying out loud: a green suite there is not evidence that
 * a driver's day got shorter.
 *
 * So this file asks the question directly. Two tight knots of addresses on
 * opposite sides of the city, every one of them in the SAME ZIP, and the
 * stand-in is a real geographic clusterer rather than a round-robin. Then:
 *
 *   the road engine puts one knot on each driver;
 *   the ZIP engine cannot, because to it every stop is the same point.
 *
 * WHAT THIS DOES AND DOES NOT ESTABLISH. It establishes that a
 * proximity-shaped answer survives the whole path -- request built from
 * real doorsteps, one depot, a cap per driver, answer mapped back onto
 * rounds -- and that the thing it replaces could not have produced it.
 * It does NOT establish that Google's own solver is good; that is Google's
 * to be good at, and it cannot be tested without spending money.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/* The pharmacy, and two knots of doorsteps 9 miles apart either side of it.
   Same ZIP on every one: that is the case the ZIP engine is blind to, and
   it is not contrived -- 78207 carries 55 deliveries a day. */
const DEPOT = { lat: 29.5079, lng: -98.5756 };
const NORTH = { lat: 29.5879, lng: -98.5756 };
const SOUTH = { lat: 29.4279, lng: -98.5756 };
const near = (c, i) => ({ lat: c.lat + i * 0.0015, lng: c.lng + i * 0.0015 });

const sent = [];

/** A real clusterer: each stop to its nearest vehicle seed, then capped.
 *  This is what a proximity answer LOOKS like, not what Google returns. */
function geographicSolve(body) {
    const { shipments, vehicles } = body.model;
    const cap = vehicles[0].loadLimits ? Number(vehicles[0].loadLimits.stops.maxLoad) : Infinity;
    const pt = (s) => s.deliveries[0].arrivalLocation;
    const d = (a, b) => Math.hypot(a.latitude - b.latitude, a.longitude - b.longitude);

    /* Seed each vehicle on the stop furthest from the seeds so far. */
    const seeds = [pt(shipments[0])];
    while (seeds.length < vehicles.length) {
        let best = null;
        for (const s of shipments) {
            const far = Math.min(...seeds.map((x) => d(pt(s), x)));
            if (best === null || far > best.far) best = { far, p: pt(s) };
        }
        seeds.push(best.p);
    }

    const buckets = vehicles.map(() => []);
    shipments.forEach((s, i) => {
        const order = seeds
            .map((seed, vi) => ({ vi, dist: d(pt(s), seed) }))
            .sort((a, b) => a.dist - b.dist);
        const target = order.find(({ vi }) => buckets[vi].length < cap) ?? order[0];
        buckets[target.vi].push(i);
    });

    return {
        routes: vehicles.map((veh, vi) => {
            const mine = buckets[vi];
            const route = { vehicleLabel: veh.label };
            if (vi !== 0) route.vehicleIndex = vi;
            if (mine.length > 0) {
                route.visits = mine.map((i) => {
                    const v = { shipmentLabel: shipments[i].label };
                    if (i !== 0) v.shipmentIndex = i;
                    return v;
                });
                route.transitions = mine.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
                route.metrics = { travelDuration: '900s', travelDistanceMeters: 4828.032 };
            }
            return route;
        }),
    };
}

let srv; let admin; let siteId; let dayCount = 0; let DAY;
const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

beforeAll(async () => {
    vi.stubGlobal('fetch', async (url, init) => {
        if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        }
        const body = JSON.parse(init.body);
        sent.push(body);
        return new Response(JSON.stringify(geographicSolve(body)), { status: 200 });
    });

    srv = await startServer({
        GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID: 'tag-test',
        GOOGLE_ROUTE_OPTIMIZATION_CLIENT_EMAIL: 'robot@tag-test.iam.gserviceaccount.com',
        GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY: privateKey,
    });
    admin = await srv.login('admin');
    const projectId = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
    siteId = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'wheatley').id;
    await sql('UPDATE sites SET lat = ?, lng = ? WHERE project_id = ? AND id = ?',
        [DEPOT.lat, DEPOT.lng, projectId, siteId]);

    /* Two drivers, both on shift, both mapped to this counter -- which is
       the only list the dialog offers. A third is mapped here but OFF
       shift, to prove the split is of the TICKED on-shift people. */
    for (const [u, n, shift] of [['prox.ana', 'Ana', true], ['prox.ben', 'Ben', true], ['prox.cal', 'Cal', false]]) {
        await admin.post('/api/users').send({ username: u, name: n, password: 'prox-pass-1', role: 'driver' });
        await admin.put(`/api/users/${u}/memberships/uh`).send({ role: 'courier', settings: { homeSiteId: siteId } });
        if (shift) {
            await sql('INSERT INTO shifts (project_id, courier_username, started_at) VALUES (?, ?, ?)',
                [projectId, u, new Date().toISOString()]);
        }
    }
}, 60_000);

afterAll(async () => { await srv?.stop(); vi.unstubAllGlobals(); });

beforeEach(() => {
    dayCount += 1;
    const d = new Date(Date.UTC(2027, 0, 4));
    d.setUTCDate(d.getUTCDate() + dayCount);
    DAY = d.toISOString().slice(0, 10);
    sent.length = 0;
});

let seq = 0;
/** `n` deliveries clustered around `centre`, all in one ZIP. */
async function knot(centre, n) {
    const ids = [];
    for (let i = 0; i < n; i += 1) {
        seq += 1;
        const p = near(centre, i);
        const r = await admin.post(`${UH}/orders`).send({
            siteId, serviceType: 'adhoc',
            recipientName: `Prox Patient ${seq}`,
            addressLine: `${300 + seq} Rehearsal Way`,
            zip: '78207', description: 'Oral solids', quantity: 1,
        });
        expect(r.status, r.text).toBe(201);
        await sql('UPDATE orders SET service_date = ?, lat = ?, lng = ? WHERE id = ?', [DAY, p.lat, p.lng, r.body.id]);
        ids.push(r.body.id);
    }
    return ids;
}

/* ── ASKS FOR THE SOLVER BY NAME, FROM 15 DECEMBER 2026 ────────────────
 *
 * It did not have to before, because the road engine ran whenever Google
 * was configured. It is opt-in now: the default splits on the AWS
 * doorsteps we already hold, so a file about what the solver does has to
 * say so on every request or it is quietly testing the other engine.
 *
 * The `&clustering=zip` calls further down are unchanged and still mean
 * what they say -- they are the comparisons, and they now compare
 * against an engine that can see doorsteps. */
const split = (extra = '&clustering=road') => admin.get(
    `${UH}/runs/split?site=wheatley&serviceDate=${DAY}&couriers=prox.ana,prox.ben${extra}`,
);

describe('does a driver actually get stops near each other', () => {
    it('gives each driver one knot, where the ZIP engine gives them a mixture', async () => {
        const north = await knot(NORTH, 5);
        const south = await knot(SOUTH, 5);
        const all = new Set([...north, ...south]);

        const road = await split();
        expect(road.status, road.text).toBe(200);
        expect(road.body.rounds).toHaveLength(2);

        /* EACH ROUND IS ONE KNOT. Not "mostly", not "on average". */
        for (const r of road.body.rounds) {
            const inNorth = r.orderIds.filter((id) => north.includes(id)).length;
            const inSouth = r.orderIds.filter((id) => south.includes(id)).length;
            expect(Math.min(inNorth, inSouth), 'a round straddling both sides of the city').toBe(0);
        }
        expect(road.body.rounds.flatMap((r) => r.orderIds).sort()).toEqual([...all].sort());

        /* AND THE OTHER ENGINE STILL CANNOT DO IT, for a reason that
           survived the 15 December change. It measures real doorsteps
           now, so it knows these ten are not one point -- but it GROUPS
           by (counter, ZIP), and all ten are 78207. One group, cut into
           slices to fit two drivers, and a slice is whatever order the
           rows came out in.

           That is the trade that was asked for in those words: same or
           similar postcodes with one driver. Seeing inside a postcode is
           what the solver is for, and it is why this path is still
           here. */
        const zip = await split('&clustering=zip');
        expect(zip.status, zip.text).toBe(200);
        const straddles = zip.body.rounds.filter((r) => {
            const n = r.orderIds.filter((id) => north.includes(id)).length;
            const s = r.orderIds.filter((id) => south.includes(id)).length;
            return n > 0 && s > 0;
        });
        expect(straddles.length, 'the ZIP engine cannot see the difference').toBeGreaterThan(0);
    });

    it('reports how wide each round is, measured between the doorsteps', async () => {
        await knot(NORTH, 4);
        await knot(SOUTH, 4);
        const res = await split();
        /* A knot is under a mile across; the two are nine miles apart. A
           round that stayed in one knot has to read as narrow. */
        for (const r of res.body.rounds) {
            expect(r.spreadMiles).not.toBeNull();
            expect(r.spreadMiles, 'this round is one knot, so it is narrow').toBeLessThan(2);
        }
    });
});

describe('who it is split between', () => {
    it('asks for one vehicle per TICKED driver, not the whole roster', async () => {
        await knot(NORTH, 6);
        await split();
        expect(sent).toHaveLength(1);
        /* Two ticked. Cal is mapped here and off shift; the dialog never
           offers him and the split must not invent him a round. */
        expect(sent[0].model.vehicles).toHaveLength(2);
    });

    it('measures from the pharmacy the list was collected at', async () => {
        await knot(SOUTH, 4);
        await split();
        expect(sent[0].model.vehicles[0].startLocation)
            .toEqual({ latitude: DEPOT.lat, longitude: DEPOT.lng });
    });

    it('offers only on-shift drivers mapped to that counter', async () => {
        await knot(NORTH, 3);
        const res = await admin.get(`${UH}/runs/split?site=wheatley&serviceDate=${DAY}`);
        expect(res.status).toBe(200);
        const names = res.body.drivers.map((d) => d.username).sort();
        expect(names, 'Cal is off shift and must not be offered').toEqual(['prox.ana', 'prox.ben']);
    });

    it('splits between one driver when only one is ticked', async () => {
        const ids = await knot(NORTH, 5);
        const res = await admin.get(
            `${UH}/runs/split?site=wheatley&serviceDate=${DAY}&couriers=prox.ana&clustering=road`,
        );
        expect(res.status, res.text).toBe(200);
        expect(sent[0].model.vehicles).toHaveLength(1);
        expect(res.body.rounds).toHaveLength(1);
        expect(res.body.rounds[0].orderIds.sort()).toEqual(ids.sort());
    });
});
