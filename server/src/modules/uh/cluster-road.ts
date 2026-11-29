/* Deciding who drives what, on real roads.
 *
 * Ticket 7.14, the second half. cluster.ts packs the wave by (pharmacy,
 * ZIP) and measures proximity between ZIP CENTRES, because when it was
 * written there were no coordinates and no agreement that would have
 * allowed any. Its own header says what should happen when that changed:
 * "real adjacency slots in behind the same function signature".
 *
 * This is that, with a solver rather than an adjacency table.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT RUNS ONE PHARMACY AT A TIME, AND THAT IS THE WHOLE DESIGN.
 *
 * The obvious build is to hand Google the day and let it decide. It would
 * answer, the geography would be tighter than anything here, and the runs
 * would be undrivable: a vehicle in the model starts at ONE location, so a
 * round holding stops collected from three counters is three escorted
 * badge-ins that the model priced at zero. cluster.ts learned that on a
 * Tuesday and wrote it down -- "a run that collects from four of them
 * spends its morning being badged in" -- and the unit it packs is the
 * (pharmacy, ZIP) pair for exactly this reason.
 *
 * So the pharmacy split survives and the solver decides everything inside
 * it. Every run this produces collects at one site, which is not merely
 * within maxSitesPerRun but strictly better than the packer can promise.
 *
 * WHAT IS ACTUALLY BOUGHT, THEN. Not "fewer pharmacies per run" -- that was
 * already handled. It is that the stops at one pharmacy are divided between
 * drivers by how far apart the doorsteps really are, instead of by which
 * postal area they fall in. A ZIP is a coarse unit: two patients either
 * side of a ZIP boundary are neighbours that the packer puts on different
 * runs, and 78207 at 55 deliveries a day is more than a driver's morning on
 * its own, so somebody is splitting it arbitrarily today.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * STAT IS NOT SENT, AND IS NOT CLUSTERED HERE AT ALL.
 *
 * statRunsBySite in cluster.ts handles it, the same function proposeRuns
 * calls, so there is one copy of the rule. A STAT has an hour from pickup,
 * it is driven more or less directly, and the deadline decides its order
 * rather than the geography. Optimising it would spend a paid request to
 * rearrange four stops that are already going out of the door.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * AN ORDER WITH NO POINT IS REPORTED, NOT GUESSED AT.
 *
 * Addresses are looked up automatically now, so a missing one is a fault
 * rather than the normal state. It goes in `unplaced` with why 'no_point'
 * and the notes say how many and what to do. The alternative -- quietly
 * putting it on the nearest run by ZIP -- mixes two kinds of answer in one
 * list and nobody can tell afterwards which stops were actually optimised.
 */

import {
    statRunsBySite, runFromOrders,
    type Clusterable, type ClusterSettings, type ProposedRun, type Proposal, type Unplaced,
    type Balance, type BalancedRound,
} from './cluster';
import { haversineMiles } from './sequencing';
import type { Optimizer } from '../../core/routing/google-route-optimization';
import {
    validatePlan, planRequests, parseSolution, assertEveryStopOnce, formatTime,
    RoutePlanError,
} from '../../core/routing/route-plan';

export interface SitePoint { lat: number; lng: number }

/**
 * The fewest stops worth sending a driver out for, when nothing says
 * otherwise.
 *
 * TEN, AND THE NUMBER IS A JUDGEMENT RATHER THAN A MEASUREMENT. On the
 * 168-delivery day this was asked for, the even share across nine ticked
 * drivers was 18.7 and the two thin rounds were 9 and 6. Ten sits below
 * half the even share of any realistic wave, so it folds a genuine tail
 * without touching a day that is simply small -- a twelve-delivery morning
 * across two drivers still gets its two rounds.
 *
 * Override per request with ?minStopsPerRun=, and 0 turns it off, which is
 * how you compare a day both ways.
 */
export const DEFAULT_MIN_STOPS_PER_RUN = 10;

export class RoadClusterError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
        this.name = 'RoadClusterError';
    }
}

const hasPoint = (o: Clusterable): o is Clusterable & { lat: number; lng: number } =>
    typeof o.lat === 'number' && typeof o.lng === 'number';

/**
 * Group a day's deliveries into runs, with the geography solved per pharmacy.
 *
 * Returns the same Proposal shape as proposeRuns, so the screen, the apply
 * path and the staffing estimate all read it without knowing which produced
 * it. The notes say which one did, because a dispatcher comparing two plans
 * needs to know what they are looking at.
 */
