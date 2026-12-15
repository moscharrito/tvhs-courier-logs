/* Splitting a counter's list with Google deciding who carries what.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE ENGINE SWAP, END TO END THROUGH THE REAL ENDPOINT.
 *
 * uh-runs-split.test.mjs covers the route with no optimizer configured,
 * which is every other deployment and the fallback. This file is the other
 * half: a server booted WITH service-account credentials, with global
 * fetch stubbed so nothing reaches Google and nothing is billed.
 *
 * The key is generated here, per run, and is not real.
 *
 * WHAT IS BEING PINNED is that the split a dispatcher sees is the one the
 * solver produced -- not that the routes are good, which is Google's
 * problem, but that the membership came from there and that the whole list
 * still arrives when it does not.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';

/* A SERVICE DATE PER TEST. Orders cannot be deleted once they exist --
   custody events reference them and drizzle/0009 makes that table
   append-only -- so a shared day would let each test see every earlier
   test's unassigned stops and the split would carry them too. The same
   rule, and the same reason, as uh-runs-split.test.mjs. */
let dayCount = 0;
let DAY = '2026-12-02';

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** Every optimizeTours body the server sent, so the test can read them. */
const sent = [];
/** Swapped per test to change what "Google" answers. */
let solve = evenSolve;

function evenSolve(body) {
    const { shipments, vehicles } = body.model;
    const cap = vehicles[0].loadLimits ? Number(vehicles[0].loadLimits.stops.maxLoad) : Infinity;
    return {
        routes: vehicles.map((veh, vi) => {
            const mine = shipments.map((s, i) => ({ s, i })).filter(({ i }) => i % vehicles.length === vi).slice(0, cap);
            const route = { vehicleLabel: veh.label };
            if (vi !== 0) route.vehicleIndex = vi;
            if (mine.length > 0) {
                route.visits = mine.map(({ s, i }) => {
                    const v = { shipmentLabel: s.label };
                    if (i !== 0) v.shipmentIndex = i; // proto3 omits a zero
                    return v;
                });
                route.transitions = mine.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
                route.metrics = { travelDuration: '600s', travelDistanceMeters: 3218.688 };
            }
            return route;
        }),
    };
}

let srv; let admin; let projectId; let siteId;
const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

beforeAll(async () => {
    /* THE REAL FETCH IS REPLACED BEFORE THE SERVER BOOTS. The optimizer
       captures globalThis.fetch lazily per call, but stubbing early means
       no code path can reach the network even by accident. */
    vi.stubGlobal('fetch', async (url, init) => {
        if (String(url).includes('oauth2.googleapis.com')) {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
        }
        if (String(url).includes('routeoptimization.googleapis.com')) {
            const body = JSON.parse(init.body);
            sent.push(body);
            return new Response(JSON.stringify(solve(body)), { status: 200 });
        }
        throw new Error(`unexpected fetch to ${url}`);
    });

    srv = await startServer({
        GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID: 'tag-test',
        GOOGLE_ROUTE_OPTIMIZATION_CLIENT_EMAIL: 'robot@tag-test.iam.gserviceaccount.com',
        GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY: privateKey,
    });
    admin = await srv.login('admin');
    projectId = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
    const sites = (await admin.get(`${UH}/sites`)).body;
    siteId = sites.find((s) => s.code === 'discharge').id;

    /* The pharmacy needs a point: it is the depot everything measures from. */
    await sql('UPDATE sites SET lat = ?, lng = ? WHERE project_id = ? AND id = ?',
        [29.5079, -98.5756, projectId, siteId]);

    for (const [u, n] of [['road.ana', 'Ana Driver'], ['road.ben', 'Ben Driver']]) {
        await admin.post('/api/users').send({ username: u, name: n, password: 'road-pass-1', role: 'driver' });
        await admin.put(`/api/users/${u}/memberships/uh`).send({ role: 'courier', settings: { homeSiteId: siteId } });
        await sql('INSERT INTO shifts (project_id, courier_username, started_at) VALUES (?, ?, ?)',
            [projectId, u, new Date().toISOString()]);
    }
}, 60_000);

