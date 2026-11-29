/* Proposing the order a courier should drive a run in.
 *
 * Pure: points and deadlines in, an order of stops out. No database.
 *
 * Two strategies, because the good one is not available yet:
 *
 *   nearest   Nearest-neighbour from the origin pharmacy, which is what the
 *             dispatch strategy describes and what the backlog asks for. It
 *             needs coordinates on every stop, and ticket 1.9 has not
 *             supplied them: nothing here invents one. Ask for it without
 *             coordinates and it refuses rather than guessing.
 *
 *   due       Strictly by deadline. Available today, and safe in the sense
 *             that it cannot strand a package past its window, but it takes
 *             no account of geography and will zig-zag across Bexar County.
 *
 * Neither is optimal routing, and the plan says so: full optimisation is
 * deferred past go-live. The honest framing for a dispatcher is that this is
 * a starting point they then adjust, which is why the endpoint applies a
 * proposal rather than locking it.
 *
 * A caveat worth repeating where someone will read it: plain
 * nearest-neighbour ignores deadlines entirely. It can put a STAT with
 * twenty minutes left at the end of a loop because it happens to be the
 * furthest point. The board shows the minutes-to-due badges after a
 * proposal is applied precisely so that is visible.
 */

export interface Point {
    lat: number;
    lng: number;
}

export interface SequenceStop {
    orderId: number;
    lat: number | null;
    lng: number | null;
    /** ISO timestamp, or null when the order has no deadline. */
    dueAt: string | null;
    /** Tie-break so the result is stable rather than dependent on row order. */
    zip: string;
}

export type SequenceStrategy = 'nearest' | 'due' | 'road' | 'outward';

export interface SequenceResult {
    strategy: SequenceStrategy;
    orderIds: number[];
    /** Straight-line miles, only meaningful for the nearest strategy. */
    estimatedMiles: number | null;
    notes: string[];
}

export class SequencingError extends Error {
    constructor(message: string, readonly code: string, readonly detail?: unknown) {
        super(message);
        this.name = 'SequencingError';
    }
}

import {
    validatePlan, planRequests, parseSolution, assertEveryStopOnce, formatTime,
    type OptimizeToursBody,
} from '../../core/routing/route-plan';

const EARTH_MILES = 3958.7613;
const toRad = (deg: number) => (deg * Math.PI) / 180;

/**
 * Great-circle distance in miles.
 *
 * Straight-line, not driving distance. It is the right tool for ordering
 * stops relative to each other and the wrong one for billing: the contract
 * bills one-way LOADED miles, which is a road distance, and that comes from
 * the road distance in ticket 1.9. Nothing here should ever reach an
 * invoice.
 */
