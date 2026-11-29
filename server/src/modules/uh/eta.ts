/* Roughly when a delivery will arrive.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS IS NOT A ROUTED ETA, AND IT CANNOT BE.
 *
 * The version a hospital pictures is the one their food delivery app shows:
 * a driver's position, the destination, live traffic, a time. We cannot build
 * that one, and the reason is not effort.
 *
 * Computing it means sending the destination to a routing service. The
 * destination is a patient's home address, which is PHI. Google Maps Platform
 * is not covered by Google's BAA and their terms exclude protected health
 * information, and core/geo/provider.ts refuses in code to send a patient
 * address anywhere for exactly this reason. Buying a different routing vendor
 * would mean another BAA and another subprocessor holding every patient
 * address we carry, to produce a number that is nice to look at.
 *
 * So this estimates from something we already know and that leaves nothing:
 * WHERE THE STOP SITS IN THE COURIER'S RUN, and how long a stop has actually
 * been taking lately. No address goes anywhere. Nothing new is collected.
 *
 * WHAT IT IS, PRECISELY: the courier has N stops to make before this one, and
 * a stop has recently been taking M minutes including the drive, so this is
 * about N x M minutes away. That is an honest statement about a queue, and it
 * is reported in those words rather than as a clock time, because a clock
 * time reads like a promise and this is not one.
 *
 * IT REFUSES RATHER THAN GUESSES, in three cases that matter:
 *
 *   No run          Nothing has been planned, so there is no queue to be in.
 *   Not collected   The medication is still on the counter. Anything said
 *                   about arrival before pickup is a guess about dispatch,
 *                   not about a journey.
 *   No history      Fewer than MIN_SAMPLES completed stops to learn from.
 *                   A median over two stops is a number with a false face.
 *
 * A pharmacist reading "we cannot estimate this yet" is better served than
 * one reading a confident figure derived from nothing.
 */

import type { Client } from '@libsql/client';
import { haversineMiles } from './sequencing';

/** Below this many completed stops, the median is noise wearing a suit. */
export const MIN_SAMPLES = 8;

/** How far back to learn from. Long enough to have samples, short enough that
 *  a round driven in December is not describing one driven in June. */
export const LEARN_DAYS = 28;

/** Beyond this, the estimate is not useful and saying so is more honest than
 *  telling a hospital their medication is four hours away. */
export const MAX_USEFUL_MINUTES = 240;

export type EtaBasis =
    | 'no_run'
    | 'not_collected'
    | 'no_history'
    | 'too_far'
    | 'arrived'
    | 'estimated';

export interface Eta {
    /** Minutes from now, or null whenever this is anything but an estimate. */
    minutes: number | null;
    /** Stops the courier has before this one. Null when there is no run. */
    stopsAhead: number | null;
    basis: EtaBasis;
    /** One sentence for a person, saying what this is and is not. */
    note: string;
}

const NOTES: Record<EtaBasis, string> = {
    no_run: 'Not yet planned into a run, so there is nothing to estimate from.',
    not_collected: 'Not yet collected from the pharmacy.',
    no_history: 'Not enough completed stops recently to estimate from.',
    too_far: 'More than four hours of stops ahead of it; too far out to estimate usefully.',
    arrived: 'The courier is at the address.',
    estimated: '',
};

const refuse = (basis: EtaBasis, stopsAhead: number | null = null): Eta =>
    ({ minutes: null, stopsAhead, basis, note: NOTES[basis] });

/**
 * The median minutes between one completed stop and the next, over recent
 * runs in this project.
 *
 * Consecutive completions on the SAME run, so what is measured is a stop plus
 * the drive to it, which is the unit being counted. Gaps across a break or
 * between two runs would be measuring lunch.
 *
 * Returns null when there is not enough to learn from. Callers must treat
 * that as a refusal and not as zero.
 */