afterAll(async () => { await srv?.stop(); vi.unstubAllGlobals(); });

beforeEach(() => {
    dayCount += 1;
    const d = new Date(Date.UTC(2026, 11, 2));
    d.setUTCDate(d.getUTCDate() + dayCount);
    DAY = d.toISOString().slice(0, 10);
    sent.length = 0;
});

/** `n` deliveries at the discharge counter, each with its own doorstep. */
let seq = 0;
async function orders(n, { withPoints = true } = {}) {
    const made = [];
    for (let i = 0; i < n; i += 1) {
        seq += 1;
        const r = await admin.post(`${UH}/orders`).send({
            siteId, serviceType: 'adhoc',
            recipientName: `Road Patient ${seq}`,
            addressLine: `${200 + seq} Rehearsal Way`,
            zip: '78247', description: 'Oral solids', quantity: 1,
        });
        expect(r.status, r.text).toBe(201);
        await sql('UPDATE orders SET service_date = ?, lat = ?, lng = ? WHERE id = ?', [
            DAY,
            withPoints ? 29.52 + seq * 0.002 : null,
            withPoints ? -98.56 - seq * 0.002 : null,
            r.body.id,
        ]);
        made.push(r.body.id);
    }
    return made;
}

/* ── ASKS FOR THE SOLVER BY NAME, FROM 15 DECEMBER 2026 ────────────────
 *
 * It did not have to before: the road engine ran whenever Google was
 * configured. It is opt-in now, because the default splits on the AWS
 * doorsteps already on the rows, so a file about the solver has to say
 * so on every request or it is quietly testing the other engine.
 *
 * `&clustering=zip` below replaces this and still means what it says. */
const split = (extra = '&clustering=road') => admin.get(
    `${UH}/runs/split?site=discharge&serviceDate=${DAY}&couriers=road.ana,road.ben${extra}`,
);

describe('the split a dispatcher sees', () => {
    it('comes from the solver, and carries the whole list', async () => {
        sent.length = 0;
        const ids = await orders(6);
        const res = await split();
        expect(res.status, res.text).toBe(200);

        expect(sent, 'the endpoint asked Google').toHaveLength(1);
        /* One depot and it is the pharmacy, because that is where the
           driver collects and everything is measured from it. */
        expect(sent[0].model.vehicles[0].startLocation)
            .toEqual({ latitude: 29.5079, longitude: -98.5756 });
        expect(sent[0].model.vehicles).toHaveLength(2);
        expect(sent[0].model.shipments).toHaveLength(6);

        const carried = res.body.rounds.flatMap((r) => r.orderIds).sort((a, b) => a - b);
        expect(carried, 'every delivery is on somebody').toEqual(ids.sort((a, b) => a - b));
        expect(res.body.notes.join(' ')).toMatch(/driving distance/);
    });

    it('SENDS NO NAME, NUMBER OR ADDRESS, only the id and the point', async () => {
        sent.length = 0;
        await orders(3);
        await split();
        const body = JSON.stringify(sent);
        expect(body).not.toContain('Road Patient');
        expect(body).not.toContain('Rehearsal');
        expect(body).not.toContain('78247');
        expect(body).toContain('29.5');
    });
});

