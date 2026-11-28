/* Deciding who drives what, from real driving distances.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ONE PROPERTY CARRIES THIS FILE AND IT IS NOT "the routes are good".
 *
 * A RUN COLLECTS AT ONE PHARMACY. cluster.ts paid for that rule on a
 * Tuesday -- "a run that collects from four of them spends its morning
 * being badged in" -- and a solver handed the whole day would break it
 * immediately and produce tighter-looking geography while doing so. The
 * model prices an escorted badge-in at zero because it cannot see one.
 *
 * So the test that matters is the boring one: however the stops are
 * divided, no run names two sites. Everything else here is about not
 * losing an order on the way.
 */

import { describe, it, expect } from 'vitest';
import { clusterByRoad, RoadClusterError } from '../src/modules/uh/cluster-road';
import { unavailableOptimizer } from '../src/core/routing/google-route-optimization';

const SETTINGS = {
    drivers: 18, maxStopsPerRun: 40, maxSitesPerRun: 2, maxStopsPerStatRun: 4, maxSpreadMiles: 10,
};

/* Two pharmacies, far apart, each with its own cluster of doorsteps. */
const SITE_POINTS = new Map([
    [1, { lat: 29.5079, lng: -98.5756 }],
    [2, { lat: 29.4200, lng: -98.7000 }],
]);

let nextId = 100;
const order = (over = {}) => ({
    id: (nextId += 1),
    siteId: 1,
    zip: '78247',
    zone: 1,
    dueAt: null,
    serviceType: 'scheduled',
    lat: 29.52,
    lng: -98.56,
    ...over,
});

/** Splits the stops evenly across the vehicles it was given, honouring the cap. */
const evenSolve = (body) => {
    const { shipments, vehicles } = body.model;
    const cap = vehicles[0].loadLimits ? Number(vehicles[0].loadLimits.stops.maxLoad) : Infinity;
    const routes = vehicles.map((veh, vi) => {
        const mine = shipments
            .map((s, i) => ({ s, i }))
            .filter(({ i }) => i % vehicles.length === vi)
            .slice(0, cap);
        const route = { vehicleLabel: veh.label };
        if (vi !== 0) route.vehicleIndex = vi;
        if (mine.length > 0) {
            route.visits = mine.map(({ s, i }) => {
                const v = { shipmentLabel: s.label };
                if (i !== 0) v.shipmentIndex = i; // proto3 drops a zero
                return v;
            });
            route.transitions = mine.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
            route.metrics = { travelDuration: '900s', travelDistanceMeters: 4828.032 };
        }
        return route;
    });
    const taken = new Set(routes.flatMap((r) => (r.visits ?? []).map((v) => v.shipmentLabel)));
    const out = { routes };
    const missed = shipments.map((s, i) => ({ s, i })).filter(({ s }) => !taken.has(s.label));
    if (missed.length > 0) {
        out.skippedShipments = missed.map(({ s, i }) => {
            const row = { label: s.label, reasons: [{ code: 'DEMAND_EXCEEDS_VEHICLE_CAPACITY' }] };
            if (i !== 0) row.index = i;
            return row;
        });
    }
    return out;
};

function optimizerOf(solve = evenSolve) {
    const bodies = [];
    return {
        bodies,
        optimizer: {
            available: true,
            reason: null,
            optimize: async (body) => { bodies.push(body); return solve(body); },
        },
    };
}

const deps = (o) => ({ optimizer: o.optimizer, sitePoints: SITE_POINTS, nowMs: Date.parse('2026-11-30T18:00:00Z') });

describe('the rule a solver would break', () => {
    it('NEVER PUTS TWO PHARMACIES ON ONE RUN, however the stops fall', async () => {
        const o = optimizerOf();
        const orders = [
            ...Array.from({ length: 6 }, () => order({ siteId: 1 })),
            ...Array.from({ length: 6 }, () => order({ siteId: 2, lat: 29.43, lng: -98.69 })),
        ];
        const out = await clusterByRoad(orders, SETTINGS, deps(o));
        expect(out.runs.length).toBeGreaterThan(0);
        for (const run of out.runs) {
            expect(run.siteIds, 'a round collecting at two counters is two escorted badge-ins').toHaveLength(1);
        }
    });

    it('asks Google once per pharmacy, not once for the day', async () => {
        const o = optimizerOf();
        const orders = [
            ...Array.from({ length: 4 }, () => order({ siteId: 1 })),
            ...Array.from({ length: 4 }, () => order({ siteId: 2 })),
        ];
        await clusterByRoad(orders, SETTINGS, deps(o));
        expect(o.bodies).toHaveLength(2);
        /* Each request carries one depot, and it is that pharmacy's. */
        expect(o.bodies[0].model.vehicles[0].startLocation).toEqual({ latitude: 29.5079, longitude: -98.5756 });
        expect(o.bodies[1].model.vehicles[0].startLocation).toEqual({ latitude: 29.42, longitude: -98.7 });
    });
});