export async function minutesPerStop(client: Client, projectId: number, now: Date): Promise<number | null> {
    const since = new Date(now.getTime() - LEARN_DAYS * 86400000).toISOString();
    const rs = await client.execute({
        sql: `SELECT rs.run_id, o.delivered_at
              FROM run_stops rs JOIN orders o ON o.id = rs.order_id
              WHERE rs.project_id = ? AND o.delivered_at IS NOT NULL AND o.delivered_at >= ?
              ORDER BY rs.run_id, o.delivered_at`,
        args: [projectId, since],
    });

    const gaps: number[] = [];
    let lastRun: number | null = null;
    let lastAt = 0;
    for (const row of rs.rows) {
        const runId = Number(row['run_id']);
        const at = Date.parse(String(row['delivered_at']));
        if (!Number.isFinite(at)) continue;
        if (runId === lastRun && lastAt > 0) {
            const mins = Math.round((at - lastAt) / 60000);
            /* A gap of zero is two stops recorded together, which is a data
               entry pattern and not a journey. A gap over two hours is a
               break, a shift change or a correction. Neither describes how
               long a stop takes. */
            if (mins > 0 && mins <= 120) gaps.push(mins);
        }
        lastRun = runId;
        lastAt = at;
    }

    if (gaps.length < MIN_SAMPLES) return null;
    gaps.sort((a, b) => a - b);
    /* Nearest rank, like the turnaround report: an invented value between two
       real ones is not more accurate, only harder to explain. */
    return gaps[Math.ceil(0.5 * gaps.length) - 1] ?? null;
}

/* ─────────────────────────────────────────────────────────────────────────
 * HOW LONG A WHOLE ROUND TAKES, WHICH IS NOT STOPS TIMES A MEDIAN.
 *
 * The Cluster dialog quoted stops x minutesPerStop from 29 November 2026,
 * and on a 168-delivery day the arithmetic was visibly wrong in one place:
 * a round of 13 stops covering 57.7 straight-line miles read 2h 49m. That
 * is perhaps seventy miles by road -- two and a half hours of driving
 * before a single doorstep. The estimate was most wrong exactly where a
 * deadline gets missed, which makes it worse than no estimate.
 *
 * minutesPerStop cannot see it, by construction. It is one median over all
 * legs, so a round of short hops and a round of long ones get the same
 * number per stop. For a PATIENT's "how far down the queue am I" that is
 * fine -- the stops ahead of them are typical stops. For "can this driver
 * finish by five" it is not.
 *
 * SO THE SAME HISTORY IS READ AS TWO NUMBERS INSTEAD OF ONE.
 *
 *   serviceMinutes  what a stop costs with no distance in it: the median
 *                   over legs SHORTER THAN SHORT_LEG_MILES, where the
 *                   driving is a rounding error and what is left is
 *                   parking, the walk, the door and the signature.
 *
 *   milesPerHour    the median of miles / (minutes - serviceMinutes) over
 *                   the legs long enough for travel to dominate.
 *
 * Then a round is stops x serviceMinutes + its miles / milesPerHour.
 *
 * STRAIGHT-LINE THROUGHOUT, DELIBERATELY. The legs are measured between
 * stored coordinates and so is the round being estimated, so the speed
 * that comes out is an effective straight-line speed with the road's
 * detours already inside it. Converting to road miles with a made-up
 * factor and then applying a made-up speed would be two guesses where this
 * has none.
 *
 * MEDIANS, NOT MEANS, at every step. One courier who forgot to mark a stop
 * until lunchtime would drag a mean badly, and this is a number a
 * dispatcher will plan somebody's day around.
 *
 * IT REFUSES, like everything else here. Too few short legs and there is
 * no service time; too few long ones and there is no speed. The caller
 * falls back to stops x minutesPerStop and says which it used -- a round
 * figure nobody can source is how the last version got believed.
 */

/** Under this, the drive is a rounding error and the leg is mostly doorstep. */
export const SHORT_LEG_MILES = 0.4;
/** Over this, travel dominates and the leg can price a speed. */
export const LONG_LEG_MILES = 1.5;
/** Below this many usable legs on either side, say so rather than divide. */
export const MIN_LEG_SAMPLES = 8;

export interface RoundCost {
    /** Minutes a stop costs before any driving. */
    serviceMinutes: number;
    /** Effective straight-line miles per hour, detours already in it. */
    milesPerHour: number;
    shortLegs: number;
    longLegs: number;
}

const median = (xs: number[]): number => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.ceil(0.5 * sorted.length) - 1] ?? 0;
};

/**
 * Measure what a stop costs and how fast the miles between them go.
 *
 * Null when either half has too few samples. See the note above.
 */