describe('when the solver cannot be used', () => {
    it('falls back to the ZIP split and says so, rather than failing', async () => {
        sent.length = 0;
        solve = () => { throw new Error('Google is down'); };
        try {
            const ids = await orders(4);
            const res = await split();
            expect(res.status, res.text).toBe(200);
            /* THE LIST STILL ARRIVES. A noon wave does not wait for a
               vendor, and the ZIP engine can carry everything. */
            const carried = res.body.rounds.flatMap((r) => r.orderIds);
            expect(carried.sort((a, b) => a - b)).toEqual(ids.sort((a, b) => a - b));
            expect(res.body.notes.join(' ')).toMatch(/instead of by driving distance/);
        } finally {
            solve = evenSolve;
        }
    });

    it('still routes the rest when one delivery has no map point', async () => {
        /* ── ONE BAD ADDRESS USED TO COST THE WHOLE LIST.
         *
         * This test asserted the opposite until 29 November 2026: any stop
         * without coordinates threw, and the endpoint fell back to the ZIP
         * engine for everybody. The reasoning was sound as far as it went
         * -- a solver cannot place a stop it cannot see, and quietly
         * omitting it would strand that patient in the pool looking
         * un-clustered.
         *
         * What it missed is the arithmetic. Addresses are looked up per day
         * and some always fail: a flat number, a new build, a typo at the
         * counter. On a 241-row list, "refuse on one" is a feature that
         * works on test data and almost never on a real morning -- one bad
         * address buying a worse split for the other two hundred and forty.
         *
         * So the engine stays on the road and the blind stop is placed
         * after, by postcode, which is all that is known about it. Nothing
         * is dropped, which was the original point and still holds. */
        sent.length = 0;
        const good = await orders(3);
        const blind = await orders(1, { withPoints: false });
        const res = await split();
        expect(res.status, res.text).toBe(200);

        /* THE ROAD ENGINE RAN. That is the change. */
        expect(res.body.engine).toBe('road');
        expect(sent.length, 'the three with points were sent to Google').toBeGreaterThan(0);
        /* And only those three: a stop with no coordinates cannot be in a
           request that is nothing but coordinates. */
        expect(sent[0].model.shipments).toHaveLength(good.length);

        /* NOTHING IS DROPPED, which is what the old test was protecting. */
        const carried = res.body.rounds.flatMap((r) => r.orderIds).sort((a, b) => a - b);
        expect(carried).toEqual([...good, ...blind].sort((a, b) => a - b));

        /* AND IT IS SAID OUT LOUD. A round carrying one of these is not the
           round the solver designed, and the fix -- look the address up --
           belongs in the sentence. */
        const said = res.body.notes.join(' ');
        expect(said).toMatch(/no map point/);
        expect(said).toMatch(/Look the address(es)? up/);
        expect(said).not.toMatch(/instead of by driving distance/);
    });

    it('falls back only when NOT ONE of them has a point', async () => {
        /* The line between the two behaviours. With nothing placed there is
           no road answer to attach the rest to, so the ZIP engine -- which
           can carry a stop with no point -- takes the whole list. */
        sent.length = 0;
        const ids = await orders(3, { withPoints: false });
        const res = await split();
        expect(res.status, res.text).toBe(200);
        expect(res.body.engine).toBe('zip');
        expect(sent, 'nothing to ask about').toHaveLength(0);
        const carried = res.body.rounds.flatMap((r) => r.orderIds).sort((a, b) => a - b);
        expect(carried).toEqual(ids.sort((a, b) => a - b));
        expect(res.body.notes.join(' ')).toMatch(/instead of by driving distance/);
    });

    it('uses the ZIP engine when asked to, so the two can be compared', async () => {
        sent.length = 0;
        await orders(4);
        const res = await split('&clustering=zip');
        expect(res.status, res.text).toBe(200);
        expect(sent, 'nothing was sent to Google').toHaveLength(0);
        expect(res.body.rounds.length).toBeGreaterThan(0);
    });
});