export function haversineMiles(a: Point, b: Point): number {
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

const hasPoint = (s: SequenceStop): s is SequenceStop & Point =>
    typeof s.lat === 'number' && typeof s.lng === 'number';

/** Deadline ascending; stops with no deadline go last. Stable on zip then id. */
export function byDue(stops: readonly SequenceStop[]): number[] {
    return [...stops]
        .sort((a, b) => {
            const at = a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
            const bt = b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY;
            if (at !== bt) return at - bt;
            if (a.zip !== b.zip) return a.zip < b.zip ? -1 : 1;
            return a.orderId - b.orderId;
        })
        .map((s) => s.orderId);
}

/**
 * Nearest-neighbour from the origin.
 *
 * Greedy: from where you are, go to the closest stop you have not visited.
 * Ties break on the lower order id so the same input always gives the same
 * output, which matters because a dispatcher who re-runs this and sees a
 * different answer stops trusting it.
 */
export function nearestNeighbour(origin: Point, stops: readonly (SequenceStop & Point)[]): { orderIds: number[]; miles: number } {
    const remaining = [...stops];
    const orderIds: number[] = [];
    let at: Point = origin;
    let miles = 0;

    while (remaining.length > 0) {
        let bestIndex = 0;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (let i = 0; i < remaining.length; i += 1) {
            const candidate = remaining[i]!;
            const d = haversineMiles(at, candidate);
            if (d < bestDistance || (d === bestDistance && candidate.orderId < remaining[bestIndex]!.orderId)) {
                bestDistance = d;
                bestIndex = i;
            }
        }
        const next = remaining.splice(bestIndex, 1)[0]!;
        orderIds.push(next.orderId);
        miles += bestDistance;
        at = next;
    }

    return { orderIds, miles: Math.round(miles * 10) / 10 };
}

/**
 * Propose an order for a run's stops.
 *
 * `nearest` is refused, not degraded, when a stop has no coordinates. A
 * silently partial route is worse than none: the dispatcher would believe
 * the run was sequenced geographically when some of it was not.
 */
export function sequenceStops(
    stops: readonly SequenceStop[],
    origin: Point | null,
    strategy: SequenceStrategy,
): SequenceResult {
    const notes: string[] = [];

    if (strategy === 'due') {
        notes.push('Ordered by deadline. This does not take account of geography and may cross the city between stops.');
        return { strategy, orderIds: byDue(stops), estimatedMiles: null, notes };
    }

    /* These two messages are read by a dispatcher in a banner on the board,
     * so they say what happened and what to do instead. The endpoint to call
     * and the ticket it belongs to are engineering's business and live in the
     * code beside the `code` a developer would grep for: telling somebody
     * mid-shift to POST to a URL is not an instruction they can follow.
     *
     * noOrigin is ticket 1.4, the pharmacy address lookup, reachable from
     * Pickup locations.
     *
     * missingCoordinates SAID SOMETHING THAT IS NO LONGER TRUE, in a banner
     * a dispatcher reads. It read "delivery addresses are deliberately never
     * sent to an address lookup service, so this will not change" -- correct
     * when it was written, because no agreement covered patient addresses
     * and ticket 1.9 really was never going to be done. A business associate
     * agreement landed on 20 November and the clusterer now looks the
     * addresses up itself before it sequences, so a round in deadline order
     * is a FAULT to chase rather than the permanent state of the world.
     * Telling dispatch it will not change teaches them to stop reading the
     * banner, which is the expensive half of being wrong here. */
    if (origin === null) {
        throw new SequencingError(
            'The pharmacy addresses have not been looked up yet, so there is no point to measure a route from. '
            + 'Order by deadline instead, or ask an administrator to run the address lookup.',
            'sequencing.noOrigin',
        );
    }
    const missing = stops.filter((s) => !hasPoint(s)).map((s) => s.orderId);
    if (missing.length > 0) {
        throw new SequencingError(
            `${missing.length} of ${stops.length} stops could not be placed on the map, so this round is in `
            + 'deadline order rather than driving order. The addresses are looked up automatically, so this is '
            + 'a bad address or an address lookup that is not answering. Check those deliveries, or ask an '
            + 'administrator.',
            'sequencing.missingCoordinates',
            { orderIds: missing },
        );
    }

    /* ── OUT TO THE FAR END FIRST, THEN WORK HOME.
     *
     * Asked for on 29 November 2026, after a 168-delivery day produced
     * rounds reaching Boerne and Bulverde: "the drivers given distant
     * zip/zones from the pharmacy as their first stop, so drivers don't
     * have to drive in circle ... drive far 1 time and deliver all items
     * in that zip/zone".
     *
     * WHAT NEAREST DOES WRONG ON A WIDE ROUND. Starting at the depot and
     * always stepping to the closest unvisited stop works outward in rings:
     * the near stops go first and the far cluster is left for the end of
     * the shift. Two things follow, and the second is the expensive one.
     * The driver finishes forty miles from base. And the stops most at risk
     * of missing their deadline -- the ones an hour's driving away -- are
     * the ones attempted last, when the day has already slipped.
     *
     * OUTWARD STARTS AT THE FURTHEST STOP and then walks nearest-neighbour
     * from there, which naturally clears that far cluster before drifting
     * back toward the pharmacy. One long drive at the start instead of one
     * at the end, the distant postcode delivered in a single visit, and the
     * round finishing near home.
     *
     * IT IS NOT SHORTER, AND THAT IS NOT THE POINT. On a tight round the
     * two produce nearly the same distance and it does not matter; on a
     * wide one this can be slightly longer in miles and still be the better
     * day's work, because what runs out is time, not road.
     *
     * STILL NO DEADLINES IN IT, same as nearest. Starting far is a
     * reasonable PROXY for urgency and is not a substitute for reading the
     * badges, which is why the note below says so in the same words. */
    const placed = stops.filter(hasPoint);
    if (strategy === 'outward' && placed.length > 1) {
        let furthest = placed[0]!;
        for (const s of placed) {
            const d = haversineMiles(origin, s);
            if (d > haversineMiles(origin, furthest)
                || (d === haversineMiles(origin, furthest) && s.orderId < furthest.orderId)) {
                furthest = s;
            }
        }
        const rest = placed.filter((s) => s.orderId !== furthest.orderId);
        const onward = nearestNeighbour(furthest, rest);
        const out = Math.round(haversineMiles(origin, furthest) * 10) / 10;
        notes.push(
            'Furthest stop first, then nearest-neighbour back toward the pharmacy, in straight-line miles. '
            + 'One long drive at the start rather than at the end.',
        );
        notes.push('It takes no account of deadlines: check the time-remaining badges before starting the run.');
        return {
            strategy,
            orderIds: [furthest.orderId, ...onward.orderIds],
            estimatedMiles: Math.round((out + onward.miles) * 10) / 10,
            notes,
        };
    }

    const { orderIds, miles } = nearestNeighbour(origin, placed);
    notes.push('Nearest-neighbour from the pickup site, in straight-line miles. It is a starting point, not an optimal route.');
    notes.push('It takes no account of deadlines: check the time-remaining badges before starting the run.');
    return { strategy, orderIds, estimatedMiles: miles, notes };
}

/* ────────────────────────────────── driving order, from Google
 *
 * WHAT THIS BUYS OVER `nearest`, WHICH IS ALREADY QUITE GOOD.
 *
 * nearestNeighbour measures straight lines and then walks greedily to the
 * closest unvisited stop. Both halves are wrong in the same direction in a
 * city: the straight line ignores the river, the highway and the one-way
 * system, and the greedy walk paints itself into a corner and drives back
 * across everything it has done. Google measures road distance and solves
 * the ordering rather than walking it.
 *
 * IT STILL IGNORES DEADLINES, exactly as `nearest` does, and the note says
 * so in the same words. NO PER-STOP TIME WINDOW IS SENT -- a run being
 * resequenced mid-shift routinely holds a stop whose deadline has already
 * gone, and a window in the past is refused by Google outright. Deadline
 * order is a strategy of its own for the dispatcher who needs it; this one
 * answers "what is the shortest drive", and mixing them would give an
 * answer to neither.
 */
export async function sequenceByRoad(
    stops: readonly SequenceStop[],
    origin: Point | null,
    optimizer: { available: boolean; reason: string | null; optimize: (body: OptimizeToursBody) => Promise<unknown> },
    opts: { nowMs?: number } = {},
): Promise<SequenceResult> {
    if (!optimizer.available) {
        throw new SequencingError(
            'Driving-order routing is not switched on for this deployment, so this round was not reordered. '
            + 'Use nearest or deadline order instead.',
            'sequencing.roadUnavailable',
            { reason: optimizer.reason },
        );
    }
    /* THE SAME TWO REFUSALS AS `nearest`, IN THE SAME WORDS AND WITH THE
       SAME CODES. A dispatcher switching strategy must not get a different
       explanation of the same missing data, and the board already knows how
       to render these two. */
    if (origin === null) {
        throw new SequencingError(
            'The pharmacy addresses have not been looked up yet, so there is no point to measure a route from. '
            + 'Order by deadline instead, or ask an administrator to run the address lookup.',
            'sequencing.noOrigin',
        );
    }
    const missing = stops.filter((s) => !hasPoint(s)).map((s) => s.orderId);
    if (missing.length > 0) {
        throw new SequencingError(
            `${missing.length} of ${stops.length} stops could not be placed on the map, so this round is in `
            + 'deadline order rather than driving order. The addresses are looked up automatically, so this is '
            + 'a bad address or an address lookup that is not answering. Check those deliveries, or ask an '
            + 'administrator.',
            'sequencing.missingCoordinates',
            { orderIds: missing },
        );
    }

    const placed = stops.filter(hasPoint);
    /* A WIDE WINDOW, NOT A REAL SHIFT. Google needs a global start and end
       to exist; nothing here is scheduling, so it is simply made big enough
       that no ordering is excluded by it. */
    const nowMs = opts.nowMs ?? Date.now();
    const plan = validatePlan({
        label: 'TAG/resequence',
        depot: origin,
        shiftStart: formatTime(nowMs),
        shiftEnd: formatTime(nowMs + 23 * 3600 * 1000),
        drivers: [{ id: 'RUN', name: '' }],
        /* Ids are the TAG order ids as strings, and nothing else goes. */
        stops: placed.map((s) => ({ id: String(s.orderId), lat: s.lat, lng: s.lng, driverId: 'RUN' })),
    });
    const [job] = planRequests(plan);
    if (!job || job.body === null) {
        throw new SequencingError('There was nothing to route.', 'sequencing.empty');
    }

    const answer = await optimizer.optimize(job.body);
    const { routes, skipped } = parseSolution(answer, job.drivers, job.stops);
    assertEveryStopOnce(routes, skipped, job.stops.length);

    const route = routes[0];
    if (!route || skipped.length > 0) {
        /* A SKIPPED STOP HERE IS NOT A ROUTE WITH A HOLE IN IT. With one
           vehicle, no capacity and no windows there is no legitimate reason
           to skip, so this is Google telling us something we did not model.
           Refusing sends the dispatcher to a strategy that works instead of
           handing them a round missing a patient. */
        throw new SequencingError(
            `Google could not place ${skipped.length} of ${placed.length} stops in a driving order. `
            + 'Use nearest or deadline order for this round.',
            'sequencing.roadIncomplete',
            { orderIds: skipped.map((x) => Number(x.stopId)) },
        );
    }

    const notes = [
        'Driving order from Google, measured on real roads rather than straight lines.',
        'It takes no account of deadlines: check the time-remaining badges before starting the run.',
    ];
    return {
        strategy: 'road',
        orderIds: route.stops.map((x) => Number(x.stopId)),
        estimatedMiles: route.distanceMiles,
        notes,
    };
}