export async function roundCost(client: Client, projectId: number, now: Date): Promise<RoundCost | null> {
    const since = new Date(now.getTime() - LEARN_DAYS * 86400000).toISOString();
    const rs = await client.execute({
        /* Coordinates as well as times: the leg's LENGTH is what separates
           a doorstep from a drive, and without it this is minutesPerStop
           again under another name. Stops with no point are skipped rather
           than counted as zero miles, which would pull the service median
           up with somebody's forty-mile leg. */
        sql: `SELECT rs.run_id, o.delivered_at, o.lat, o.lng
              FROM run_stops rs JOIN orders o ON o.id = rs.order_id
              WHERE rs.project_id = ? AND o.delivered_at IS NOT NULL AND o.delivered_at >= ?
                AND o.lat IS NOT NULL AND o.lng IS NOT NULL
              ORDER BY rs.run_id, o.delivered_at`,
        args: [projectId, since],
    });

    const short: number[] = [];
    const long: Array<{ miles: number; minutes: number }> = [];
    let lastRun: number | null = null;
    let lastAt = 0;
    let lastPoint: { lat: number; lng: number } | null = null;

    for (const row of rs.rows) {
        const runId = Number(row['run_id']);
        const at = Date.parse(String(row['delivered_at']));
        const point = { lat: Number(row['lat']), lng: Number(row['lng']) };
        if (Number.isFinite(at) && runId === lastRun && lastAt > 0 && lastPoint !== null) {
            const minutes = Math.round((at - lastAt) / 60000);
            /* The same two cuts minutesPerStop makes, for the same reasons:
               zero is two stops typed together, over two hours is lunch. */
            if (minutes > 0 && minutes <= 120) {
                const miles = haversineMiles(lastPoint, point);
                if (miles < SHORT_LEG_MILES) short.push(minutes);
                else if (miles >= LONG_LEG_MILES) long.push({ miles, minutes });
            }
        }
        lastRun = runId;
        lastAt = Number.isFinite(at) ? at : 0;
        lastPoint = Number.isFinite(point.lat) && Number.isFinite(point.lng) ? point : null;
    }

    if (short.length < MIN_LEG_SAMPLES || long.length < MIN_LEG_SAMPLES) return null;

    const serviceMinutes = median(short);
    /* Only legs where there is travel time left to price. A leg that took
       less than the service median is somebody catching up on paperwork,
       not a car going infinitely fast. */
    const speeds = long
        .filter((l) => l.minutes > serviceMinutes)
        .map((l) => l.miles / ((l.minutes - serviceMinutes) / 60));
    if (speeds.length < MIN_LEG_SAMPLES) return null;

    const milesPerHour = median(speeds);
    if (!(milesPerHour > 0)) return null;

    return { serviceMinutes, milesPerHour, shortLegs: short.length, longLegs: long.length };
}

/** Minutes a round of `stops` covering `miles` is likely to take. */
export function roundMinutes(cost: RoundCost, stops: number, miles: number | null): number {
    const driving = miles === null ? 0 : (miles / cost.milesPerHour) * 60;
    return Math.round(stops * cost.serviceMinutes + driving);
}

export interface EtaInput {
    projectId: number;
    orderId: number;
    status: string;
    /** Set once the courier is at the door. */
    arrivedAt: string | null;
    /** Set when the medication left the counter. */
    pickupAt: string | null;
}

/**
 * True when there is nothing left to estimate: the courier is at the door, or
 * the delivery is closed.
 *
 * Its own predicate because it is asked twice for different reasons -- once
 * to decide, and once BEFORE any lookup so that a page of yesterday's
 * deliveries costs no queries at all. Two copies of this test is how a list
 * ends up estimating an arrival for something delivered last Tuesday.
 */
export function settled(input: EtaInput): boolean {
    return input.arrivedAt !== null
        || input.status === 'delivered'
        || input.status === 'failed'
        || input.status === 'cancelled';
}

/** Where a stop sits in its run. */
export interface Placement {
    /** Stops earlier in the same run that nobody has closed yet. */
    stopsAhead: number;
}

/**
 * ─────────────────────────────────────────────────────────────────────────
 * THE DECISION, IN ONE PLACE.
 *
 * Every refusal described in the header is made here and nowhere else, so the
 * figure a pharmacist sees against a row on a list of forty deliveries and
 * the figure they see having opened that row are the same figure, reached the
 * same way. The callers differ only in how they fetch: one delivery at a
 * time, or five hundred in three queries.
 *
 * `placement` null means no run. `perStop` null means not enough history.
 * Both are refusals, and neither is zero.
 */