/* ───────────────── WHICH ENGINE ANSWERED, AND SAYING SO
 *
 * 29 November 2026, and it cost most of an evening. Routing was configured
 * on production -- /health said so -- a dispatcher pressed Cluster, and
 * /health still read "nothing routed yet". The ZIP engine had answered
 * because the pharmacy had no map point.
 *
 * THREE THINGS HAD TO BE WRONG AT ONCE for that to be invisible, and each
 * of them looked reasonable on its own:
 *
 *   the engine choice is an `if` with no `else`, so the two ways of not
 *   running it produced no note while the catch arm had said why all along;
 *
 *   `engine` was computed into a local variable and never put on the
 *   response, although the handler's own comment says a split should come
 *   "with a sentence saying which engine produced it";
 *
 *   and the Cluster dialog draws no notes, deliberately and correctly --
 *   every sentence it refuses to draw restates a column of its table. This
 *   one does not, and went out with the rest.
 *
 * The dispatcher saw rounds and had every reason to believe they were
 * driving-distance rounds.
 */
describe('saying which engine produced the split', () => {
    it('reports road when Google answered', async () => {
        sent.length = 0;
        await orders(4);
        const res = await split();
        expect(res.status, res.text).toBe(200);
        expect(sent.length).toBeGreaterThan(0);
        expect(res.body.engine).toBe('road');
    });

    it('reports zip, and says why, when the pharmacy has no map point', async () => {
        /* THE BRANCH THAT SAID NOTHING AT ALL, which is the one production
           was actually in. Everything else about the request is right --
           credentials present, drivers ticked, every stop with a point --
           and the depot is the one measurement the solver cannot do
           without, because every distance is from where the driver
           collects. */
        sent.length = 0;
        const before = (await sql('SELECT lat, lng FROM sites WHERE id = ?', [siteId])).rows[0];
        await sql('UPDATE sites SET lat = NULL, lng = NULL WHERE id = ?', [siteId]);
        try {
            await orders(4);
            const res = await split();
            expect(res.status, res.text).toBe(200);
            expect(sent, 'nothing can be asked without a depot').toHaveLength(0);
            expect(res.body.engine).toBe('zip');
            /* AND IT NAMES THE FIX. "Split by ZIP" is not actionable; "the
               pharmacy has no map point" is a minute's work for somebody. */
            const said = res.body.notes.join(' ');
            /* The phrasing moved on 15 December, when asking for the
               solver became something a dispatcher does deliberately
               rather than the default: it now says the thing they asked
               for could not run, rather than reporting which engine
               happened to answer. What must not move is the rest. */
            expect(said).toMatch(/could not run/);
            expect(said).toMatch(/no map point/);
            expect(said).toMatch(/Look the pharmacy up/);
            /* The rounds still arrive: this is a fallback, not a failure. */
            expect(res.body.rounds.length).toBeGreaterThan(0);
        } finally {
            await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?',
                [before.lat, before.lng, siteId]);
        }
    });

    it('reports zip when the ZIP engine was asked for, without calling it a fault', async () => {
        sent.length = 0;
        await orders(4);
        const res = await split('&clustering=zip');
        expect(res.body.engine).toBe('zip');
        const said = res.body.notes.join(' ');
        /* ── AND IT SAYS NOTHING ABOUT IT AT ALL NOW.
         *
         * This used to add "driving-distance clustering was turned off
         * for this request", which was worth saying while the solver was
         * the default and its absence was the surprise. Since 15 December
         * the doorstep engine IS the default, and announcing it on every
         * split would be a line explaining that nothing unusual has
         * happened -- which is how a notes box stops being read.
         *
         * The engine field still says which one answered, for anything
         * that needs to know. */
        expect(said).not.toMatch(/turned off for this request/);
        /* Still not dressed up as a problem: somebody asked for this. */
        expect(said).not.toMatch(/no map point|did not answer|not configured/);
    });

    it('reports zip when Google refused, which the catch arm already explained', async () => {
        sent.length = 0;
        solve = () => { throw new Error('Google is down'); };
        try {
            await orders(4);
            const res = await split();
            expect(res.body.engine).toBe('zip');
            expect(res.body.notes.join(' ')).toMatch(/instead of by driving distance/);
        } finally {
            solve = evenSolve;
        }
    });
});
