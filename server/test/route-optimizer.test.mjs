/* The wire to Google, and the driving-order strategy on top of it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SIGNATURE IS VERIFIED HERE WITH A REAL PUBLIC KEY, against a throwaway
 * pair generated in this file. A JWT with a broken signature is
 * indistinguishable from a working one until Google answers 401, and that
 * answer is a credential and a round trip away from any test we can run. So
 * the assertion is arithmetic rather than a shape check.
 *
 * No key in this file is real. It is generated per run and never leaves it.
 */

import { describe, it, expect, vi } from 'vitest';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import {
    createOptimizer, unavailableOptimizer, signJwt, RouteOptimizationError,
} from '../src/core/routing/google-route-optimization';
import { sequenceByRoad } from '../src/modules/uh/sequencing';
import { SequencingError } from '../src/modules/uh/sequencing';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const CONFIG = { projectId: 'tag-test', clientEmail: 'robot@tag-test.iam.gserviceaccount.com', privateKey };
const logger = { debug() {}, info() {}, warn() {}, error() {}, log() {}, child() { return logger; } };

const fromB64Url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/** A stand-in Google: hands out a token, then answers optimizeTours. */
function fakeGoogle({ solve, tokenStatus = 200, optimizeStatus = 200, failFirst = 0, expiresIn = 3600 } = {}) {
    const calls = { token: [], optimize: [] };
    let failures = failFirst;
    const fetchImpl = async (url, init) => {
        if (url === 'https://oauth2.googleapis.com/token') {
            calls.token.push(String(init.body));
            if (tokenStatus !== 200) {
                return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: tokenStatus });
            }
            return new Response(JSON.stringify({ access_token: 'tok-abc', expires_in: expiresIn }), { status: 200 });
        }
        expect(url).toBe('https://routeoptimization.googleapis.com/v1/projects/tag-test:optimizeTours');
        expect(init.method).toBe('POST');
        expect(init.headers.Authorization).toBe('Bearer tok-abc');
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(init.body);
        calls.optimize.push(body);
        if (failures > 0) {
            failures -= 1;
            return new Response(JSON.stringify({ error: { code: 503, message: 'try later' } }), { status: 503 });
        }
        if (optimizeStatus !== 200) {
            return new Response(
                JSON.stringify({ error: { code: optimizeStatus, message: 'Permission denied on project' } }),
                { status: optimizeStatus },
            );
        }
        return new Response(JSON.stringify(solve(body)), { status: 200 });
    };
    return { fetchImpl, calls };
}

/** Nearest-neighbour stand-in, and it omits zero fields the way proto3 does. */
const nearestSolve = (body) => {
    const { shipments, vehicles } = body.model;
    const left = new Set(shipments.map((_, i) => i));
    const dist = (a, b) => Math.hypot(a.latitude - b.latitude, a.longitude - b.longitude);
    let here = vehicles[0].startLocation;
    const visits = [];
    const transitions = [];
    while (left.size > 0) {
        let best = null;
        for (const i of left) {
            const d = dist(here, shipments[i].deliveries[0].arrivalLocation);
            if (best === null || d < best.d) best = { i, d };
        }
        left.delete(best.i);
        const visit = { shipmentLabel: shipments[best.i].label };
        if (best.i !== 0) visit.shipmentIndex = best.i; // proto3 drops a zero
        visits.push(visit);
        transitions.push({ travelDuration: '600s', travelDistanceMeters: best.d * 111000 });
        here = shipments[best.i].deliveries[0].arrivalLocation;
    }
    transitions.push({ travelDuration: '0s' });
    return {
        routes: [{
            vehicleLabel: vehicles[0].label,
            visits,
            transitions,
            metrics: { travelDuration: '1800s', travelDistanceMeters: 16093.44 },
        }],
    };
};

const ORIGIN = { lat: 29.5079, lng: -98.5756 };
const STOPS = [
    { orderId: 11, lat: 29.5934, lng: -98.6120, dueAt: null, zip: '78247' },
    { orderId: 12, lat: 29.5202, lng: -98.5631, dueAt: null, zip: '78247' },
    { orderId: 13, lat: 29.5417, lng: -98.5512, dueAt: null, zip: '78221' },
];

