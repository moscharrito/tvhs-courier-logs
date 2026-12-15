/* Turning the noon wave into routes somebody can drive.
 *
 * Ticket 7.9.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PROBLEM, IN THE CONTRACT'S OWN NUMBERS.
 *
 * Nine pharmacies release their lists by noon. An average day is 937
 * deliveries and a Tuesday is 1,417 (docs/volume-2026-h1.md). Until now the
 * dispatch board put all of them in one unassigned pool and a dispatcher
 * moved them onto runs one at a time. That is not a noon wave, it is an
 * afternoon of clicking, and docs/dispatch-strategy-reference.md says as
 * much: "bulk import and bulk assignment come before any per-order screen
 * polish".
 *
 * This module does the deciding. It takes a day's orders and says which ones
 * belong together. It touches no database and no network, which is the whole
 * reason it is testable against a Tuesday.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY ZIP AND NOT COORDINATES.
 *
 * Because there are no coordinates and there are not going to be any before
 * go-live. `orders.lat` and `orders.lng` exist and stay null: a patient's
 * delivery address is protected health information, Google Maps Platform is
 * not covered by Google's BAA, and core/geo/provider.ts refuses in code to
 * send one anywhere it is not scoped for. AWS Location Service is the
 * intended answer and it is ticket 0.10's decision to make, not this one's.
 *
 * So the geography available here is the destination ZIP, and that turns out
 * to be enough to be useful. 185 ZIPs carry the contract, but 13 of them
 * carry half the deliveries and 29 carry 80 percent. The busiest four --
 * 78207 at 55 a day, 78228 at 52, 78237 at 52, 78223 at 49 -- are each more
 * than a driver's morning on their own. A ZIP is a contiguous postal area,
 * it is already on every order, and it is already the unit Addendum 2 clause
 * 2 prices by. Grouping by it is coarse and it is real, which beats precise
 * and invented.
 *
 * NO ADJACENCY TABLE, AND THAT IS DELIBERATE. The obvious next move is "and
 * then merge neighbouring ZIPs", which needs to know which ZIPs touch. We do
 * not have that and nothing in the repo does. Guessing it from the numbers
 * -- 78207 must be next to 78208 -- is wrong often enough to route a driver
 * across the county, and a wrong answer delivered confidently is worse here
 * than a coarse one. What we do have is `orders.zone`, the ZIP's distance
 * band from the pickup site, and two ZIPs in the same zone off the same
 * pharmacy really are both within that band of it. That is the proximity
 * signal this uses. When ticket 0.10 lands a HIPAA-eligible geocoder, real
 * adjacency slots in behind the same function signature.
 *
 * The unit packed is the (pharmacy, ZIP) pair rather than the ZIP, because a
 * busy ZIP is served by more than one counter and a run that collects from
 * four of them spends its morning being badged in.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * STAT COMES OUT FIRST, BEFORE ANY OF THAT.
 *
 * A STAT carries two deadlines and both bind: two hours overall from the
 * request, and one hour from pickup. A STAT dropped into a forty-stop loop
 * breaches the inner clock on the way to the eleventh stop, and it does so
 * invisibly, because the run as a whole still looks like it is running to
 * time. So STATs are pulled out before anything is packed and come back as
 * their own short runs. This is the one rule here that is about the contract
 * rather than about efficiency, and it is why it runs first.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT REFUSES TO PRETEND THE DAY FITS.
 *
 * Eighteen drivers at forty stops each is 720 stops. An average day is 937.
 * The arithmetic does not close on most days and it is not this module's job
 * to hide that: when there are more orders than the fleet can carry, the
 * orders that did not fit come back in `unplaced` with a reason, and the
 * proposal says how many more drivers the day actually needs.
 *
 * The alternative is runs of eighty stops that look like a plan at noon and
 * are a breach by four o'clock. A dispatcher who can see at 12:05 that today
 * needs six more drivers can do something about it. One who finds out at
 * 16:00 cannot.
 */

/** One order, reduced to what clustering cares about. */
export interface Clusterable {
    id: number;
    /** The pharmacy it is collected from. */
    siteId: number;
    /** Destination ZIP. Never empty: the column is NOT NULL. */
    zip: string;
    /** Distance band from the pickup site, or null when the ZIP is unmapped. */
    zone: number | null;
    /** ISO, or null when no deadline has been stamped yet. */
    dueAt: string | null;
    serviceType: string;
    /* THE DOORSTEP, WHEN IT IS KNOWN -- and from 15 December 2026 this is
       what both engines here measure from, not the centre of the ZIP.

       AWS Location found it. Null until the address lookup has run, which
       is the normal state for an order imported a minute ago, and that is
       why every distance below falls back to the ZIP centre rather than
       refusing: a list part-geocoded still has to be carried today. See
       pointFor(). */
    lat?: number | null;
    lng?: number | null;
}

export interface ClusterSettings {
    /** Couriers available to carry the day. */
    drivers: number;
    /**
     * Stops one courier can complete in a day.
     *
     * Forty, from the offer letter's own illustration: 40 stops at 11 to 12
     * minutes each is 7.3 to 8 hours, which is a full day and not a
     * stretch target.
     */
    maxStopsPerRun: number;
    /**
     * Pharmacies one run may collect from.
     *
     * Two. Drivers do not have independent access to University Health
     * facilities: at every site a lead badges them in, retrieves the
     * packages and escorts them out, and where several drivers are assigned
     * to one site they wait outside until called. Each extra pharmacy on a
     * run is another one of those, so a run spanning five sites spends the
     * morning in car parks.
     */
    maxSitesPerRun: number;
    /** Stops on a STAT run. STATs are driven more or less directly. */
    maxStopsPerStatRun: number;
    /**
     * How far apart two destination ZIPs on one run may be, in miles,
     * measured centre to centre.
     *
     * A DIAMETER, NOT A RADIUS: every ZIP on a run is within this of every
     * other one, so the figure is the width of the whole round rather than
     * a distance from somewhere. That is the number a dispatcher can reason
     * about without knowing where the centre happened to land.
     *
     * Ten miles is a deliberate middle. Tighter runs are nicer to drive and
     * there are more of them: squeeze this and the day fragments into more
     * runs than there are drivers, which does not make the deliveries go
     * away -- it moves them into `unplaced` and asks for staff that do not
     * exist. Loosen it and a driver crosses the county between stops. Ten
     * holds a round inside roughly one quadrant of San Antonio, and the
     * planner reports `driversNeeded` either way, so the cost of a change
     * here is visible before anybody drives it.
     *
     * It does nothing at all until ZIP points are supplied. See below.
     */
    maxSpreadMiles: number;
}