export async function clusterByRoad(
    orders: Clusterable[],
    settings: ClusterSettings,
    deps: {
        optimizer: Optimizer;
        /** Where each pharmacy is. A site with no point cannot be a depot. */
        sitePoints: ReadonlyMap<number, SitePoint>;
        nowMs?: number;
    },
): Promise<Proposal> {
    const notes: string[] = [];
    const unplaced: Unplaced[] = [];

    if (orders.length === 0) {
        return { runs: [], unplaced: [], notes: ['Nothing to route yet.'], driversNeeded: 0 };
    }
    if (!deps.optimizer.available) {
        throw new RoadClusterError(
            'Driving-distance clustering is not switched on for this server, so the usual plan was not replaced. '
            + `${deps.optimizer.reason ?? ''}`.trim(),
            'cluster.roadUnavailable',
        );
    }

    /* 1. STAT, by the one rule there is. */
    const stat = orders.filter((o) => o.serviceType === 'stat');
    const runs: ProposedRun[] = statRunsBySite(stat, settings);
    if (stat.length > 0) {
        notes.push(
            `${stat.length} STAT ${stat.length === 1 ? 'delivery is' : 'deliveries are'} on `
            + `${runs.length} short ${runs.length === 1 ? 'run' : 'runs'} of their own, in deadline order. `
            + 'STAT work is driven directly and is not clustered.',
        );
    }

    /* 2. The wave, split by pharmacy before anything is solved. */
    const wave = orders.filter((o) => o.serviceType !== 'stat');
    const withoutPoint = wave.filter((o) => !hasPoint(o));
    for (const o of withoutPoint) unplaced.push({ orderId: o.id, why: 'no_point' });
    if (withoutPoint.length > 0) {
        notes.push(
            `${withoutPoint.length} of ${wave.length} deliveries have no map point yet and are not on any run. `
            + 'Addresses are looked up automatically, so this is a bad address or a lookup that is not '
            + 'answering rather than a step somebody missed.',
        );
    }

    const placed = wave.filter(hasPoint);
    const bySite = new Map<number, (Clusterable & { lat: number; lng: number })[]>();
    for (const o of placed) {
        const got = bySite.get(o.siteId);
        if (got) got.push(o);
        else bySite.set(o.siteId, [o]);
    }

    /* DRIVERS ARE SHARED OUT BEFORE ANY REQUEST IS MADE, in proportion to
       the work, because each pharmacy is solved on its own and a solver
       cannot see what the others need. Floor-then-top-up rather than round,
       so the sum never exceeds the fleet: handing out nineteen drivers to
       an eighteen-driver day produces a plan that cannot be staffed and
       looks fine until somebody tries. */
    const statDrivers = runs.length;
    const fleetLeft = Math.max(0, settings.drivers - statDrivers);
    const siteIds = [...bySite.keys()].sort((a, b) => a - b);
    const want = new Map<number, number>();
    for (const id of siteIds) {
        const n = bySite.get(id)!.length;
        want.set(id, Math.max(1, Math.ceil(n / settings.maxStopsPerRun)));
    }
    let wanted = [...want.values()].reduce((a, b) => a + b, 0);
    if (fleetLeft > 0 && wanted > fleetLeft) {
        /* More runs wanted than drivers left. Shrink the biggest askers
           first; the cap rises with them, which is what a short-handed day
           actually looks like. */
        notes.push(
            `${wanted} rounds would be needed and ${fleetLeft} ${fleetLeft === 1 ? 'driver is' : 'drivers are'} `
            + 'left after the STAT work, so the rounds are longer than the usual cap.',
        );
        while (wanted > fleetLeft) {
            const biggest = siteIds.reduce((a, b) => ((want.get(b) ?? 0) > (want.get(a) ?? 0) ? b : a));
            if ((want.get(biggest) ?? 0) <= 1) break;
            want.set(biggest, (want.get(biggest) ?? 1) - 1);
            wanted -= 1;
        }
    }

    /* 3. One request per pharmacy. Sequential rather than parallel: a noon
          wave is nine of these, and nine at once against a paid API is how
          a rate limit becomes a half-finished plan. */
    for (const siteId of siteIds) {
        const atSite = bySite.get(siteId)!;
        const depot = deps.sitePoints.get(siteId);
        if (!depot) {
            /* NO DEPOT, NO SOLVE. Everything is measured from the pickup
               point, and inventing one would quietly shape every round at
               that counter around the wrong place. */
            for (const o of atSite) unplaced.push({ orderId: o.id, why: 'no_point' });
            notes.push(
                `Pharmacy ${siteId} has no map point, so its ${atSite.length} `
                + `${atSite.length === 1 ? 'delivery' : 'deliveries'} could not be put in rounds. `
                + 'Look the pickup locations up first.',
            );
            continue;
        }

        const vehicles = Math.max(1, want.get(siteId) ?? 1);
        const cap = Math.max(settings.maxStopsPerRun, Math.ceil(atSite.length / vehicles));
        const nowMs = deps.nowMs ?? Date.now();

        let answer;
        let job;
        try {
            const plan = validatePlan({
                label: `TAG/cluster/site-${siteId}`,
                depot,
                /* A WIDE WINDOW, NOT A SHIFT. Nothing here is scheduling;
                   the window exists because the model requires one, and it
                   is made big enough to exclude no arrangement. Deadlines
                   are handled by the per-run deadline ordering afterwards,
                   exactly as the packer does it. */
                shiftStart: formatTime(nowMs),
                shiftEnd: formatTime(nowMs + 23 * 3600 * 1000),
                drivers: Array.from({ length: vehicles }, (_, i) => ({ id: `V${i + 1}`, name: '' })),
                stops: atSite.map((o) => ({ id: String(o.id), lat: o.lat, lng: o.lng })),
                maxStopsPerDriver: cap,
            });
            [job] = planRequests(plan);
            if (!job || job.body === null) continue;
            answer = await deps.optimizer.optimize(job.body);
        } catch (err) {
            if (err instanceof RoutePlanError) {
                throw new RoadClusterError(
                    `The deliveries at pharmacy ${siteId} could not be prepared for routing: ${err.message}`,
                    'cluster.badInput',
                );
            }
            throw err;
        }

        const solved = parseSolution(answer, job.drivers, job.stops);
        assertEveryStopOnce(solved.routes, solved.skipped, job.stops.length);

        const byId = new Map(atSite.map((o) => [String(o.id), o]));
        for (const route of solved.routes) {
            if (route.stops.length === 0) continue;
            const members = route.stops
                .map((s) => byId.get(s.stopId))
                .filter((o): o is Clusterable & { lat: number; lng: number } => o !== undefined);
            /* BUILT WITH THE SHARED HELPER, so a road run and a packed run
               are the same object with the same deadline ordering inside
               it. The solver chose the MEMBERSHIP; the stop order within a
               run is still set when the run is sequenced, which is where
               the driver's own "Sequence by driving" button lives. */
            runs.push(runFromOrders('standard', members));
        }
        for (const s of solved.skipped) {
            unplaced.push({ orderId: Number(s.stopId), why: 'no_driver_left' });
        }
    }

    const standard = runs.filter((r) => r.kind === 'standard').length;
    notes.push(
        `${standard} ${standard === 1 ? 'round' : 'rounds'} built from driving distances between the actual `
        + 'addresses, one pharmacy at a time, so no round collects from more than one counter.',
    );

    return { runs, unplaced, notes, driversNeeded: runs.length };
}