describe('the service account handshake', () => {
    it('signs an assertion a real public key verifies', () => {
        /* THE WHOLE POINT OF THIS FILE. Arithmetic, not a shape check. */
        const jwt = signJwt(CONFIG.clientEmail, privateKey, 1_800_000_000);
        const [h, c, sig] = jwt.split('.');
        const verifier = createVerify('RSA-SHA256');
        verifier.update(`${h}.${c}`);
        expect(verifier.verify(publicKey, fromB64Url(sig))).toBe(true);

        expect(JSON.parse(fromB64Url(h).toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
        const claims = JSON.parse(fromB64Url(c).toString());
        expect(claims.iss).toBe(CONFIG.clientEmail);
        expect(claims.aud).toBe('https://oauth2.googleapis.com/token');
        expect(claims.scope).toBe('https://www.googleapis.com/auth/cloud-platform');
        expect(claims.iat).toBe(1_800_000_000);
        /* An hour is Google's maximum; longer is refused outright. */
        expect(claims.exp - claims.iat).toBe(3600);
    });

    it('asks for a token once and reuses it', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        let clock = 1_000_000;
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, now: () => clock, sleep: async () => {} });
        await sequenceByRoad(STOPS, ORIGIN, opt, { nowMs: clock });
        clock += 60_000;
        await sequenceByRoad(STOPS, ORIGIN, opt, { nowMs: clock });
        expect(g.calls.token).toHaveLength(1);
        expect(g.calls.optimize).toHaveLength(2);
    });

    it('fetches a fresh token once the old one is nearly out', async () => {
        const g = fakeGoogle({ solve: nearestSolve, expiresIn: 120 });
        let clock = 1_000_000;
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, now: () => clock, sleep: async () => {} });
        await sequenceByRoad(STOPS, ORIGIN, opt, { nowMs: clock });
        clock += 70_000; // inside the 60s skew of a 120s token
        await sequenceByRoad(STOPS, ORIGIN, opt, { nowMs: clock });
        expect(g.calls.token).toHaveLength(2);
    });

    it('says what to check when the token is refused', async () => {
        const g = fakeGoogle({ solve: nearestSolve, tokenStatus: 400 });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow(/service account key is current and the clock/);
    });
});

describe('calling the optimizer', () => {
    it('names the likely cause of a 403 instead of just the number', async () => {
        const g = fakeGoogle({ solve: nearestSolve, optimizeStatus: 403 });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, opt))
            .rejects.toThrow(/Route Optimization API is not enabled.*routeoptimization\.editor/s);
    });

    it('retries a 503 twice and then gives up, rather than looping on a paid API', async () => {
        const once = fakeGoogle({ solve: nearestSolve, failFirst: 1 });
        const ok = createOptimizer(CONFIG, { logger, fetchImpl: once.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, ok)).resolves.toBeTruthy();
        expect(once.calls.optimize).toHaveLength(2);

        const down = fakeGoogle({ solve: nearestSolve, failFirst: 99 });
        const bad = createOptimizer(CONFIG, { logger, fetchImpl: down.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, bad)).rejects.toBeInstanceOf(RouteOptimizationError);
        expect(down.calls.optimize, 'first try plus two retries').toHaveLength(3);
    });
});

describe('ordering a round by road', () => {
    it('returns every stop, in Google order, with the distance', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        const out = await sequenceByRoad(STOPS, ORIGIN, opt);
        expect(out.strategy).toBe('road');
        expect([...out.orderIds].sort()).toEqual([11, 12, 13]);
        expect(out.orderIds[0]).toBe(12); // closest to the pharmacy
        expect(out.estimatedMiles).toBe(10);
        expect(out.notes.join(' ')).toMatch(/real roads/);
        /* SAME CAVEAT AS `nearest`, IN THE SAME WORDS. */
        expect(out.notes.join(' ')).toMatch(/takes no account of deadlines/);
    });

    it('SENDS NO TIME WINDOW, so an overdue stop cannot be refused by Google', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        const overdue = STOPS.map((s) => ({ ...s, dueAt: '2020-01-01T00:00:00Z' }));
        await sequenceByRoad(overdue, ORIGIN, opt);
        const body = g.calls.optimize[0];
        for (const s of body.model.shipments) {
            expect(s.deliveries[0].timeWindows, 'a window in the past is refused outright').toBeUndefined();
        }
    });

    it('sends the order id and the point, and nothing else about anybody', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await sequenceByRoad(
            STOPS.map((s) => ({ ...s, patient: 'Nerissa Quillane', phone: '2105550100', address: '14 Rehearsal Way' })),
            ORIGIN, opt,
        );
        const sent = JSON.stringify(g.calls.optimize);
        for (const secret of ['Quillane', '2105550100', 'Rehearsal']) expect(sent).not.toContain(secret);
        /* The zip is on the stop row too, and is not sent either. */
        expect(sent).not.toContain('78247');
        expect(sent).toContain('"11"');
    });

    it('refuses rather than returning a short round', async () => {
        /* One vehicle, no capacity, no windows: there is no legitimate
           reason to skip, so a skip means something we did not model. */
        const g = fakeGoogle({
            solve: (body) => {
                const r = nearestSolve(body);
                const dropped = r.routes[0].visits.pop();
                r.skippedShipments = [{ label: dropped.shipmentLabel, reasons: [{ code: 'UNKNOWN' }] }];
                return r;
            },
        });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow(/could not place 1 of 3 stops/);
    });
});