describe('what is not sent to the solver', () => {
    it('keeps STAT out of it entirely, in deadline order', async () => {
        const o = optimizerOf();
        const orders = [
            order({ serviceType: 'stat', dueAt: '2026-11-30T19:00:00Z' }),
            order({ serviceType: 'stat', dueAt: '2026-11-30T18:30:00Z' }),
            ...Array.from({ length: 3 }, () => order()),
        ];
        const out = await clusterByRoad(orders, SETTINGS, deps(o));
        const stat = out.runs.filter((r) => r.kind === 'stat');
        expect(stat).toHaveLength(1);
        expect(stat[0].orderIds).toHaveLength(2);
        /* Soonest first, and no paid request spent rearranging two stops. */
        expect(out.notes.join(' ')).toMatch(/not clustered/);
        for (const body of o.bodies) expect(body.model.shipments).toHaveLength(3);
    });

    it('sends the order id and the point, and nothing else', async () => {
        const o = optimizerOf();
        await clusterByRoad([order(), order()], SETTINGS, deps(o));
        const sent = JSON.stringify(o.bodies);
        expect(sent).not.toContain('78247');     // the zip is on the row and is not sent
        expect(sent).not.toContain('scheduled'); // nor the service type
        expect(sent).toContain('29.52');
    });
});

describe('orders that cannot be placed', () => {
    it('reports one with no map point instead of guessing a run for it', async () => {
        const o = optimizerOf();
        const blind = order({ lat: null, lng: null });
        const out = await clusterByRoad([order(), order(), blind], SETTINGS, deps(o));
        expect(out.unplaced).toContainEqual({ orderId: blind.id, why: 'no_point' });
        expect(out.notes.join(' ')).toMatch(/no map point yet/);
        /* And it was not quietly sent anyway. */
        expect(o.bodies[0].model.shipments).toHaveLength(2);
    });

    it('reports a whole pharmacy whose own address was never looked up', async () => {
        const o = optimizerOf();
        const orphan = [order({ siteId: 7 }), order({ siteId: 7 })];
        const out = await clusterByRoad([order(), ...orphan], SETTINGS, deps(o));
        expect(out.unplaced.map((u) => u.orderId).sort()).toEqual(orphan.map((x) => x.id).sort());
        expect(out.notes.join(' ')).toMatch(/Pharmacy 7 has no map point/);
        expect(o.bodies, 'nothing was sent for a pharmacy with no depot').toHaveLength(1);
    });

    it('never loses an order: every one is on a run or in unplaced', async () => {
        const o = optimizerOf();
        const orders = [
            ...Array.from({ length: 5 }, () => order({ siteId: 1 })),
            ...Array.from({ length: 5 }, () => order({ siteId: 2 })),
            order({ serviceType: 'stat' }),
            order({ lat: null, lng: null }),
        ];
        const out = await clusterByRoad(orders, SETTINGS, deps(o));
        const seen = [...out.runs.flatMap((r) => r.orderIds), ...out.unplaced.map((u) => u.orderId)];
        expect(new Set(seen).size, 'no order counted twice').toBe(seen.length);
        expect(seen.sort()).toEqual(orders.map((x) => x.id).sort());
    });
});

describe('sharing out the fleet before anything is solved', () => {
    it('does not promise more rounds than there are drivers', async () => {
        const o = optimizerOf();
        /* Three drivers left, far more work than three caps would hold. */
        const tight = { ...SETTINGS, drivers: 3, maxStopsPerRun: 2 };
        const orders = [
            ...Array.from({ length: 6 }, () => order({ siteId: 1 })),
            ...Array.from({ length: 6 }, () => order({ siteId: 2 })),
        ];
        const out = await clusterByRoad(orders, tight, deps(o));
        const vehicles = o.bodies.reduce((n, b) => n + b.model.vehicles.length, 0);
        expect(vehicles, 'a plan that cannot be staffed looks fine until somebody tries').toBeLessThanOrEqual(3);
        expect(out.notes.join(' ')).toMatch(/rounds are longer than the usual cap/);
    });

    it('raises the cap rather than skipping stops when it is short-handed', async () => {
        const o = optimizerOf();
        const tight = { ...SETTINGS, drivers: 2, maxStopsPerRun: 2 };
        const orders = Array.from({ length: 6 }, () => order({ siteId: 1 }));
        const out = await clusterByRoad(orders, tight, deps(o));
        expect(out.unplaced, 'short-handed is a longer round, not a lost patient').toHaveLength(0);
        expect(out.runs.flatMap((r) => r.orderIds).sort()).toEqual(orders.map((x) => x.id).sort());
    });
});

describe('when it cannot run at all', () => {
    it('refuses clearly rather than returning an empty plan', async () => {
        await expect(clusterByRoad([order()], SETTINGS, {
            optimizer: unavailableOptimizer('Google Route Optimization is not configured.'),
            sitePoints: SITE_POINTS,
        })).rejects.toBeInstanceOf(RoadClusterError);
    });

    it('says nothing to route for an empty day, without calling anybody', async () => {
        const o = optimizerOf();
        const out = await clusterByRoad([], SETTINGS, deps(o));
        expect(out.runs).toHaveLength(0);
        expect(out.notes).toEqual(['Nothing to route yet.']);
        expect(o.bodies).toHaveLength(0);
    });
});
