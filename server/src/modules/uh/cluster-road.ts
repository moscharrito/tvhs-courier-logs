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
} from './cluster';
import type { Optimizer } from '../../core/routing/google-route-optimization';
import {
    validatePlan, planRequests, parseSolution, assertEveryStopOnce, formatTime,
    RoutePlanError,
} from '../../core/routing/route-plan';

export interface SitePoint { lat: number; lng: number }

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
