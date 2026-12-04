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
 * SIX, LOWERED FROM TEN ON 29 NOVEMBER 2026 BECAUSE TEN WAS MEASURED AND
 * FOUND TOO BLUNT.
 *
 * Ten was a judgement: on the 168-delivery day this was built for, the
 * even share across nine ticked drivers was 18.7 and the thin rounds were
 * 9 and 6, so ten looked like it would clip a tail and nothing else.
 *
 * It clipped far more than a tail. Nine drivers became six, and because
 * the cap scales with the seat count -- ceil(stops / drivers * 1.25) -- the
 * rounds that remained grew with it. The longest came back at 35 stops and
 * SEVEN HOURS THIRTY-FIVE MINUTES against a measured thirteen minutes a
 * stop, which is past a shift before anything goes wrong. Removing a
 * six-stop round had created a seven-and-a-half-hour one.
 *
 * Six removes only what nobody would send a driver out for while leaving
 * the seat count close to what the dispatcher ticked, which is what keeps
 * the cap -- and therefore the longest day -- down.
 *
 * THE NUMBER TO WATCH WHEN CHANGING THIS IS THE HOURS COLUMN, not the
 * round count. The floor's whole purpose is finishing on time, and the
 * dialog now says in hours what each round costs.
 *
 * Override per request with ?minStopsPerRun=, and 0 turns it off, which is
 * how you compare a day both ways.
 */
export const DEFAULT_MIN_STOPS_PER_RUN = 6;

/**
 * How many times the split may be asked again with fewer drivers.
 *
 * Two, and the limit is a dispatcher's patience rather than a cost: each
 * attempt is a round trip to Google while somebody waits on a dialog, and
 * the whole request sits behind Cloudflare's hundred seconds. Two settles
 * any realistic day -- the second ask already knows how many rounds the
 * list could actually fill -- and whatever the last answer is, it is used.
 */