describe('when it is not configured, which is most deployments', () => {
    it('refuses with something a dispatcher can act on', async () => {
        const opt = unavailableOptimizer('Google Route Optimization is not configured.');
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow(/Use nearest or deadline order instead/);
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toBeInstanceOf(SequencingError);
    });

    it('does not call Google to find that out', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = unavailableOptimizer('nope');
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow();
        expect(g.calls.token).toHaveLength(0);
    });

    it('keeps the same refusal codes as nearest for missing geography', async () => {
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, null, opt)).rejects.toMatchObject({ code: 'sequencing.noOrigin' });
        const partial = [...STOPS, { orderId: 14, lat: null, lng: null, dueAt: null, zip: '78221' }];
        await expect(sequenceByRoad(partial, ORIGIN, opt)).rejects.toMatchObject({ code: 'sequencing.missingCoordinates' });
        expect(g.calls.optimize, 'nothing was sent for a round it could not route').toHaveLength(0);
    });
});

describe('what /health is told about routing', () => {
    it('says off when nothing is configured, which is most deployments', () => {
        expect(unavailableOptimizer('not configured').describe()).toBe('off');
    });

    it('says WHICH way it is off when the caller knows, and it did not', () => {
        /* ── WHY THE SECOND ARGUMENT EXISTS, AND IT COST AN EVENING.
         *
         * On 28 November 2026 the three variables were set in the Render
         * dashboard and /health still read `routing: off`. One word, four
         * possible situations: nothing set, one set, two set, or all three
         * set with a private key that is not a PEM. And the config warning
         * only fires when SOME are present, so the commonest case of all --
         * a variable name that does not match, therefore nothing set --
         * wrote no log line either. There was nothing anywhere to read.
         *
         * config.ts knows which of the four happened at the moment it
         * decides, so it says so and the words come out of /health. */
        expect(unavailableOptimizer('long sentence for the dispatcher', 'off -- partly configured, missing X')
            .describe()).toBe('off -- partly configured, missing X');
        /* The long form is still the long form: it is what a dispatcher
           pressing the button is shown, and it is not the health line. */
        const opt = unavailableOptimizer('long sentence for the dispatcher', 'off -- short');
        expect(opt.reason).toBe('long sentence for the dispatcher');
        expect(opt.describe()).not.toBe(opt.reason);
    });

    it('does not claim to be working before anything has been routed', async () => {
        /* THE LESSON THIS ENDPOINT KEEPS RELEARNING. `files` read
           "configured" for weeks against a bucket that refused every
           upload; `sms` read "configured" through a test that sent
           nothing. Three variables being present is a weaker fact than
           anybody reads it as, so it says so in words. */
        const g = fakeGoogle({ solve: nearestSolve });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        expect(opt.describe()).toBe('configured, nothing routed yet');

        await sequenceByRoad(STOPS, ORIGIN, opt);
        expect(opt.describe()).toBe('working: 1 routed');
    });

    it('says it is failing, and what Google said, after a refusal', async () => {
        const g = fakeGoogle({ solve: nearestSolve, optimizeStatus: 403 });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow();
        expect(opt.describe()).toMatch(/^FAILING: 1 refused -- last: HTTP 403/);
        expect(opt.describe(), 'Google names the fault better than we could')
            .toMatch(/Permission denied on project/);
    });

    it('carries NOTHING about the request, which held patient coordinates', async () => {
        const g = fakeGoogle({ solve: nearestSolve, optimizeStatus: 403 });
        const opt = createOptimizer(CONFIG, { logger, fetchImpl: g.fetchImpl, sleep: async () => {} });
        await expect(sequenceByRoad(STOPS, ORIGIN, opt)).rejects.toThrow();
        const line = opt.describe();
        /* /health is unauthenticated. */
        for (const leak of ['29.5', '-98.5', 'tag-test', 'robot@', 'BEGIN']) {
            expect(line, `${leak} reached an unauthenticated endpoint`).not.toContain(leak);
        }
    });
});