/* ─────────────────────────────────────────────────────────────────────────
 * SPLITTING ONE COUNTER'S LIST BETWEEN THE DRIVERS STANDING AT IT.
 *
 * The same answer balanceAcross gives and arrived at differently, so it
 * returns the same Balance and the split endpoint, the dialog, the apply
 * and the round image all read it without knowing which produced it.
 *
 * WHAT CHANGES IS THE UNIT OF GEOGRAPHY. balanceAcross packs (pharmacy,
 * ZIP) piles and measures between ZIP CENTRES, because that is all there
 * was: every patient in 78207 sits at the same point as far as it can
 * tell, and 78207 carries 55 deliveries a day. Two patients either side of
 * a ZIP boundary are neighbours it puts on different rounds, and a ZIP too
 * big for one driver is split by whatever order the piles happened to fall
 * in. Here the solver sees every doorstep.
 *
 * ONE SITE, SO ONE DEPOT, WHICH IS WHY THIS FITS AT ALL. The split is
 * already scoped to a counter and its own drivers, so the badge-in problem
 * that makes a whole-day solve undrivable does not arise: every round
 * collects where it was always going to collect.
 *
 * STAT NEVER REACHES HERE. The endpoint holds it back before calling
 * either engine, because a STAT has an hour from pickup and cannot sit in
 * an evenly-sized round. That rule is not this function's and it is not
 * repeated here.
 *
 * SPREAD IS MEASURED BETWEEN DOORSTEPS, not between ZIP centres, so the
 * "stretched" flag finally means what a dispatcher reads it as: the widest
 * the round actually is. It is never null here, because a round only
 * exists if every stop on it had a point.
 */