/**
 * Where a ZIP is, to cluster by.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS IS NOT A PATIENT ADDRESS AND IT IS NOT GEOCODING.
 *
 * The long note at the top of this file says there are no coordinates and
 * that guessing which ZIPs touch is worse than not trying. Both still
 * stand. What has changed is that the question has an answer that was
 * always allowed: a ZIP's own centre is PUBLIC REFERENCE DATA. It is
 * identical for every delivery in that ZIP, it describes a postal area and
 * not a person, it is already the unit Addendum 2 prices by, and the ZIP is
 * already on the order.
 *
 * Nothing is sent anywhere to obtain it. No delivery address is read,
 * geocoded, or transmitted, and core/geo/provider.ts still refuses to. The
 * points arrive as a table loaded from a public dataset, and the loader
 * checks them against the pharmacies' own coordinates before accepting any
 * of them -- see scripts/load-zip-points.mjs, which exists because a
 * mistyped centroid is exactly the confidently-wrong answer this module
 * said it would rather not give.
 *
 * WITHOUT POINTS, NOTHING CHANGES. Supply none and every decision below
 * falls back to the zone rule this module has used since 7.9, which is why
 * this could be added on a go-live morning: an empty table is the old
 * behaviour, exactly.
 */
export interface ZipPoint {
    lat: number;
    lng: number;
}