export function etaFrom(input: EtaInput, placement: Placement | null, perStop: number | null): Eta {
    /* Already there. Saying "about 6 minutes" while a courier stands at the
       door reads as broken. */
    if (settled(input)) return refuse('arrived');
    if (!placement) return refuse('no_run');
    /* Before pickup there is no journey to be part of, only a plan. */
    if (input.pickupAt === null) return refuse('not_collected');

    const { stopsAhead } = placement;
    if (perStop === null) return refuse('no_history', stopsAhead);

    /* Plus one for this stop's own drive: a courier with nothing ahead of
       them is still travelling to the door. */
    const minutes = (stopsAhead + 1) * perStop;
    if (minutes > MAX_USEFUL_MINUTES) return refuse('too_far', stopsAhead);

    return {
        minutes,
        stopsAhead,
        basis: 'estimated',
        /* Said in terms of the queue, not as a clock time. A clock time reads
           like a promise, and this is an average multiplied by a position. */
        note: stopsAhead === 0
            ? `On the way now; a stop has been taking about ${perStop} minutes.`
            : `${stopsAhead} ${stopsAhead === 1 ? 'stop' : 'stops'} ahead of it, at about ${perStop} minutes a stop.`,
    };
}

/** How many ids to put in one IN list. Well under any variable limit, and the
 *  list above this caps at 500 rows anyway. */
const IN_CHUNK = 400;

/* ─────────────────────────────────────────────────────────────────────────
 * THE MEDIAN IS CACHED, BECAUSE THE PORTAL ASKS EVERY TWENTY SECONDS.
 *
 * minutesPerStop reads every completed stop in the last 28 days. For
 * University Health that is in the region of sixteen thousand rows, and the
 * client portal is a live page that reloads on a 20-second timer for every
 * pharmacy that has it open. Putting the estimate on the list without this
 * turned one figure into roughly half a million rows a minute crossing the
 * connection, which is slow, and on Turso is also metered.
 *
 * A median over four weeks does not move between one poll and the next. Ten
 * minutes stale is invisible to a pharmacist and a hundredth of the reads.
 *
 * ONLY A REAL ANSWER IS CACHED. A null means "not enough completed stops to
 * learn from", which is precisely the state that changes the moment a project
 * starts delivering -- and a project with too little history to measure is
 * also one whose scan is cheap, so nothing is gained by holding on to it.
 *
 * KEYED ON THE WINDOW AS WELL AS THE PROJECT. `now` is a parameter, and a
 * caller asking about a different four weeks is asking a different question.
 * Tests pass an explicit date for exactly that reason.
 */
const MEDIAN_TTL_MS = 10 * 60 * 1000;
const medians = new Map<number, { at: number; minutes: number }>();

/** The median, from this process if it was asked recently enough.
 *
 *  EXPORTED SINCE 29 NOVEMBER 2026 for the Cluster dialog's hours column.
 *  A round's estimated length is its stop count times this, and the figure
 *  has to be the one the portal already quotes patients -- two different
 *  "how long does a stop take" in one system is how a dispatcher and a
 *  pharmacist end up disagreeing about the same round. */
export async function cachedMinutesPerStop(client: Client, projectId: number, now: Date): Promise<number | null> {
    const hit = medians.get(projectId);
    if (hit && Math.abs(now.getTime() - hit.at) < MEDIAN_TTL_MS) return hit.minutes;
    const fresh = await minutesPerStop(client, projectId, now);
    if (fresh !== null) medians.set(projectId, { at: now.getTime(), minutes: fresh });
    return fresh;
}

/** Drop what has been remembered. For tests, and for a caller that has just
 *  changed history out from under it. */
export function forgetMedians(): void {
    medians.clear();
}

const chunked = <T>(xs: readonly T[], n: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
    return out;
};

/**
 * The run and sequence each of these orders currently sits at.
 *
 * Ascending id with the last write winning, which is the newest row. The
 * single-delivery lookup said `ORDER BY rs.id DESC LIMIT 1` and this is the
 * same rule for many orders at once.
 *
 * In practice neither rule decides anything: `run_stops_order_unique`
 * (drizzle/0010) is a UNIQUE INDEX on (project_id, order_id), so an order is
 * in at most one run and there is never a second row to choose between. Kept
 * deliberate rather than tidied away, because if that index is ever relaxed
 * to let a delivery be replanned, this should pick the newer plan rather than
 * whichever row the engine happened to hand back first.
 */