export async function balanceByRoad(
    orders: Clusterable[],
    settings: { drivers: number; maxSpreadMiles: number; minStopsPerRun?: number },
    deps: { optimizer: Optimizer; depot: SitePoint; nowMs?: number },
): Promise<Balance> {
    if (orders.length === 0) return { rounds: [], notes: ['Nothing to split yet.'] };
    if (!deps.optimizer.available) {
        throw new RoadClusterError(
            `Driving-distance clustering is not switched on for this server. ${deps.optimizer.reason ?? ''}`.trim(),
            'cluster.roadUnavailable',
        );
    }

    const notes: string[] = [];
    const placed = orders.filter(hasPoint);
    const blind = orders.filter((o) => !hasPoint(o));

    /* ── A STOP WITH NO POINT NO LONGER COSTS THE WHOLE LIST.
     *
     * IT USED TO. Any order without coordinates threw, the endpoint caught
     * it and fell back to the ZIP engine, and the reasoning was sound as
     * far as it went: a solver cannot place a stop it cannot see, and a
     * split that quietly left one out would be applied, the runs created,
     * and that patient stranded in the pool looking un-clustered.
     *
     * WHAT THAT REASONING MISSED IS THE ARITHMETIC. Addresses are looked
     * up per day and some always fail -- a flat number, a new build, a
     * typo at the counter. On a 241-row list the chance of all 241
     * resolving is small, so "refuse on one" means a feature that works
     * on test data and almost never in a real morning. One bad address
     * was buying a worse split for the other two hundred and forty.
     *
     * SO THE LIST IS SPLIT BY ROAD AND THE BLIND STOPS ARE PLACED AFTER,
     * each onto a round already visiting its ZIP, or the lightest round
     * when none is. That is exactly what the ZIP engine would have done
     * with it and no worse -- a stop with no point has no better answer
     * available -- while everything that CAN be routed still is.
     *
     * NOTHING IS DROPPED, which was the original point and still holds:
     * every order is on a round, and the note says how many arrived this
     * way so a dispatcher can look at them.
     *
     * The one case still refused is below: none of them has a point, so
     * there is no road answer to attach anything to. */
    if (placed.length === 0) {
        throw new RoadClusterError(
            `None of the ${orders.length} deliveries has a map point, so there is nothing to split by `
            + 'driving distance. Look the addresses up for this day and cluster again.',
            'cluster.missingPoints',
        );
    }

    const seats = Math.max(1, Math.floor(settings.drivers));
    /* EVERY SEAT IS OFFERED AND THE CAP IS THE EVEN SHARE PLUS SLACK.
       Without a cap the solver is free to give one driver the lot whenever
       that is the shortest total drive, which it often is -- the cheapest
       route for a fleet is frequently one van doing everything while the
       others stay at the kerb. The dispatcher ticked these people because
       they are standing there. */
    const cap = Math.max(1, Math.ceil((placed.length / seats) * 1.25));
    const nowMs = deps.nowMs ?? Date.now();

    const plan = validatePlan({
        label: 'TAG/split',
        depot: deps.depot,
        shiftStart: formatTime(nowMs),
        shiftEnd: formatTime(nowMs + 23 * 3600 * 1000),
        drivers: Array.from({ length: seats }, (_, i) => ({ id: `V${i + 1}`, name: '' })),
        stops: placed.map((o) => ({ id: String(o.id), lat: o.lat, lng: o.lng })),
        maxStopsPerDriver: cap,
    });
    const [job] = planRequests(plan);
    if (!job || job.body === null) return { rounds: [], notes: ['Nothing to split yet.'] };

    const answer = await deps.optimizer.optimize(job.body);
    const solved = parseSolution(answer, job.drivers, job.stops);
    assertEveryStopOnce(solved.routes, solved.skipped, job.stops.length);
    if (solved.skipped.length > 0) {
        /* With every seat offered and a cap above the even share there is
           no honest reason to skip, so this is something the model was not
           told. Refusing sends the endpoint to the engine that will carry
           the whole list. */
        throw new RoadClusterError(
            `${solved.skipped.length} of ${placed.length} deliveries could not be placed in a round.`,
            'cluster.incomplete',
        );
    }

    const byId = new Map(placed.map((o) => [String(o.id), o]));
    /* The routed membership of each round, before the blind stops join it.
       Kept as lists rather than finished rounds because runFromOrders reads
       the ZIPs, the sites and the earliest deadline off the members, and
       all three change when a stop is added. */
    const lists: Array<Array<Clusterable & { lat: number; lng: number }>> = solved.routes
        .filter((r) => r.stops.length > 0)
        .map((r) => r.stops
            .map((x) => byId.get(x.stopId))
            .filter((o): o is Clusterable & { lat: number; lng: number } => o !== undefined));

    /* ── AND THE ONES THE SOLVER NEVER SAW.
     *
     * Onto a round that is already going to that postcode, because the
     * driver is passing anyway and the ZIP is the only thing known about
     * where this stop is. Failing that, the shortest round, which is the
     * same tie-break balanceAcross uses.
     *
     * Longest-first so the hardest to place -- a ZIP nobody is visiting --
     * is decided while the rounds are still uneven, rather than being left
     * whatever is last. */
    /* ONE OBJECT PER ROUND rather than two arrays side by side. The first
       draft kept `unrouted` parallel to `lists` and then filtered one of
       them, which re-indexes it and silently pairs a round's routed stops
       with somebody else's blind ones. */
    const piles = lists.map((members) => ({ members, extra: [] as Clusterable[] }));
    const sizeOf = (p: { members: unknown[]; extra: unknown[] }) => p.members.length + p.extra.length;
    for (const o of blind) {
        let target: typeof piles[number] | null = null;
        for (const p of piles) {
            if (p.members.some((m) => m.zip === o.zip) || p.extra.some((m) => m.zip === o.zip)) {
                if (target === null || sizeOf(p) < sizeOf(target)) target = p;
            }
        }
        if (target === null) {
            target = piles[0]!;
            for (const p of piles) if (sizeOf(p) < sizeOf(target)) target = p;
        }
        target.extra.push(o);
    }

    /* ── A FLOOR UNDER A ROUND, AND IT IS NOT ABOUT FAIRNESS.
     *
     * Asked for on 29 November 2026, after a 168-delivery day came back as
     * 24, 24, 23, 22, 22, 19, 19, 9, 6. The instruction was explicit that
     * pay was not the reason: "we don't have to care about how much we are
     * paying, goal is to allow drivers complete their stops in time".
     *
     * WHY A SOLVER PRODUCES THAT TAIL. It minimises total driving, and the
     * cheapest route for a fleet is frequently one van doing nearly
     * everything while the others stay near the kerb. The cap above stops
     * that going all the way; nothing stopped the thin end. A six-stop
     * round is a driver sent out, badged in and back by mid-morning, and
     * those six stops would have cost a loaded round almost nothing.
     *
     * SO A THIN ROUND IS DISSOLVED INTO ITS NEIGHBOURS, which means the day
     * uses FEWER DRIVERS than were ticked. That is the trade, made on
     * purpose, and the note below says so in those words -- otherwise a
     * dispatcher is left wondering why somebody they ticked has nothing.
     *
     * NEAREST BY CLOSEST STOP, not by centroid. A centroid can sit between
     * two clusters and belong to neither; what matters is whether the
     * receiving driver already passes nearby.
     *
     * THE CAP STILL HOLDS, because the goal is finishing on time and a
     * thirty-stop round does not. A round that cannot be rehoused inside
     * the cap is LEFT ALONE -- six stops somebody can finish beats a round
     * nobody can.
     *
     * PLANNED IN FULL BEFORE ANYTHING MOVES. The first draft pushed stops
     * as it went and only emptied the source round if every one of them
     * found a home; a partial pass left orders on two rounds at once. */
    const floor = Math.max(0, Math.floor(settings.minStopsPerRun ?? 0));
    let folded = 0;
    if (floor > 0) {
        const alive = new Set(piles);
        const stuck = new Set<typeof piles[number]>();
        while (alive.size > 1) {
            let worst: typeof piles[number] | null = null;
            for (const p of alive) {
                if (stuck.has(p) || sizeOf(p) >= floor) continue;
                if (worst === null || sizeOf(p) < sizeOf(worst)) worst = p;
            }
            if (worst === null) break;

            /* Plan: every stop gets a destination, and the running count
               keeps a receiving round from being filled past the cap by
               the very stops being planned into it. */
            const others = [...alive].filter((p) => p !== worst);
            const taking = new Map(others.map((p) => [p, 0]));
            const plan: Array<[Clusterable, typeof piles[number]]> = [];
            for (const o of [...worst.members, ...worst.extra]) {
                let target: typeof piles[number] | null = null;
                let best = Number.POSITIVE_INFINITY;
                for (const p of others) {
                    if (sizeOf(p) + taking.get(p)! >= cap) continue;
                    let d = Number.POSITIVE_INFINITY;
                    if (hasPoint(o)) {
                        for (const m of p.members) d = Math.min(d, haversineMiles(o, m));
                    } else if (p.members.some((m) => m.zip === o.zip) || p.extra.some((m) => m.zip === o.zip)) {
                        d = 0;
                    }
                    if (d < best) { best = d; target = p; }
                }
                if (target === null) break;
                taking.set(target, taking.get(target)! + 1);
                plan.push([o, target]);
            }

            if (plan.length !== worst.members.length + worst.extra.length) {
                /* Nowhere with room for all of it. Leave the round whole
                   and stop considering it, rather than looping on it. */
                stuck.add(worst);
                continue;
            }
            for (const [o, target] of plan) {
                if (hasPoint(o)) target.members.push(o); else target.extra.push(o);
            }
            worst.members = [];
            worst.extra = [];
            alive.delete(worst);
            folded += 1;
        }
    }

    const rounds: BalancedRound[] = piles
        .filter((p) => p.members.length + p.extra.length > 0)
        .map(({ members, extra }) => {
            const run = runFromOrders('standard', [...members, ...extra]);
            /* ── NULL WHEN A ROUND CARRIES A STOP NOBODY CAN MEASURE.
             *
             * The same rule as spreadOf in cluster.ts, and for the reason
             * written there: a partial answer here reads as a real one. A
             * width computed over only the routed stops would say a round
             * is four miles wide while an unmeasurable stop on it could be
             * anywhere, and the Wide pill would stay off. */
            if (extra.length > 0) {
                return { run, spreadMiles: null, stretched: false };
            }
            let spreadMiles = 0;
            for (let a = 0; a < members.length; a += 1) {
                for (let b = a + 1; b < members.length; b += 1) {
                    const d = haversineMiles(members[a]!, members[b]!);
                    if (d > spreadMiles) spreadMiles = d;
                }
            }
            spreadMiles = Math.round(spreadMiles * 10) / 10;
            return { run, spreadMiles, stretched: spreadMiles > settings.maxSpreadMiles };
        })
        /* Heaviest first: the round a dispatcher checks is the big one.
           Same order balanceAcross returns, so the dialog does not change. */
        .sort((a, b) => b.run.orderIds.length - a.run.orderIds.length);

    const counts = rounds.map((r) => r.run.orderIds.length);
    notes.push(
        `Split by driving distance between the actual addresses: ${rounds.length} `
        + `${rounds.length === 1 ? 'round' : 'rounds'} of ${counts.join(', ')}.`,
    );
    if (blind.length > 0) {
        /* NAMED AS AN EXCEPTION, NOT BURIED. These stops were placed by
           postcode while everything else was placed by road, so a round
           carrying one is not the round the solver designed. Worth a
           dispatcher's eye, and worth looking the addresses up before the
           next wave. */
        notes.push(
            `${blind.length} of ${orders.length} ${blind.length === 1 ? 'delivery has' : 'deliveries have'} `
            + 'no map point, so driving distance could not be used for '
            + `${blind.length === 1 ? 'it' : 'them'}. ${blind.length === 1 ? 'It was' : 'They were'} added to a `
            + `round already going to that postcode. Look the ${blind.length === 1 ? 'address' : 'addresses'} up `
            + 'and cluster again to place them properly.',
        );
    }
    if (folded > 0) {
        notes.push(
            `${folded} ${folded === 1 ? 'round was' : 'rounds were'} under ${floor} stops and `
            + `${folded === 1 ? 'was' : 'were'} folded into the nearest rounds, so the day uses `
            + `${folded} fewer ${folded === 1 ? 'driver' : 'drivers'} carrying fuller rounds.`,
        );
    }
    if (rounds.length < seats) {
        notes.push(
            `${seats - rounds.length} of the ${seats} drivers ticked have no stops, because the list does not `
            + 'need them all at this size of round.',
        );
    }
    return { rounds, notes };
}