/** Miles between two points on the globe. */
function milesApart(a: ZipPoint, b: ZipPoint): number {
    const R = 3958.7613;
    const rad = (d: number) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2
        + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Where a delivery actually is.
 *
 * ── THE DOORSTEP FIRST, THE POSTCODE ONLY AS A FALLBACK ────────────────
 *
 * Asked for on 15 December 2026, and the reason is what a ZIP centre does
 * to a big ZIP: every one of a day's 78207 deliveries is the same point,
 * so a round holding fifty-five of them measures a width of zero and the
 * planner believes it. The doorsteps are several miles apart and the
 * driver finds that out.
 *
 * AWS Location geocoded these -- the BAA that permits it was confirmed on
 * 20 November -- so the real point is already on the row. It was sitting
 * unused because both engines here predate it.
 *
 * THE FALLBACK IS NOT OPTIONAL. An order imported a minute ago has no
 * point yet, and a list is routinely part-geocoded at the hour a
 * dispatcher presses the button. Refusing to measure would turn a normal
 * morning into an outage, so an address with no point is measured from
 * the centre of its ZIP -- exactly as every order was before this -- and
 * the answer is a little coarser for that one stop rather than absent for
 * the day.
 *
 * Returns undefined only when BOTH are missing, which is an unmapped ZIP
 * on an ungeocoded address. Callers treat that as "cannot measure" and
 * fall back to the zone band, which is what they did before.
 */
export function pointFor(
    o: Clusterable,
    points?: ReadonlyMap<string, ZipPoint>,
): ZipPoint | undefined {
    /* Number.isFinite, not a null check: a NaN that reached a row would
       otherwise sail into milesApart and make every distance NaN, and
       NaN > limit is false -- so a broken point would read as "near
       enough to everything" and widen rounds silently. */
    if (typeof o.lat === 'number' && typeof o.lng === 'number'
        && Number.isFinite(o.lat) && Number.isFinite(o.lng)) {
        return { lat: o.lat, lng: o.lng };
    }
    return points?.get(o.zip);
}

/** pointFor, read once per order. The packing loops ask for the same
 *  point O(stops x stops) times and this is a map lookup either way, but
 *  it keeps the fallback decision in one place per call. */
function pointIndex(
    orders: readonly Clusterable[],
    points?: ReadonlyMap<string, ZipPoint>,
): Map<number, ZipPoint | undefined> {
    const m = new Map<number, ZipPoint | undefined>();
    for (const o of orders) m.set(o.id, pointFor(o, points));
    return m;
}

export const DEFAULT_CLUSTER_SETTINGS: ClusterSettings = {
    drivers: 18,
    maxStopsPerRun: 40,
    maxSitesPerRun: 2,
    maxStopsPerStatRun: 4,
    maxSpreadMiles: 10,
};

export interface ProposedRun {
    /** 'stat' runs are the pulled-out urgent work; 'standard' is the wave. */
    kind: 'stat' | 'standard';
    /** In the order they should be driven: by deadline, soonest first. */
    orderIds: number[];
    /** Destination ZIPs on this run, for the dispatcher to recognise it by. */
    zips: string[];
    /** Pharmacies this run collects from. */
    siteIds: number[];
    /** The soonest deadline on the run, which is the one that bites. */
    earliestDueAt: string | null;
}

export interface Unplaced {
    orderId: number;
    /** 'no_point' is cluster-road.ts only: the address has not been looked
     *  up, so a solver measuring real roads has nowhere to put it. */
    why: 'no_driver_left' | 'no_point';
}

export interface Proposal {
    runs: ProposedRun[];
    /** Never silently dropped. Every order is in a run or in here. */
    unplaced: Unplaced[];
    /** Plain sentences for the dispatcher, not codes. */
    notes: string[];
    /** Drivers this day would need at the configured capacity. */
    driversNeeded: number;
}

/** Soonest deadline first. A null deadline sorts last: it is not urgent, it
 *  is unstamped, and putting it first would push real deadlines back. */
function byDue(a: Clusterable, b: Clusterable): number {
    if (a.dueAt === null && b.dueAt === null) return a.id - b.id;
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    if (a.dueAt === b.dueAt) return a.id - b.id;
    return a.dueAt < b.dueAt ? -1 : 1;
}

const earliest = (orders: Clusterable[]): string | null =>
    orders.reduce<string | null>(
        (soonest, o) => (o.dueAt !== null && (soonest === null || o.dueAt < soonest) ? o.dueAt : soonest),
        null,
    );

/** A run built from a settled list of orders, sequenced by deadline. */
function runOf(kind: 'stat' | 'standard', orders: Clusterable[]): ProposedRun {
    const sorted = [...orders].sort(byDue);
    return {
        kind,
        orderIds: sorted.map((o) => o.id),
        /* Sorted so two runs over the same ZIPs read the same, and unique so
           a forty-stop run in one ZIP does not list it forty times. */
        zips: [...new Set(sorted.map((o) => o.zip))].sort(),
        siteIds: [...new Set(sorted.map((o) => o.siteId))].sort((a, b) => a - b),
        earliestDueAt: earliest(sorted),
    };
}

/**
 * STAT work, in short runs that each collect at one pharmacy.
 *
 * LIFTED OUT SO THERE IS ONE COPY OF THE RULE. cluster-road.ts needs the
 * same behaviour and must not grow a second version of it: a STAT has one
 * hour from pickup as well as two from the request, and a four-stop run
 * collecting from four counters spends that hour being escorted through
 * badge-ins. That is a Tuesday this already paid for once.
 *
 * Not sent to a solver either, by the same reasoning. These are driven more
 * or less directly and the deadline decides the order, not the geography.
 */
export function statRunsBySite(stat: Clusterable[], settings: ClusterSettings): ProposedRun[] {
    const runs: ProposedRun[] = [];
    const bySite = new Map<number, Clusterable[]>();
    for (const o of [...stat].sort(byDue)) {
        const got = bySite.get(o.siteId);
        if (got) got.push(o);
        else bySite.set(o.siteId, [o]);
    }
    for (const [, atSite] of [...bySite.entries()].sort((a, b) => a[0] - b[0])) {
        for (let i = 0; i < atSite.length; i += settings.maxStopsPerStatRun) {
            runs.push(runOf('stat', atSite.slice(i, i + settings.maxStopsPerStatRun)));
        }
    }
    return runs;
}

/** A settled list of orders as a run. Exported for cluster-road.ts, which
 *  builds its runs from a solver's answer rather than from packing. */
export function runFromOrders(kind: 'stat' | 'standard', orders: Clusterable[]): ProposedRun {
    return runOf(kind, orders);
}

/**
 * A day's orders, grouped into runs somebody can drive.
 *
 * Pure: no database, no network, no clock. Give it the same orders twice and
 * it answers the same way, which is what makes a Tuesday a test case.
 */
export function proposeRuns(
    orders: Clusterable[],
    settings: ClusterSettings = DEFAULT_CLUSTER_SETTINGS,
    /** ZIP to its centre. Omit it and the zone rule decides, as before. */
    points?: ReadonlyMap<string, ZipPoint>,
): Proposal {
    const notes: string[] = [];
    const runs: ProposedRun[] = [];

    if (orders.length === 0) {
        return { runs: [], unplaced: [], notes: ['Nothing to route yet.'], driversNeeded: 0 };
    }

    /* ── 1. STAT, out of the way first ──────────────────────────────── */
    const stat = orders.filter((o) => o.serviceType === 'stat');
    const rest = orders.filter((o) => o.serviceType !== 'stat');

    /* BY PHARMACY, AND THEN IN FOURS.

       Not just in fours. A Tuesday found this one: chunking the STAT list
       as it came produced a four-stop run collecting from four different
       counters, each with its own escorted badge-in, against a clock of one
       hour from pickup. A STAT run collects at one pharmacy. */
    runs.push(...statRunsBySite(stat, settings));
    if (stat.length > 0) {
        notes.push(
            `${stat.length} STAT ${stat.length === 1 ? 'delivery is' : 'deliveries are'} on `
            + `${runs.length} short ${runs.length === 1 ? 'run' : 'runs'} of their own. A STAT has one hour `
            + 'from pickup as well as two from the request, and it cannot hold that inside a full loop.',
        );
    }

    /* ── 2. The wave, by ZIP, biggest first ─────────────────────────── */
    /* Biggest first so the ZIPs that are a run on their own take whole runs
       and the remainder is small enough to combine sensibly. Filling with
       the small ones first strands the big ones across every run. */
    /* THE UNIT IS (PHARMACY, ZIP), NOT ZIP.

       Grouping by ZIP alone was wrong and a Tuesday found it: 78207 is
       served by several counters, so one ZIP group arrived carrying four
       pharmacies, and a group that becomes a run on its own never passes
       through the merge check that enforces the site limit. The result was
       a run with four escorted badge-ins on it.

       A delivery is collected at one site and goes to one ZIP. That pair is
       the smallest thing that cannot be split by either constraint, so it
       is what gets packed. */
    const byPlace = new Map<string, Clusterable[]>();
    for (const o of rest) {
        const key = `${o.siteId}|${o.zip}`;
        const got = byPlace.get(key);
        if (got) got.push(o);
        else byPlace.set(key, [o]);
    }
    const groups = [...byPlace.entries()]
        .sort((a, b) => (b[1].length - a[1].length) || a[0].localeCompare(b[0]))
        .map(([, list]) => list);

    /* ── 3. Pack ────────────────────────────────────────────────────── */
    /* An open run is one still taking stops. A group joins the first open
       run it fits in: capacity, and the pharmacy limit, which is the real
       constraint because every extra site is another escorted badge-in. */
    interface Open { orders: Clusterable[]; sites: Set<number>; zones: Set<number | null>; zips: Set<string> }
    const open: Open[] = [];

    /* EVERY DELIVERY'S OWN POINT, not its postcode's. See pointFor. */
    const where = pointIndex(rest, points);
    const pointOf = (o: Clusterable): ZipPoint | undefined => where.get(o.id);

    /** Every delivery on both sides can be placed on the map. */
    const allPlaced = (run: Open, group: Clusterable[]): boolean => {
        for (const o of run.orders) if (pointOf(o) === undefined) return false;
        for (const o of group) if (pointOf(o) === undefined) return false;
        return true;
    };

    const fits = (run: Open, group: Clusterable[]): boolean => {
        if (run.orders.length + group.length > settings.maxStopsPerRun) return false;
        const sites = new Set(run.sites);
        for (const o of group) sites.add(o.siteId);
        if (sites.size > settings.maxSitesPerRun) return false;

        /* WHERE THE DELIVERIES ACTUALLY ARE, when we know.
           The zone rule below is a proxy for this and a poor one: zone is a
           distance BAND from the pickup, so two ZIPs in zone 3 are both
           that far out and can be on opposite sides of the county. A run
           could hold 78207 and 78250 and look correct. Reported after the
           first week: drivers crossing San Antonio between consecutive
           stops on a round that the planner thought was tight.

           With points in hand the test is the real one, and it is a
           DIAMETER: the new stop must be within maxSpreadMiles of every
           stop already on the run, not of some drifting average. A
           centroid-and-radius test lets a run grow a stop at a time across
           the city with each addition looking reasonable; bounding every
           pair cannot.

           From 15 December the points are the doorsteps AWS found, not the
           centres of their ZIPs, so this measures the width a driver
           actually drives. */
        if (allPlaced(run, group)) {
            for (const o of group) {
                const to = pointOf(o)!;
                for (const other of run.orders) {
                    if (milesApart(pointOf(other)!, to) > settings.maxSpreadMiles) return false;
                }
                /* AND THE GROUP AGAINST ITSELF, which used to be a
                   formality and is not one any more. Measured from ZIP
                   centres every delivery in a group sat on the same point
                   and this loop could not fail; measured from doorsteps a
                   single large ZIP has a real width, and a group wider
                   than the limit on its own now says so instead of
                   reporting a round of width zero. */
                for (const other of group) {
                    if (other.id === o.id) continue;
                    if (milesApart(pointOf(other)!, to) > settings.maxSpreadMiles) return false;
                }
            }
            return true;
        }

        /* No centre for at least one of them, so fall back to the band.
           An unmapped ZIP (zone null) combines only with other unmapped
           ones rather than being assumed near. This is what every run used
           before points existed, and it is still what a run gets when the
           table has nothing to say about one of its ZIPs. */
        const zones = new Set(run.zones);
        for (const o of group) zones.add(o.zone);
        return zones.size <= 1;
    };

    for (const group of groups) {
        /* A ZIP bigger than one run becomes whole runs of itself, and the
           remainder goes back through the normal path. 78207 at 55 a day is
           a run and a bit, every day. */
        let remaining = group;
        while (remaining.length > settings.maxStopsPerRun) {
            const full = remaining.slice(0, settings.maxStopsPerRun);
            open.push({
                orders: full,
                sites: new Set(full.map((o) => o.siteId)),
                zones: new Set(full.map((o) => o.zone)),
                zips: new Set(full.map((o) => o.zip)),
            });
            remaining = remaining.slice(settings.maxStopsPerRun);
        }
        if (remaining.length === 0) continue;

        const home = open.find((run) => fits(run, remaining));
        if (home) {
            for (const o of remaining) {
                home.orders.push(o); home.sites.add(o.siteId); home.zones.add(o.zone); home.zips.add(o.zip);
            }
        } else {
            open.push({
                orders: [...remaining],
                sites: new Set(remaining.map((o) => o.siteId)),
                zones: new Set(remaining.map((o) => o.zone)),
                zips: new Set(remaining.map((o) => o.zip)),
            });
        }
    }

    /* ── 4. Staff it, and say so when it does not fit ───────────────── */
    /* STAT runs are already committed: they are the ones with a deadline
       that cannot move, so they take their drivers first. */
    const statRuns = runs.length;
    const standard = open
        .map((run) => runOf('standard', run.orders))
        /* Soonest deadline first, so when the fleet runs out it is the
           slackest work that goes unplaced rather than whatever happened to
           be packed last. */
        .sort((a, b) => {
            if (a.earliestDueAt === null && b.earliestDueAt === null) return 0;
            if (a.earliestDueAt === null) return 1;
            if (b.earliestDueAt === null) return -1;
            return a.earliestDueAt < b.earliestDueAt ? -1 : 1;
        });

    const seats = Math.max(0, settings.drivers - statRuns);
    const staffed = standard.slice(0, seats);
    const overflow = standard.slice(seats);

    runs.push(...staffed);

    const unplaced: Unplaced[] = overflow.flatMap((run) =>
        run.orderIds.map((orderId) => ({ orderId, why: 'no_driver_left' as const })));

    const driversNeeded = statRuns + standard.length;
    if (unplaced.length > 0) {
        notes.push(
            `${unplaced.length} ${unplaced.length === 1 ? 'delivery has' : 'deliveries have'} no driver. `
            + `Today needs ${driversNeeded} and ${settings.drivers} ${settings.drivers === 1 ? 'is' : 'are'} `
            + `available, so ${driversNeeded - settings.drivers} more `
            + `${driversNeeded - settings.drivers === 1 ? 'is' : 'are'} needed at ${settings.maxStopsPerRun} `
            + 'stops each. Nothing is assigned until you accept this.',
        );
    }

    const unmapped = rest.filter((o) => o.zone === null).length;
    if (unmapped > 0) {
        notes.push(
            `${unmapped} ${unmapped === 1 ? 'delivery is' : 'deliveries are'} to a ZIP with no zone, so `
            + `${unmapped === 1 ? 'it was' : 'they were'} grouped apart rather than assumed nearby. `
            + 'Check the zone map covers them.',
        );
    }

    return { runs, unplaced, notes, driversNeeded };
}

/* ═══════════════════════════════════════════════ putting names on the runs
 *
 * WHY THIS IS A SECOND PASS AND NOT PART OF proposeRuns.
 *
 * proposeRuns answers "what are the runs", which is a question about the
 * day's orders and nothing else. Who drives them is a question about who
 * turned up. Keeping them apart means the grouping stays pure and testable
 * against a fixed list of orders -- a Tuesday is still a test case -- and
 * that a dispatcher can re-staff a plan without re-grouping it, which is
 * what happens when somebody rings in sick at 12:30.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SUGGESTION IS A DEFAULT. IT IS NOT AN ASSIGNMENT.
 *
 * Nothing here writes anything. It returns a name per run for the screen to
 * put in a dropdown, already selected, which the dispatcher changes or
 * accepts. That distinction is the whole design: twenty-three drivers is
 * too many to pick by hand every morning and far too few to let a function
 * dispatch unsupervised.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * HOME FIRST, THEN FLOATERS, THEN COVER -- IN THAT ORDER AND SAID OUT LOUD.
 *
 * University Health staffs by location. A driver hired at Southeast drives
 * from Southeast, and the run they should be offered is the one that
 * collects there. So:
 *
 *   home      their home pharmacy is on the run. The ordinary case.
 *   floater   no home pharmacy recorded, so they go anywhere.
 *   cover     somebody else's site, because nobody from that site is left.
 *
 * `cover` is deliberately last and deliberately named, because it is the
 * one a dispatcher should look at: it means a counter is short-handed, and
 * on a morning where that is news it is worth seeing before the wave goes
 * out rather than at four o'clock.
 */

/** One driver available to carry work, as the roster knows them. */
export interface RosterDriver {
    username: string;
    name: string;
    /** Their standing pharmacy, or null for a floater. */
    homeSiteId: number | null;
}

export interface Staffing {
    /** Parallel to the runs given: the driver for each, or null. */
    suggested: Array<{ username: string; name: string; why: 'home' | 'floater' | 'cover' } | null>;
    /** How many runs got nobody. */
    unstaffed: number;
    /** Drivers who were on the roster and were not needed. */
    spare: RosterDriver[];
    /** Plain sentences for the dispatcher, not codes. */
    notes: string[];
}

/**
 * Offer each proposed run to a driver, preferring their own pharmacy.
 *
 * Pure: no database, no network, no clock. One driver takes at most one run
 * -- a second wave is a second call, with whoever is left.
 */
export function staffProposal(runs: ProposedRun[], roster: readonly RosterDriver[]): Staffing {
    const notes: string[] = [];
    const suggested: Staffing['suggested'] = runs.map(() => null);

    if (roster.length === 0) {
        return {
            suggested,
            unstaffed: runs.length,
            spare: [],
            notes: runs.length === 0 ? [] : ['Nobody is on shift, so no run has a driver yet.'],
        };
    }

    const free = new Map(roster.map((d) => [d.username, d]));
    const take = (d: RosterDriver, why: 'home' | 'floater' | 'cover', at: number) => {
        free.delete(d.username);
        suggested[at] = { username: d.username, name: d.name, why };
    };

    /* STAT first, then soonest deadline. The order matters because the
       roster runs out: whatever is left unstaffed should be the slackest
       work on the board, never the hour-from-pickup run. Indices are
       carried along so `suggested` stays parallel to the caller's array. */
    const order = runs
        .map((run, index) => ({ run, index }))
        .sort((a, b) => {
            if (a.run.kind !== b.run.kind) return a.run.kind === 'stat' ? -1 : 1;
            const x = a.run.earliestDueAt;
            const y = b.run.earliestDueAt;
            if (x === null && y === null) return a.index - b.index;
            if (x === null) return 1;
            if (y === null) return -1;
            return x === y ? a.index - b.index : (x < y ? -1 : 1);
        });

    let cover = 0;
    for (const { run, index } of order) {
        const sites = new Set(run.siteIds);

        /* A driver whose own pharmacy is on this run. Among several, the
           one whose site is the run's ONLY site goes first: a run that
           collects at two counters is somebody's home either way, and
           giving it to the driver with no better option wastes the match. */
        const home = [...free.values()]
            .filter((d) => d.homeSiteId !== null && sites.has(d.homeSiteId))
            .sort((a, b) => a.username.localeCompare(b.username));
        if (home.length > 0) { take(home[0]!, 'home', index); continue; }

        const floater = [...free.values()]
            .filter((d) => d.homeSiteId === null)
            .sort((a, b) => a.username.localeCompare(b.username))[0];
        if (floater) { take(floater, 'floater', index); continue; }

        const anybody = [...free.values()].sort((a, b) => a.username.localeCompare(b.username))[0];
        if (anybody) { take(anybody, 'cover', index); cover += 1; continue; }

        /* Nobody left. Left null, counted below, never silently dropped. */
    }

    const unstaffed = suggested.filter((s) => s === null).length;
    if (unstaffed > 0) {
        notes.push(
            `${unstaffed} ${unstaffed === 1 ? 'run has' : 'runs have'} no driver: `
            + `${runs.length} ${runs.length === 1 ? 'run' : 'runs'} and ${roster.length} `
            + `${roster.length === 1 ? 'driver' : 'drivers'} on shift. Nothing is assigned until you accept this.`,
        );
    }
    if (cover > 0) {
        notes.push(
            `${cover} ${cover === 1 ? 'run is' : 'runs are'} offered to a driver from another pharmacy, `
            + 'because nobody from that counter was left. Check the home pharmacy on those before you send them.',
        );
    }
    const spare = [...free.values()];
    if (spare.length > 0 && unstaffed === 0) {
        notes.push(
            /* NOT "on shift". This function is given a roster and does not
               know what kind it is: when nobody has tapped Go on shift the
               caller plans from the full driver list instead, and saying
               "31 drivers are on shift" directly under "Nobody is on shift"
               is a contradiction a dispatcher has to reason past. Found on
               29 October by reading the screen it produced. */
            `${spare.length} ${spare.length === 1 ? 'driver was' : 'drivers were'} not needed by this plan.`,
        );
    }

    return { suggested, unstaffed, spare, notes };
}

/* ═══════════════════════════════ splitting ONE pharmacy's list between the
 *                                 drivers who are standing there
 *
 * ─────────────────────────────────────────────────────────────────────────
 * A DIFFERENT QUESTION FROM proposeRuns, WHICH IS WHY IT IS A DIFFERENT
 * FUNCTION.
 *
 * proposeRuns answers "how many rounds does this day need, and what should
 * they be". It is geography first: it packs until a round is full or wide,
 * opens another, and when the day needs more rounds than there are drivers
 * it says so and leaves the remainder unplaced. That is the right answer
 * for a board showing nine counters at noon.
 *
 * This answers the dispatcher's other question: "here are the seven people
 * on shift at this counter, split today's list between them." The driver
 * count is not a ceiling to report against, it is the number of piles to
 * make, and nothing may be left over -- an order with no driver is an order
 * nobody delivers, and the dispatcher ticked these seven precisely so that
 * would not happen.
 *
 * Writing it inside proposeRuns was the obvious move and would have been
 * wrong twice over: that function's overflow behaviour is what the board
 * depends on, and its tests encode a contract about what happens when the
 * day does not fit. This one is additive. Neither can break the other.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE TENSION IS REAL AND IS NOT RESOLVED BY WANTING BOTH.
 *
 * "Equal piles" and "short drives" pull against each other, and on this
 * contract they pull hard: 78207 runs 55 deliveries a day on its own while
 * a dozen ZIPs carry one or two. Split seven ways by count and somebody
 * drives across the county; split seven ways by geography and one driver
 * has thirty stops while another has four.
 *
 * So the rule is TIGHT FIRST, EVEN WITHIN A TOLERANCE. Rounds are built
 * nearest-first, then evened out only as far as geography allows, and what
 * could not be evened is reported rather than forced. A dispatcher who
 * wants it flatter widens the tolerance and sees what it costs.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT NEVER LIES ABOUT THE WIDTH. A round that had to take a far group in
 * order to carry its share is counted in `stretched` and named in the
 * notes. The alternative -- quietly exceeding maxSpreadMiles because the
 * arithmetic demanded it -- is the confidently-wrong answer this module has
 * refused to give since 7.9.
 */

export interface BalanceSettings {
    /** How many piles to make: the drivers the dispatcher ticked. */
    drivers: number;
    /**
     * How far above the average the FIRST pass may pack a round, as a
     * fraction. 0.25 means a quarter more than the even share.
     *
     * This is a preference, not the evenness rule. It decides how much
     * room the proximity-first pass has to keep a near group together
     * rather than opening a thinner round further off; the evening-out
     * pass that follows is driven by the gap between the biggest and
     * smallest round and ignores this number entirely. Raising it buys
     * tighter rounds at the cost of a worse starting spread, which the
     * second pass then has more work to undo.
     */
    maxShareAboveMean: number;
    /** As proposeRuns: the width of a round, centre to centre, in miles. */
    maxSpreadMiles: number;
    /** As proposeRuns: escorted badge-ins are the real cost of a site. */
    maxSitesPerRun: number;
}

export interface BalancedRound {
    run: ProposedRun;
    /** Widest gap between two DELIVERIES on it, or null when a stop can be
     *  placed neither by doorstep nor by ZIP centre -- a partial answer
     *  here reads as a real one. */
    spreadMiles: number | null;
    /** True when that width is over the limit, because carrying the list
     *  with this many drivers mattered more. Shown, never hidden. */
    stretched: boolean;
}

export interface Balance {
    /** One per driver asked for, fewer only when there is less work than
     *  drivers. Never more: that would be an order with nobody to drive it. */
    rounds: BalancedRound[];
    notes: string[];
}

/** The widest gap between any two DELIVERIES on a run -- doorstep to
 *  doorstep where AWS found them, ZIP centre where it has not yet.
 *  Null when any stop can be placed neither way, because a width
 *  measured over some of a round reads as the width of the round. */
function spreadOf(
    orders: readonly Clusterable[],
    points?: ReadonlyMap<string, ZipPoint>,
): number | null {
    const put: ZipPoint[] = [];
    for (const o of orders) {
        const p = pointFor(o, points);
        if (p === undefined) return null;
        put.push(p);
    }
    let worst = 0;
    for (let i = 0; i < put.length; i += 1) {
        for (let j = i + 1; j < put.length; j += 1) {
            worst = Math.max(worst, milesApart(put[i]!, put[j]!));
        }
    }
    return worst;
}

/**
 * Split one list between a named set of drivers.
 *
 * Pure, like everything else here: no database, no network, no clock.
 *
 * STATs are NOT pulled out here. They come out in proposeRuns for a reason
 * that has not changed -- an hour from pickup does not survive a full loop
 * -- and a caller that wants both runs this over the standard work only.
 */
export function balanceAcross(
    orders: Clusterable[],
    settings: BalanceSettings,
    points?: ReadonlyMap<string, ZipPoint>,
): Balance {
    const notes: string[] = [];
    const seats = Math.max(1, Math.floor(settings.drivers));

    if (orders.length === 0) return { rounds: [], notes: ['Nothing to split yet.'] };

    /* The same unit proposeRuns packs, and for the same reason: a delivery
       is collected at one counter and goes to one ZIP, and that pair is the
       smallest thing neither constraint can split. */
    const byPlace = new Map<string, Clusterable[]>();
    for (const o of orders) {
        const key = `${o.siteId}|${o.zip}`;
        const got = byPlace.get(key);
        if (got) got.push(o);
        else byPlace.set(key, [o]);
    }

    /* A group bigger than its even share is cut down to size FIRST.
       Otherwise 78207's fifty-five arrive as one indivisible lump, land on
       one driver, and no amount of evening out can move them: the pass
       shifts whole groups, and a group that IS the imbalance is the one
       thing it cannot shift. Cutting is safe because every slice shares the
       one ZIP -- they are the same place, so no slice widens a round. */
    const share = orders.length / seats;
    const cap = Math.max(1, Math.ceil(share * (1 + Math.max(0, settings.maxShareAboveMean))));
    const groups: Clusterable[][] = [];
    for (const g of byPlace.values()) {
        if (g.length <= cap) { groups.push(g); continue; }
        for (let i = 0; i < g.length; i += cap) groups.push(g.slice(i, i + cap));
    }
    groups.sort((a, b) => (b.length - a.length) || (a[0]!.id - b[0]!.id));

    /* Every delivery's own point, doorstep first. See pointFor. */
    const where = pointIndex(orders, points);

    interface Pile { orders: Clusterable[]; zips: Set<string>; sites: Set<number> }
    const piles: Pile[] = Array.from(
        { length: Math.min(seats, groups.length) },
        () => ({ orders: [], zips: new Set<string>(), sites: new Set<number>() }),
    );

    /** How far a group sits from a pile: the worst pair, which is the
     *  number the width limit is about. Infinity when it cannot be read. */
    const reach = (pile: Pile, group: Clusterable[]): number => {
        if (pile.orders.length === 0) return 0;
        let worst = 0;
        for (const o of group) {
            const to = where.get(o.id);
            if (to === undefined) return Number.POSITIVE_INFINITY;
            for (const other of pile.orders) {
                const from = where.get(other.id);
                if (from === undefined) return Number.POSITIVE_INFINITY;
                worst = Math.max(worst, milesApart(from, to));
            }
        }
        return worst;
    };

    const add = (pile: Pile, group: Clusterable[]) => {
        for (const o of group) { pile.orders.push(o); pile.zips.add(o.zip); pile.sites.add(o.siteId); }
    };

    /* ── biggest group first, into the pile it suits best ─────────────
       An empty pile is taken before anything is stretched, so a far group
       opens a round of its own rather than widening somebody else's. Among
       piles that already hold work the nearest wins, and ties go to the
       lighter one -- which is where the evenness comes from, without any
       arithmetic forcing it. */
    for (const group of groups) {
        const empty = piles.find((p) => p.orders.length === 0);
        if (empty) { add(empty, group); continue; }

        const scored = piles.map((p) => ({
            p,
            far: reach(p, group),
            room: p.orders.length + group.length <= cap,
            sites: new Set([...p.sites, ...group.map((o) => o.siteId)]).size,
        }));
        /* A round that would collect from too many counters is out of the
           running before distance is considered: an escorted badge-in costs
           more than a few miles. If that rules out everything, the limit
           yields rather than the order going undelivered. */
        const allowed = scored.filter((s) => s.sites <= settings.maxSitesPerRun);
        const usable = allowed.length > 0 ? allowed : scored;
        const within = usable.filter((s) => s.room && s.far <= settings.maxSpreadMiles);
        /* Nothing both near enough and light enough: take the lightest and
           accept the stretch, which `stretched` then reports. Leaving the
           group unplaced is not on the table -- the dispatcher ticked these
           drivers so that every order would have one. */
        const pool = within.length > 0 ? within : usable;
        pool.sort((a, b) => (a.p.orders.length - b.p.orders.length) || (a.far - b.far));
        add(pool[0]!.p, group);
    }

    /* ── even it out, as far as geography allows ──────────────────────
     *
     * DRIVEN BY THE GAP BETWEEN THE BIGGEST AND SMALLEST ROUND, not by
     * the cap. Until 3 December 2026 it was the cap: the loop broke the
     * moment the heaviest pile was under it, and the cap is a quarter
     * above the even share, so on most real totals no pile is ever over
     * it and the loop did nothing at all. A thin round could not be
     * topped up because nothing was over the limit -- there was an upper
     * bound on a round and no lower bound anywhere.
     *
     * The five lopsided splits reported that morning -- 28/27/9,
     * 24/23/22/21/21/11, 18/18/17/15/6, 21/21/21/14 and
     * 19/19/19/19/18/17/16/15/11 -- came from the road engine, not from
     * here; that cap was fixed in cluster-road.ts. This pass is the
     * fallback's mirror image of the same fault, found while reading for
     * it, and it would have produced the same shape on the same lists.
     *
     * IT MOVES HALF THE GAP, NOT A WHOLE GROUP. The old pass shifted a
     * (counter, ZIP) group entire or not at all, and 78207's fifty-five
     * deliveries are one group: nothing that big can move without making
     * the receiver the new heavy round, so it never moved. Every delivery
     * in a group is collected at the same counter and goes to the same
     * ZIP, so any part of it is interchangeable with any other -- taking
     * `floor((A - B) / 2)` of them off A and giving them to B costs
     * nothing in distance and lands the two piles as close to level as
     * whole deliveries allow.
     *
     * THAT QUANTITY CANNOT CYCLE. Moving k from A to B changes the sum of
     * the squared pile sizes by `2k(B - A + k)`, which is negative for
     * every k from 1 to A-B-1; half the gap is always inside that range
     * when the gap is 2 or more, and the loop stops when it is 1 or less.
     * A positive integer that strictly falls on every accepted move has
     * nowhere to fall forever, so the 500 is a tripwire, not the rule.
     *
     * GEOGRAPHY IS STILL A HARD CONSTRAINT and that has not changed: a
     * slice only moves somewhere it is close enough to sit, and the
     * counter limit is still checked before distance. What did change is
     * the meaning of "close enough" for a round that is already over the
     * limit -- see `roomFor` below. */
    const groupsIn = (pile: Pile): Clusterable[][] => {
        const m = new Map<string, Clusterable[]>();
        for (const o of pile.orders) {
            const k = `${o.siteId}|${o.zip}`;
            const g = m.get(k);
            if (g) g.push(o); else m.set(k, [o]);
        }
        /* Smallest first: shave the round, do not gut it. A big group is
           still reachable -- only a slice of it travels -- but the single
           stray ZIP is the one whose departure costs the least. */
        return [...m.values()].sort((a, b) => a.length - b.length);
    };

    /**
     * Is a group this far out near enough to join that pile?
     *
     * The limit is the stated one, OR the pile's own current width where
     * that is already greater. A round the first pass had to stretch is
     * over the limit by definition, and testing it against the limit
     * means nothing can ever be moved onto it again -- which is how a
     * wide round and a thin round end up side by side, unable to help one
     * another. Letting it take work that is already inside the span it
     * drives does not make it one yard wider, and it is the move that
     * evens the two out.
     */
    const roomFor = (pile: Pile, far: number): boolean => {
        if (far <= settings.maxSpreadMiles) return true;
        const already = spreadOf(pile.orders, points);
        return already !== null && far <= already;
    };

    /* WHY THE COLUMN IS NOT LEVEL, when it is not. A dispatcher looking
       at 14/7/7/7 is owed the actual reason, and the two are different
       problems with different answers: a ZIP held whole is a choice this
       code made and can be overridden by ticking a driver off, while a
       round too far away is geography and cannot. The note blamed
       distance for both until 15 December, which sent people looking for
       a map problem that was not there. */
    let heldWhole = false;

    for (let pass = 0; pass < 500; pass += 1) {
        const ranked = [...piles].sort((a, b) => b.orders.length - a.orders.length);
        const heavy = ranked[0]!;
        /* As even as whole deliveries allow. One apart is not an
           imbalance, it is an odd number. */
        if (heavy.orders.length - ranked[ranked.length - 1]!.orders.length <= 1) break;

        let moved = false;
        for (const group of groupsIn(heavy)) {
            const to = piles
                .filter((p) => p !== heavy
                    /* Two apart is the smallest gap a whole delivery can
                       close; below that a move only swaps the two over. */
                    && heavy.orders.length - p.orders.length >= 2
                    && new Set([...p.sites, group[0]!.siteId]).size <= settings.maxSitesPerRun)
                .map((p) => ({ p, far: reach(p, group) }))
                .filter((s) => roomFor(s.p, s.far))
                /* Lightest first, nearest to break the tie: the same
                   preference the first pass uses. */
                .sort((a, b) => (a.p.orders.length - b.p.orders.length) || (a.far - b.far))[0]?.p;
            if (!to) continue;

            /* ── A ZIP GOES WHOLE, OR IT DOES NOT GO ───────────────────
             *
             * Asked for on 15 December 2026, in those terms: same or
             * similar ZIPs to one driver. The 12 December split done by
             * hand is the shape wanted -- twenty-seven ZIPs across three
             * drivers and exactly one of them shared.
             *
             * Until now this moved `floor(gap / 2)` deliveries out of a
             * group regardless of the group's size, which levels the
             * counts beautifully and hands two drivers the same street.
             * Evenness is the tie-break here, not the objective.
             *
             * THE ONE EXCEPTION IS THE ONE THAT CANNOT BE HONOURED. A
             * group bigger than a driver's whole fair share has to be
             * cut, because no single driver can carry it and still leave
             * the others work: 78207 at fifty-five a day is three rounds
             * on its own. Those are already cut to `cap` before the piles
             * are filled; this is the same rule applied again to whatever
             * is still oversized once the first pass has run.
             *
             * A WHOLE GROUP MOVES ONLY IF IT HELPS. Shifting g from a
             * pile that is `gap` heavier leaves |gap - 2g|, which is an
             * improvement exactly when 0 < g < gap. Outside that range
             * the move either does nothing or makes the receiver the new
             * heavy pile, so it is refused and the next group is tried.
             *
             * It still cannot cycle: the sum of the squared pile sizes
             * changes by 2g(g - gap), negative for every g in that range,
             * so each accepted move strictly lowers a positive integer.
             * The 500 above remains a tripwire, not the rule. */
            const gap = heavy.orders.length - to.orders.length;
            const take = group.length > share
                ? Math.min(group.length, Math.floor(gap / 2))
                : (group.length < gap ? group.length : 0);
            if (take < 1) {
                /* Near enough and light enough to take it -- `to` passed
                   both those checks -- so the only thing stopping this
                   move is that the group would have to be cut. */
                if (group.length <= share) heldWhole = true;
                continue;
            }
            const slice = group.slice(0, take);
            const ids = new Set(slice.map((o) => o.id));
            heavy.orders = heavy.orders.filter((o) => !ids.has(o.id));
            heavy.zips = new Set(heavy.orders.map((o) => o.zip));
            heavy.sites = new Set(heavy.orders.map((o) => o.siteId));
            add(to, slice);
            moved = true;
            break;
        }
        if (!moved) break;
    }

    const rounds: BalancedRound[] = piles
        .filter((p) => p.orders.length > 0)
        .map((p) => {
            const run = runOf('standard', p.orders);
            const spreadMiles = spreadOf(p.orders, points);
            return { run, spreadMiles, stretched: spreadMiles !== null && spreadMiles > settings.maxSpreadMiles };
        })
        /* Heaviest first: the round a dispatcher checks is the big one. */
        .sort((a, b) => b.run.orderIds.length - a.run.orderIds.length);

    const counts = rounds.map((r) => r.run.orderIds.length);
    const low = Math.min(...counts);
    const high = Math.max(...counts);

    if (rounds.length < seats) {
        const idle = seats - rounds.length;
        notes.push(
            `${seats} ${seats === 1 ? 'driver was' : 'drivers were'} ticked and this list makes `
            + `${rounds.length} ${rounds.length === 1 ? 'round' : 'rounds'}, so ${idle} `
            + `${idle === 1 ? 'driver gets' : 'drivers get'} nothing from it.`,
        );
    }
    if (high - low > 1) {
        notes.push(heldWhole
            ? `Rounds run from ${low} to ${high} stops. Levelling them further would put one ZIP `
                + 'on two drivers, and keeping each postcode with a single driver was chosen over '
                + 'a level column. Tick another driver if the big round is too long.'
            : `Rounds run from ${low} to ${high} stops. They are not evened further because the work `
                + 'left on the big ones is too far from the small ones to move without widening them.');
    }
    const stretched = rounds.filter((r) => r.stretched).length;
    if (stretched > 0) {
        notes.push(
            `${stretched} ${stretched === 1 ? 'round is' : 'rounds are'} wider than the `
            + `${settings.maxSpreadMiles}-mile limit, because the list had to be carried by `
            + `${seats} ${seats === 1 ? 'driver' : 'drivers'}. Tick another driver, or accept the drive.`,
        );
    }
    return { rounds, notes };
}
