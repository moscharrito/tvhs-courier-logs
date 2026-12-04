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
import { clusterByRoad, balanceByRoad, RoadClusterError } from '../src/modules/uh/cluster-road';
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

/** Seats everybody only once the cap reaches `need`, and otherwise leaves
 *  the last stop out with a reason the real solver gives: a constraint the
 *  cap is not, which is the case the one retry in solveFor exists for. */
const needsCap = (need) => (body) => {
    const { shipments, vehicles } = body.model;
    const cap = Number(vehicles[0].loadLimits.stops.maxLoad);
    const seated = cap >= need ? shipments.length : shipments.length - 1;
    const each = Math.floor(seated / vehicles.length);
    let at = 0;
    const routes = vehicles.map((veh, vi) => {
        const take = each + (vi < seated % vehicles.length ? 1 : 0);
        const mine = shipments.map((sh, i) => ({ sh, i })).slice(at, at + take);
        at += take;
        const route = { vehicleLabel: veh.label };
        if (vi !== 0) route.vehicleIndex = vi;
        if (mine.length > 0) {
            route.visits = mine.map(({ sh, i }) => {
                const v = { shipmentLabel: sh.label };
                if (i !== 0) v.shipmentIndex = i;
                return v;
            });
            route.transitions = mine.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
            route.metrics = { travelDuration: '600s', travelDistanceMeters: 3218.688 };
        }
        return route;
    });
    const out = { routes };
    if (at < shipments.length) {
        out.skippedShipments = shipments.slice(at).map((sh, j) => {
            const row = { label: sh.label, reasons: [{ code: 'CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TIME_WINDOW' }] };
            const i = at + j;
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

/* ───────────────── THE STOP THE SOLVER CANNOT SEE
 *
 * Until 29 November 2026 one of these refused the whole list: balanceByRoad
 * threw, the endpoint caught it, and every delivery that day was split by
 * postcode instead. The reasoning was sound as far as it went -- a solver
 * cannot place a stop it has no point for, and quietly omitting one would
 * create the runs and strand that patient in the pool looking un-clustered.
 *
 * What it missed is the arithmetic. Addresses are looked up per day and
 * some always fail: a flat number, a new build, a typo at the counter. On a
 * 241-row list "refuse on one" is a feature that works on test data and
 * almost never on a real morning, with one bad address buying a worse split
 * for the other two hundred and forty.
 */
describe('a delivery with no map point', () => {
    const DEPOT = { lat: 29.5079, lng: -98.5756 };
    const roadDeps = (o) => ({ optimizer: o.optimizer, depot: DEPOT, nowMs: Date.parse('2026-11-30T18:00:00Z') });
    const carried = (out) => out.rounds.flatMap((r) => r.run.orderIds).sort((a, b) => a - b);

    it('is carried, while everything with a point is still routed', async () => {
        const o = optimizerOf();
        const placed = Array.from({ length: 4 }, () => order({ zip: '78207' }));
        const blind = order({ zip: '78207', lat: null, lng: null });
        const out = await balanceByRoad([...placed, blind], { drivers: 2, maxSpreadMiles: 10 }, roadDeps(o));

        expect(carried(out)).toEqual([...placed, blind].map((x) => x.id).sort((a, b) => a - b));
        /* Only the four went to Google: a request is nothing but coordinates. */
        expect(o.bodies).toHaveLength(1);
        expect(o.bodies[0].model.shipments).toHaveLength(4);
        expect(out.notes.join(' ')).toMatch(/no map point/);
    });

    it('joins a round already going to its postcode, not just any round', async () => {
        /* The only thing known about this stop is its ZIP, so the best
           available answer is the driver who is passing anyway. */
        /* ── THE TWO RULES HAVE TO DISAGREE OR THIS PROVES NOTHING.
           Two stops in 78207 and FOUR in 78250, so the round going to the
           blind stop's postcode is the BIGGER one. "Join the round already
           going there" puts it with the four; "join the lightest round",
           which is the tie-break when no round matches, puts it with the
           two. The first draft had these the other way round and both
           rules gave the same answer. */
        const near = Array.from({ length: 2 }, () => order({ zip: '78207' }));
        const far = Array.from({ length: 4 }, () => order({ zip: '78250', lat: 29.55, lng: -98.70 }));
        const blind = order({ zip: '78250', lat: null, lng: null });

        const o2 = optimizerOf((body) => {
            const { shipments, vehicles } = body.model;
            const farIds = new Set(far.map((x) => String(x.id)));
            const pick = (want) => shipments
                .map((sh, i) => ({ sh, i }))
                .filter(({ sh }) => farIds.has(String(sh.label).split('/').pop()) === want);
            const make = (list, vi) => {
                const route = { vehicleLabel: vehicles[vi].label };
                if (vi !== 0) route.vehicleIndex = vi;
                if (list.length > 0) {
                    route.visits = list.map(({ sh, i }) => {
                        const v = { shipmentLabel: sh.label };
                        if (i !== 0) v.shipmentIndex = i;
                        return v;
                    });
                    route.transitions = list.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
                    route.metrics = { travelDuration: '600s', travelDistanceMeters: 3218.688 };
                }
                return route;
            };
            return { routes: [make(pick(false), 0), make(pick(true), 1)] };
        });

        const out = await balanceByRoad(
            [...near, ...far, blind], { drivers: 2, maxSpreadMiles: 10 }, roadDeps(o2),
        );
        const mine = out.rounds.find((r) => r.run.orderIds.includes(blind.id));
        expect(mine, 'the blind stop is on no round at all').toBeTruthy();
        for (const id of far.map((x) => x.id)) {
            expect(mine.run.orderIds, 'placed away from the round already visiting 78250').toContain(id);
        }
        /* And say out loud that this was the heavier round, so a later
           change to the tie-break cannot quietly make this pass again. */
        const other = out.rounds.find((r) => r !== mine);
        expect(other.run.orderIds.length, 'the postcode round must be the heavier one')
            .toBeLessThan(mine.run.orderIds.length);
    });

    it('reports no width for a round carrying one, rather than a width that looks real', async () => {
        /* The same rule as spreadOf in cluster.ts: a stop nobody can
           measure could be anywhere, so a number computed around it would
           read as a real one and keep the Wide pill off. */
        const o = optimizerOf();
        const placed = Array.from({ length: 3 }, () => order({ zip: '78207' }));
        const blind = order({ zip: '78207', lat: null, lng: null });
        const out = await balanceByRoad([...placed, blind], { drivers: 1, maxSpreadMiles: 10 }, roadDeps(o));
        const mine = out.rounds.find((r) => r.run.orderIds.includes(blind.id));
        expect(mine.spreadMiles).toBeNull();
        expect(mine.stretched).toBe(false);
    });

    it('refuses only when NOT ONE of them has a point', async () => {
        /* The line between the two behaviours. With nothing placed there is
           no road answer to attach the rest to, so the caller falls back to
           the engine that can carry a stop with no point. */
        const o = optimizerOf();
        const blind = Array.from({ length: 3 }, () => order({ lat: null, lng: null }));
        await expect(balanceByRoad(blind, { drivers: 2, maxSpreadMiles: 10 }, roadDeps(o)))
            .rejects.toBeInstanceOf(RoadClusterError);
        expect(o.bodies, 'nothing to ask about').toHaveLength(0);
    });
});

/* ───────────────── A FLOOR UNDER A ROUND
 *
 * Asked for on 29 November 2026 after a 168-delivery day came back as
 * 24, 24, 23, 22, 22, 19, 19, 9, 6, and asked for with the reason spelled
 * out: "we don't have to care about how much we are paying, goal is to
 * allow drivers complete their stops in time". A solver minimises total
 * driving, and the cheapest fleet route is often one van doing nearly
 * everything while the others stay near the kerb. The cap stops that going
 * all the way; nothing stopped the thin end.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE FIRST ANSWER WAS WRONG AND THE MEASUREMENTS ARE WHY.
 *
 * It dissolved the thin round and pushed its stops into whatever had room.
 * Nine rounds became seven, nothing was lost, and the day got materially
 * worse: 172 miles of driving became 254, the worst round went from 53 to
 * 88, and the rounds over ten miles wide went from three to four.
 *
 * Google had designed a NINE-way split. Patching two rounds out of it
 * leaves a seven-way split no solver would have chosen. So the floor now
 * changes the QUESTION -- ask again for the number of drivers the list can
 * fill -- rather than editing the answer.
 */
describe('a round too small to send anybody out for', () => {
    const DEPOT = { lat: 29.5079, lng: -98.5756 };
    const roadDeps = (o) => ({ optimizer: o.optimizer, depot: DEPOT, nowMs: Date.parse('2026-11-30T18:00:00Z') });
    const dayOf = (n) => Array.from({ length: n }, () => order({ zip: '78207' }));

    /** Builds routes of exactly the sizes given, in order. */
    const sizes = (list) => (body) => {
        const { shipments, vehicles } = body.model;
        const all = shipments.map((sh, i) => ({ sh, i }));
        let at = 0;
        return {
            routes: vehicles.map((veh, vi) => {
                const mine = all.slice(at, at + (list[vi] ?? 0));
                at += list[vi] ?? 0;
                const route = { vehicleLabel: veh.label };
                if (vi !== 0) route.vehicleIndex = vi;
                if (mine.length > 0) {
                    route.visits = mine.map(({ sh, i }) => {
                        const v = { shipmentLabel: sh.label };
                        if (i !== 0) v.shipmentIndex = i;
                        return v;
                    });
                    route.transitions = mine.map(() => ({ travelDuration: '300s', travelDistanceMeters: 1609.344 }));
                    route.metrics = { travelDuration: '600s', travelDistanceMeters: 3218.688 };
                }
                return route;
            }),
        };
    };

    /** A thin tail while there is more than one vehicle, and an even split
     *  once there is only one. The shape the real solver showed. */
    const tailUntil = (want) => (body) => {
        const k = body.model.vehicles.length;
        const n = body.model.shipments.length;
        if (k <= want) {
            const each = Math.floor(n / k);
            return sizes(Array.from({ length: k }, (_, i) => each + (i < n % k ? 1 : 0)))(body);
        }
        if (k === 1) return sizes([n])(body);
        /* Last vehicle takes one stop; the rest share what is left. */
        const each = Math.floor((n - 1) / (k - 1));
        const head = Array.from({ length: k - 1 }, (_, i) => each + (i < (n - 1) % (k - 1) ? 1 : 0));
        return sizes([...head, 1])(body);
    };

    it('asks again for fewer drivers when the list cannot fill the ones ticked', async () => {
        /* 24 stops, 6 ticked, a floor of 5. Six rounds of five needs
           thirty, so this list genuinely cannot seat six drivers -- that
           is the case the re-solve exists for, and the number it can seat
           is floor(24 / 5) = 4. The stand-in leaves a one-stop tail until
           it is asked for 4, and then splits 6/6/6/6. */
        const o = optimizerOf(tailUntil(4));
        const stops = dayOf(24);
        const out = await balanceByRoad(
            stops, { drivers: 6, maxSpreadMiles: 10, minStopsPerRun: 5 }, roadDeps(o),
        );

        /* TWO REQUESTS, which is the whole mechanism: the second one asks a
           different question rather than editing the first answer. */
        expect(o.bodies).toHaveLength(2);
        expect(o.bodies[0].model.vehicles).toHaveLength(6);
        expect(o.bodies[1].model.vehicles).toHaveLength(4);

        expect(out.rounds).toHaveLength(4);
        expect(out.rounds.flatMap((r) => r.run.orderIds).sort((a, b) => a - b))
            .toEqual(stops.map((x) => x.id).sort((a, b) => a - b));
        const said = out.notes.join(' ');
        expect(said).toMatch(/Asked again for 4 drivers rather than 6/);
    });

    it('keeps every driver the dispatcher ticked when the list can fill them', async () => {
        /* ── THE BUG THIS FILE DID NOT CATCH, 30 November 2026.
         *
         * Six drivers ticked, 117 stops, four rounds came back: 37, 32, 25
         * and 23. Two drivers stood down on a day with nineteen stops
         * going spare each.
         *
         * Two causes, and the test needs both fixed to pass. The cap was
         * the even share plus a quarter, which at six seats is 25 -- and
         * five vehicles at 25 hold 125, so the solver could satisfy every
         * constraint while leaving a seat empty. Then the floor loop read
         * the resulting thin rounds as "this list only supports four
         * drivers" and asked Google again for four, which is where 37
         * came from: it is exactly the cap at four seats.
         *
         * A thin round is not evidence a driver is surplus. 117 stops at a
         * floor of 6 supports nineteen rounds; what it was evidence of is
         * a solver given room to be lazy. */
        const o = optimizerOf();
        const stops = dayOf(117);
        const out = await balanceByRoad(
            stops, { drivers: 6, maxSpreadMiles: 10, minStopsPerRun: 6 }, roadDeps(o),
        );

        expect(o.bodies, 'nothing here warrants a second question').toHaveLength(1);
        expect(out.rounds).toHaveLength(6);
        expect(out.notes.join(' ')).not.toMatch(/Asked again/);

        /* THE CAP HAS TO MAKE THE LAST SEAT NECESSARY, which is the part
           the old slack got wrong. Asserted as the arithmetic a solver
           would do -- could one fewer vehicle hold the list? -- rather
           than against a number copied from the code it is testing. */
        const { vehicles, shipments } = o.bodies[0].model;
        const cap = Number(vehicles[0].loadLimits.stops.maxLoad);
        expect(cap * (vehicles.length - 1)).toBeLessThan(shipments.length);
        expect(cap * vehicles.length).toBeGreaterThanOrEqual(shipments.length);

        /* And the rounds come out even rather than 37 against 23. */
        const sizes = out.rounds.map((r) => r.run.orderIds.length).sort((a, b) => a - b);
        expect(sizes[sizes.length - 1] - sizes[0]).toBeLessThanOrEqual(2);
        expect(out.rounds.flatMap((r) => r.run.orderIds)).toHaveLength(117);
    });

    it('leaves a small day alone instead of collapsing it onto one driver', async () => {
        /* ── A SMALL DAY IS NOT A THIN TAIL.
           Ten stops across two ticked drivers: BOTH rounds are under a
           floor of ten, and an earlier version read that as "nobody is
           worth sending out" and re-solved down to a single round. Nobody
           asked for that, and the dispatcher ticked two people knowing how
           small the day was. The floor is about a tail beside full rounds,
           so it needs at least one round already worth driving. */
        const o = optimizerOf();
        const stops = dayOf(10);
        const out = await balanceByRoad(
            stops, { drivers: 2, maxSpreadMiles: 10, minStopsPerRun: 10 }, roadDeps(o),
        );
        expect(o.bodies, 'no second question to ask').toHaveLength(1);
        expect(out.rounds).toHaveLength(2);
        expect(out.notes.join(' ')).not.toMatch(/Asked again/);
    });

    it('says so when a round is still under the floor afterwards', async () => {
        /* THE HONEST END STATE, reached here by a floor nothing on this day
           can meet. Those stops are where the deliveries are, and spreading
           them would make somebody drive further than they can finish --
           which is exactly what the removed folding did. */
        const o = optimizerOf();
        const out = await balanceByRoad(
            dayOf(24), { drivers: 3, maxSpreadMiles: 10, minStopsPerRun: 30 }, roadDeps(o),
        );
        expect(o.bodies, 'nothing to aim at, so nothing to ask again').toHaveLength(1);
        expect(out.notes.join(' ')).toMatch(/still under 30 stops/);
    });

    it('does nothing at all when the floor is off', async () => {
        /* ?minStopsPerRun=0, which is how a day is compared both ways. */
        const o = optimizerOf(tailUntil(0));
        const out = await balanceByRoad(
            dayOf(24), { drivers: 4, maxSpreadMiles: 10, minStopsPerRun: 0 }, roadDeps(o),
        );
        expect(o.bodies, 'one question, whatever comes back').toHaveLength(1);
        expect(out.notes.join(' ')).not.toMatch(/Asked again/);
    });

    it('stops asking after two extra attempts, however stubborn the answer', async () => {
        /* Each attempt is a round trip to Google with a dispatcher waiting,
           and the whole request sits behind Cloudflare's hundred seconds.
           Whatever the last answer is, it is used. */
        const o = optimizerOf(tailUntil(0));
        await balanceByRoad(
            dayOf(40), { drivers: 8, maxSpreadMiles: 10, minStopsPerRun: 5 }, roadDeps(o),
        );
        expect(o.bodies.length).toBeLessThanOrEqual(3);
    });
});

/* ───────────── HOW EVEN THE SPLIT IS, WHICH IS A PROPERTY OF THE CAP
 *
 * The solver's objective is distance and distance alone. It has no reason
 * to prefer 22/22/20 over 28/27/9 and will take whichever is shorter, so
 * the cap is the only thing in the request that pulls towards evenness --
 * and whatever the cap is, the answer comes back sitting against it with
 * the remainder on the last round.
 *
 * Until 3 December 2026 the cap was the even share plus a quarter. Five
 * real splits that morning came back 28/27/9 across three drivers,
 * 24/23/22/21/21/11 across six, 18/18/17/15/6 across five, 21/21/21/14
 * across four and 19/19/19/19/18/17/16/15/11 across nine; in four of the
 * five the heaviest round was the cap to the stop.
 */
describe('how evenly the work is shared out', () => {
    const DEPOT = { lat: 29.5079, lng: -98.5756 };
    const roadDeps = (o) => ({ optimizer: o.optimizer, depot: DEPOT, nowMs: Date.parse('2026-11-30T18:00:00Z') });
    const dayOf = (n) => Array.from({ length: n }, () => order({ zip: '78207' }));

    it('asks for the tightest cap that still seats the list', async () => {
        /* Asserted as the arithmetic rather than against a number copied
           out of the code: no smaller cap would hold the list, and this one
           does. That pins it to exactly ceil(stops / drivers) without this
           test agreeing with a mistake. */
        const o = optimizerOf();
        const out = await balanceByRoad(
            dayOf(64), { drivers: 3, maxSpreadMiles: 10, minStopsPerRun: 0 }, roadDeps(o),
        );
        expect(o.bodies).toHaveLength(1);
        const { vehicles, shipments } = o.bodies[0].model;
        const cap = Number(vehicles[0].loadLimits.stops.maxLoad);
        expect(cap * vehicles.length, 'a cap that cannot seat the list').toBeGreaterThanOrEqual(shipments.length);
        expect((cap - 1) * vehicles.length, 'a stop of slack left in the cap').toBeLessThan(shipments.length);

        const sizes = out.rounds.map((r) => r.run.orderIds.length);
        expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
        expect(out.rounds.flatMap((r) => r.run.orderIds)).toHaveLength(64);
    });

    it('loosens the cap once rather than throwing the day back to the ZIP engine', async () => {
        /* By counting, the even share always seats the list -- that is what
           the ceiling is for. A skip therefore means some other constraint
           bit, most likely a stop the model could not reach inside the
           shift, and the old quarter of slack is the cap that was known to
           work. One extra request, only on the path that would otherwise
           have refused the whole list. */
        const o = optimizerOf(needsCap(9));
        const stops = dayOf(24);
        const out = await balanceByRoad(
            stops, { drivers: 3, maxSpreadMiles: 10, minStopsPerRun: 0 }, roadDeps(o),
        );
        expect(o.bodies).toHaveLength(2);
        const capOf = (b) => Number(b.model.vehicles[0].loadLimits.stops.maxLoad);
        expect(capOf(o.bodies[0])).toBe(8);
        expect(capOf(o.bodies[1]), 'the second question is the same one with more room').toBeGreaterThan(8);
        expect(out.rounds.flatMap((r) => r.run.orderIds).sort((a, b) => a - b))
            .toEqual(stops.map((x) => x.id).sort((a, b) => a - b));
    });

    it('refuses when even the looser cap leaves a patient out', async () => {
        /* A split that silently drops somebody would be applied, the runs
           made, and nobody told. Two attempts, then it says so. */
        const o = optimizerOf(needsCap(999));
        await expect(balanceByRoad(
            dayOf(24), { drivers: 3, maxSpreadMiles: 10, minStopsPerRun: 0 }, roadDeps(o),
        )).rejects.toThrow(/could not be placed in a round/);
        expect(o.bodies, 'one retry, not a loop against a paid API').toHaveLength(2);
    });
});