export const MAX_EXTRA_SOLVES = 2;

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

    const nowMs = deps.nowMs ?? Date.now();
    const byId = new Map(placed.map((o) => [String(o.id), o]));

    /** One solve, for a given number of drivers. Returns the membership of
     *  each non-empty round. */
    async function solveFor(seatCount: number): Promise<Array<Array<Clusterable & { lat: number; lng: number }>>> {
        /* ── EVERY SEAT IS OFFERED, AND THE CAP IS THE ONLY THING THAT
         *    MAKES THE SPLIT EVEN.
         *
         * Without a cap the solver gives one driver the lot whenever that
         * is the shortest total drive, which it often is: the cheapest
         * route for a fleet is frequently one van doing everything while
         * the others stay at the kerb. The dispatcher ticked these people
         * because they are standing there.
         *
         * NOTHING ELSE PULLS TOWARDS EVENNESS. The objective is distance
         * and distance alone; the solver has no reason to prefer 22/22/20
         * over 28/27/9 and will take whichever is shorter. So whatever the
         * cap is, the answer arrives sitting against it, and the last
         * round gets the remainder.
         *
         * WHICH IS WHY THE SLACK HAD TO GO, on 3 December 2026. The cap
         * was "even share x 1.25", held below the point where one fewer
         * vehicle could carry the lot. That fixed the empty seat and left
         * the imbalance untouched, because a quarter of slack is exactly
         * how lopsided the answer then came back. Five real lists that
         * morning: 28/27/9 across three drivers, 24/23/22/21/21/11 across
         * six, 18/18/17/15/6 across five, 21/21/21/14 across four,
         * 19/19/19/19/18/17/16/15/11 across nine. In four of the five the
         * heaviest round is the cap to the stop.
         *
         * SO THE CAP IS THE EVEN SHARE, with nothing added. ceil(stops /
         * seats) always seats the list -- that is what the ceiling is for
         * -- and it is the tightest cap that does, so it is the most even
         * split the solver can be asked for. The same five lists become
         * 22/22/20, 21/21/20/20/20/20, 15/15/15/15/14, 20/19/19/19 and
         * nine rounds of 17.
         *
         * PROXIMITY IS NOT TRADED AWAY BY THIS. The solver still minimises
         * driving and still sees every doorstep; it is choosing the
         * shortest set of routes it can from a smaller field of legal
         * answers. Rounds get a little longer, which is the price of a
         * driver not going home three hours early while another is still
         * out.
         *
         * `fillsEverySeat` is gone with the slack rather than kept beside
         * it. It existed to force the cap below the level at which a seat
         * could be left empty, and the even share is at or below that
         * level by construction whenever the list can fill the seats at
         * all -- so keeping it would be a second name for a weaker version
         * of this rule. */
        const evenShare = Math.max(1, Math.ceil(placed.length / seatCount));

        /** One solve at a stated cap. Separated so the relief attempt
         *  below is the same request with one number changed. */
        const attempt = async (perDriver: number) => {
            const plan = validatePlan({
                label: 'TAG/split',
                depot: deps.depot,
                shiftStart: formatTime(nowMs),
                shiftEnd: formatTime(nowMs + 23 * 3600 * 1000),
                drivers: Array.from({ length: seatCount }, (_, i) => ({ id: `V${i + 1}`, name: '' })),
                stops: placed.map((o) => ({ id: String(o.id), lat: o.lat, lng: o.lng })),
                maxStopsPerDriver: perDriver,
            });
            const [job] = planRequests(plan);
            if (!job || job.body === null) return null;
            const answer = await deps.optimizer.optimize(job.body);
            const solved = parseSolution(answer, job.drivers, job.stops);
            assertEveryStopOnce(solved.routes, solved.skipped, job.stops.length);
            return solved;
        };

        let solved = await attempt(evenShare);
        if (solved === null) return [];

        /* ── AND IF THE TIGHT CAP TURNS OUT TO BE TOO TIGHT, LOOSEN ONCE.
         *
         * By counting, the even share always fits. A skip therefore means
         * some other constraint bit -- a stop the model could not reach
         * inside the shift, most likely -- and the old quarter of slack is
         * the cap that was known to work. One extra request, only on the
         * path that would otherwise have thrown the whole list back to the
         * ZIP engine, which is a far worse answer than a slightly uneven
         * road one.
         *
         * Still refused if that does not place everything either: a split
         * that silently drops a patient would be applied, the runs made,
         * and nobody told. */
        if (solved.skipped.length > 0) {
            const relief = Math.max(evenShare + 1, Math.ceil(evenShare * 1.25));
            const second = await attempt(relief);
            if (second !== null) solved = second;
        }
        if (solved.skipped.length > 0) {
            throw new RoadClusterError(
                `${solved.skipped.length} of ${placed.length} deliveries could not be placed in a round.`,
                'cluster.incomplete',
            );
        }
        return solved.routes
            .filter((r) => r.stops.length > 0)
            .map((r) => r.stops
                .map((x) => byId.get(x.stopId))
                .filter((o): o is Clusterable & { lat: number; lng: number } => o !== undefined));
    }

    const seats = Math.max(1, Math.floor(settings.drivers));
    const floor = Math.max(0, Math.floor(settings.minStopsPerRun ?? 0));
    let asked = seats;
    let lists = await solveFor(asked);
    let resolved = 0;

    /* ── A THIN ROUND MEANS ASK FOR FEWER DRIVERS, NOT PATCH THE ANSWER.
     *
     * THE FIRST ATTEMPT AT THIS, ON 29 NOVEMBER 2026, DISSOLVED THE THIN
     * ROUND AND PUSHED ITS STOPS INTO WHATEVER HAD ROOM. It worked, in
     * that nine rounds became seven and nothing was lost, and it was much
     * worse: on a 168-delivery day total driving went from 172 miles to
     * 254, the worst single round from 53 miles to 88, and the rounds over
     * ten miles wide from three to four. One driver finished with nine
     * postcodes from Bulverde to the near south side.
     *
     * THE REASON IS WORTH KEEPING. Google had designed a NINE-way split.
     * Dissolving two of those rounds and filling the gaps in the other
     * seven produces a seven-way split that no solver would have chosen --
     * and because every remaining round was near its cap, "the nearest
     * round with room" was usually not near at all. A post-hoc patch
     * cannot re-think geography; it can only redistribute somebody else's.
     *
     * So the floor now changes the QUESTION instead of the answer: if the
     * split comes back with rounds too thin to be worth sending a driver
     * out for, ask again for the number of drivers the list can actually
     * fill. Seven vehicles produce a real seven-way split.
     *
     * BOUNDED AT TWO EXTRA SOLVES. Each one is a request to Google and a
     * dispatcher is waiting; two is enough to settle any realistic day,
     * and whatever the last answer is, it is used. A round still under the
     * floor after that is LEFT ALONE and said out loud -- a thin round
     * somebody can finish beats a wide one nobody can, which is the whole
     * point of the exercise. */
    while (floor > 0 && resolved < MAX_EXTRA_SOLVES) {
        const thin = lists.filter((l) => l.length < floor).length;
        if (thin === 0 || lists.length === 0) break;
        const viable = lists.length - thin;
        /* ── A SMALL DAY IS NOT A THIN TAIL, AND THE FLOOR IS ABOUT TAILS.
         *
         * When EVERY round comes back under the floor the list simply has
         * not got enough deliveries for the drivers ticked, and re-solving
         * drives that to one round carrying the lot. An earlier version did
         * exactly that: ten stops across two ticked drivers collapsed onto
         * one. Nobody asked for that, it is not what "a round worth sending
         * somebody out for" means, and the dispatcher ticked two people
         * knowing how small the day was.
         *
         * So the re-solve needs something to aim at: at least one round
         * that was already worth driving. */
        if (viable === 0) break;
        /* Never more rounds than the list can fill at the floor. */
        const fillable = Math.max(1, Math.floor(placed.length / floor));
        /* ── AND NEVER FEWER DRIVERS THAN THE LIST CAN ACTUALLY FILL.
         *
         * 30 November 2026. Six drivers were ticked, four rounds came
         * back, and this loop is where the other two went. Google returned
         * a lopsided six-way split with a thin round or two in it, and the
         * old code took `viable` -- the number of rounds that happened not
         * to be thin -- as the number of drivers to ask for next. Two thin
         * rounds therefore cost two drivers, on a day of 117 stops where
         * every one of the six could have had nineteen.
         *
         * `viable` answers "how many rounds did the solver choose to
         * fill", which is a fact about one answer. The question here is
         * "how many rounds can this list support", which is a fact about
         * the list: floor(stops / floor). When that is at least the number
         * asked for, a thin round is the solver failing to balance, and
         * the remedy is a tighter cap in solveFor -- not standing a driver
         * down.
         *
         * So the loop now only runs when the list genuinely cannot fill
         * the seats, which is what the paragraph above always said it was
         * for. */
        if (fillable >= asked) break;
        const next = Math.max(1, Math.min(asked - 1, fillable));
        if (next >= asked) break;
        asked = next;
        // eslint-disable-next-line no-await-in-loop
        lists = await solveFor(asked);
        resolved += 1;
    }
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

    /* ── THE FOLDING THAT USED TO BE HERE IS GONE, AND THE REASON IS
     * WORTH MORE THAN THE CODE WAS.
     *
     * It dissolved any round under the floor and pushed its stops into
     * whatever had room. It worked, in the sense that nine rounds became
     * seven and nothing was lost. It was also much worse: on the
     * 168-delivery day it was built for, total driving went from 172 miles
     * to 254, the worst single round from 53 to 88, and the rounds over
     * ten miles wide from three to four. One driver ended up with nine
     * postcodes from Bulverde to the near south side.
     *
     * Google had designed a NINE-way split. Dissolving two of those rounds
     * and filling gaps in the other seven produces a seven-way split that
     * no solver would have chosen -- and with every remaining round near
     * its cap, "the nearest round with room" was usually not near at all.
     * A post-hoc patch cannot re-think geography, only redistribute
     * somebody else's.
     *
     * The floor changes the QUESTION now instead of the answer: see the
     * re-solve loop above. This note stays because "just fold the thin
     * round into its neighbour" is the obvious idea and will be had again.
     */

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
    if (resolved > 0) {
        /* SAY THAT THE QUESTION CHANGED, not just that the answer is small.
           A dispatcher who ticked nine people and got seven rounds should
           be told the list was re-split for seven rather than left to
           wonder which two were dropped and why. */
        notes.push(
            `Asked again for ${asked} ${asked === 1 ? 'driver' : 'drivers'} rather than ${seats}: `
            + `the first split left ${asked === 1 ? 'rounds' : 'a round'} under ${floor} stops, which is `
            + 'not worth sending somebody out for. Fewer drivers, fuller rounds, and the split is '
            + 'designed for that number rather than patched down to it.',
        );
    }
    const stillThin = rounds.filter((r) => r.run.orderIds.length < floor).length;
    if (floor > 0 && stillThin > 0) {
        /* LEFT ALONE ON PURPOSE. A thin round somebody can finish beats a
           wide one nobody can, and the alternative -- redistributing it --
           is what this release removed. */
        notes.push(
            `${stillThin} ${stillThin === 1 ? 'round is' : 'rounds are'} still under ${floor} stops. `
            + 'Those stops are where the deliveries are; spreading them over the other rounds would '
            + 'make somebody drive further than they can finish.',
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