async function placementsOf(
    client: Client, projectId: number, orderIds: readonly number[],
): Promise<Map<number, { runId: number; sequence: number }>> {
    const found = new Map<number, { runId: number; sequence: number }>();
    for (const batch of chunked(orderIds, IN_CHUNK)) {
        const rs = await client.execute({
            sql: `SELECT order_id, run_id, sequence FROM run_stops
                  WHERE project_id = ? AND order_id IN (${batch.map(() => '?').join(',')})
                  ORDER BY id`,
            args: [projectId, ...batch],
        });
        for (const row of rs.rows) {
            found.set(Number(row['order_id']), {
                runId: Number(row['run_id']), sequence: Number(row['sequence']),
            });
        }
    }
    return found;
}

/** The sequence numbers still open on each of these runs, so a stop's queue
 *  position is counted in memory rather than with a query per delivery. */
async function openSequences(
    client: Client, projectId: number, runIds: readonly number[],
): Promise<Map<number, number[]>> {
    const byRun = new Map<number, number[]>();
    for (const batch of chunked(runIds, IN_CHUNK)) {
        const rs = await client.execute({
            sql: `SELECT rs.run_id, rs.sequence FROM run_stops rs JOIN orders o ON o.id = rs.order_id
                  WHERE rs.project_id = ? AND rs.run_id IN (${batch.map(() => '?').join(',')})
                    AND o.status NOT IN ('delivered', 'failed', 'cancelled')`,
            args: [projectId, ...batch],
        });
        for (const row of rs.rows) {
            const run = Number(row['run_id']);
            const seqs = byRun.get(run) ?? [];
            seqs.push(Number(row['sequence']));
            byRun.set(run, seqs);
        }
    }
    return byRun;
}

/**
 * How far away a whole page of deliveries is.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THREE QUERIES, NOT THREE PER ROW.
 *
 * The single-delivery version cost three round trips, which is nothing when a
 * pharmacist opens one delivery and 1,500 when the portal lists five hundred.
 * A tracking page that takes eleven seconds is a tracking page nobody leaves
 * open, and a pharmacy watching a dozen deliveries is the entire point of it.
 *
 * So: the median stop time once for the project, the run placements for every
 * order in one IN list, and the open stops on the runs those touch in
 * another. The queue position is then counted in memory. Deliveries that are
 * already finished cost nothing: `settled` answers them before any lookup.
 *
 * Returns an entry for EVERY id asked about -- a missing key would read as
 * "no estimate" to one caller and crash another.
 */
export async function etasFor(
    client: Client, projectId: number, inputs: readonly EtaInput[], now = new Date(),
): Promise<Map<number, Eta>> {
    const out = new Map<number, Eta>();
    const live: EtaInput[] = [];
    for (const input of inputs) {
        if (settled(input)) out.set(input.orderId, etaFrom(input, null, null));
        else live.push(input);
    }
    if (live.length === 0) return out;

    const placements = await placementsOf(client, projectId, live.map((i) => i.orderId));

    /* Only learn the median when something could actually use it. A page of
       deliveries still sitting on the counter should not pay for a 28-day
       scan of every completed stop to be told "not yet collected". */
    const estimable = live.filter((i) => i.pickupAt !== null && placements.has(i.orderId));
    const perStop = estimable.length > 0 ? await cachedMinutesPerStop(client, projectId, now) : null;
    const open = estimable.length > 0
        ? await openSequences(client, projectId, [...new Set(estimable.map((i) => placements.get(i.orderId)!.runId))])
        : new Map<number, number[]>();

    for (const input of live) {
        const mine = placements.get(input.orderId);
        if (!mine) { out.set(input.orderId, etaFrom(input, null, perStop)); continue; }
        const ahead = (open.get(mine.runId) ?? []).filter((seq) => seq < mine.sequence).length;
        out.set(input.orderId, etaFrom(input, { stopsAhead: ahead }, perStop));
    }
    return out;
}

/**
 * How far away one delivery is.
 *
 * Through the batch, so there is one lookup rule as well as one decision. For
 * a single order this is the same three queries it always was.
 */
export async function etaFor(client: Client, input: EtaInput, now = new Date()): Promise<Eta> {
    const got = await etasFor(client, input.projectId, [input], now);
    /* etasFor answers every id it is given, so the fallback is unreachable.
       It is here because a type cannot know that. */
    return got.get(input.orderId) ?? refuse('no_run');
}
