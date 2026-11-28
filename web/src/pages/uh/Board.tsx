/* The dispatch board.
 *
 * The screen a dispatcher watches during the noon wave: the unassigned pool
 * on the left grouped by pharmacy, one lane per courier on the right, and
 * the time remaining on every card.
 *
 * Two decisions worth knowing about.
 *
 * Dragging is an enhancement, not the mechanism. Every assignment is also
 * reachable through a select and a button, because a drag-only board cannot
 * be used with a keyboard and a dispatcher on a headset during a 273-stop
 * wave is not always holding a mouse. The select is the accessible path and
 * the one the tests drive; drag calls the same function.
 *
 * Polling is paused while the tab is hidden. A board left open overnight
 * would otherwise ask the server for every patient address for the day, four
 * times a minute, into an empty room.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { clockFor } from '../../lib/when';
import { Loading } from '../../app/Loading';
import { Section } from '../../app/Section';
import { Pager, usePaged, PAGE_SIZE } from '../../app/Pager';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { slaLabel, type Sla } from './Orders';
import { PharmacyFilter, usePharmacies } from './PharmacyFilter';
import { mergeBoard, type BoardView, type BoardWire, type SiteRef } from '../../lib/board';
/* Shared with the take-an-order panel, so the warning before something
   unrecoverable is worded once. See DeleteOrder.tsx. */
import { DeleteOrderControl, describeRemoval, type Removed } from './DeleteOrder';

const POLL_MS = 15_000;

/* How often a poll asks for the whole board rather than a delta. Ten polls is
 * two and a half minutes. The membership arrives complete every time, so this
 * is not what keeps the board correct; it is what makes a mistake in the
 * cursor logic self-correcting rather than permanent. */
const FULL_EVERY = 10;

interface BoardOrder {
    id: number; siteId: number; externalRef: string; serviceType: string;
    recipientName: string; address: string; city: string; zip: string;
    zone: number | null; status: string; dueAt: string | null;
    assignedTo: string | null; signatureRequired: boolean; sla: Sla;
}

interface Position {
    lat: number; lng: number; at: string; minutesAgo: number;
    fresh: boolean; event: string; orderId: number | null;
}

interface Courier {
    username: string; name: string; lastSeenAt: string | null;
    minutesSinceSeen: number | null; present: boolean;
    /* Whether a shift is OPEN, from the shifts table -- not inferred from
       recent activity, which is what `present` means. See the note on
       courierNote(): the board used to print one as the other. */
    onShift: boolean; shiftStartedAt: string | null;
    /** Their standing pharmacy, or null for a floater. */
    homeSiteId: number | null;
    /** Other counters they may be given work for. See the picker below:
     *  one driver is based at Vida and runs Wheatley as part of the same
     *  round, and nobody is based at Wheatley at all. */
    alsoCovers: number[];
    /** On shift under a membership that is not courier or lead. */
    offRoster: boolean;
    /** Disabled mid-shift. They may still be carrying. */
    inactive: boolean;
    /** Where they were when they last sent an event. Null if never. */
    position: Position | null;
}


interface Activity {
    id: number; at: string; minutesAgo: number; actor: string; courierName: string;
    type: string; orderId: number; externalRef: string; recipientName: string;
    orderStatus: string; reason: string; note: string; hasPosition: boolean;
}

interface Lane {
    run: { id: number; courierUsername: string; serviceDate: string; label: string; status: string; startedAt: string | null };
    courier: Courier;
    /** Put back by lib/board.ts from the ids the server sent. */
    stops: Array<{ sequence: number; order: BoardOrder }>;
    currentStop: { sequence: number; order: BoardOrder } | null;
    counts: { total: number; remaining: number; done: number; overdue: number };
}

/* ONE PROPOSED CLUSTER, from GET /runs/propose.
 *
 * Nearby stops off one counter. Not a run: nothing exists until a
 * dispatcher puts a driver on it, which is the whole point of the panel. */
interface PlanCluster {
    kind: 'stat' | 'standard';
    orderIds: number[];
    zips: string[];
    siteIds: number[];
    earliestDueAt: string | null;
}

interface Plan {
    serviceDate: string;
    runs: PlanCluster[];
    unplaced: Array<{ orderId: number; why: string }>;
    notes: string[];
    driversNeeded: number;
    /** Parallel to `runs`. The planner's pick, to preselect. Never binding. */
    suggested: Array<{ username: string; name: string; why: string } | null>;
}

/* The board as this page renders it.
 *
 * A poll no longer carries the cards inside the lanes and the pool; they
 * arrive in a map keyed by id, and with a cursor only the ones that moved
 * arrive at all. lib/board.ts puts them back, so everything below this line
 * sees the same shape it always did. The only thing that changed up here is
 * where the shape is defined. */
type BoardData = BoardView<BoardOrder, Courier, Activity> & {
    summary: { total: number; unassigned: number; assigned: number; inTransit: number; delivered: number; failed: number; overdue: number; dueSoon: number };
    couriers: Courier[];
    idleCouriers: Courier[];
    activity: Activity[];
    lanes: Lane[];
};

/** Addendum 1's dry-run codes, in words a dispatcher would use out loud. */
const REASON_LABEL: Record<string, string> = {
    recipient_not_located: 'could not find the recipient',
    incorrect_address: 'address is wrong',
    no_access: 'could not get access',
    incomplete_shipment: 'shipment incomplete',
    refused: 'recipient refused it',
    other: 'other',
};

/* Each label is the MIDDLE of a sentence: courier, label, then the
 * recipient as a link. So every one of these has to read straight into a
 * person's name.
 *
 * `picked_up` was 'collected', so the feed read "<courier> collected
 * <patient>" -- a sentence about collecting the patient. What actually
 * happened is that the courier took that patient's package from the
 * pharmacy counter, and the line now says so. It is longer than the
 * others and that is the right trade: this is the one event in the chain
 * where the thing handed over and the person named are different. */
const EVENT_LABEL: Record<string, string> = {
    picked_up: 'received the package at the pharmacy for',
    arrived: 'arrived at', delivered: 'delivered to',
    attempted: 'could not deliver to', returned: 'returned', note: 'noted',
};

const since = (minutes: number): string => {
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    return `${Math.round(minutes / 60)} h ago`;
};

/** A position is evidence about a moment. The age is never dropped. */
function positionLabel(p: Position): string {
    return `last seen ${since(p.minutesAgo)}${p.fresh ? '' : ' (old)'}`;
}

/* WHAT TO PUT AFTER A COURIER'S NAME.
 *
 * This used to be `c.present ? '' : ' (not on shift)'`, and `present` means
 * "used the app in the last ten minutes". So a driver who was on shift and
 * mid-drive, phone in a pocket for eleven minutes, was labelled as not
 * working -- and a dispatcher looking for somebody to take a STAT would pass
 * over the nearest person on the strength of it.
 *
 * Three states now, because there are three:
 *
 *   not on shift          not working today. Do not assign.
 *   on shift, quiet       working; their phone has not spoken to us for a
 *                         while. Assignable, but ring rather than assume.
 *   on shift, seen        working and in touch. Nothing to say.
 */
/* Takes a partial courier, because the proposal's picker offers names the
   board may not be holding a full record for -- somebody the server staffed
   from the shift roster who has since picked up a run. An absent `onShift`
   is unknown, not false: "(not on shift)" beside a driver the server just
   planned around would be the misleading label this function exists to
   avoid. See the note on the presence query in modules/uh/board.ts. */
function courierNote(c: Partial<Courier>): string {
    if (c.onShift === undefined) return '';
    if (!c.onShift) return ' (not on shift)';
    if (!c.present) return ` (on shift, last seen ${seenLabel(c as Courier)})`;
    return '';
}

function seenLabel(c: Courier): string {
    if (c.minutesSinceSeen === null) return 'never signed in';
    if (c.minutesSinceSeen < 1) return 'just now';
    if (c.minutesSinceSeen < 60) return `${c.minutesSinceSeen} min ago`;
    return `${Math.round(c.minutesSinceSeen / 60)} h ago`;
}

export function Board() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);
    /* The project's zone, not this laptop's. The header says America/Chicago
       and the times beside it have to agree with it. */
    const clock = clockFor(useProjectTimezone(code));
    const [params, setParams] = useSearchParams();

    const [data, setData] = useState<BoardData | null>(null);
    const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string; details?: string[] } | null>(null);
    const [busy, setBusy] = useState(false);
    const [dragging, setDragging] = useState<number | null>(null);
    const [stale, setStale] = useState(false);
    const [newRunCourier, setNewRunCourier] = useState('');
    /* Eighteen on paper. A dispatcher with fifteen on shift needs to see
       what fifteen looks like before they start ringing people, so it is a
       box on the screen and not a setting in a file. */
    /* Typed by hand until 17 October, defaulting to eighteen -- the number in
       the contract rather than the number standing in a car park. Proposing a
       wave for eighteen drivers when five are on shift produces a plan that
    /* Narrows the lanes below. Not in the URL: it is a glance at one
       driver during a wave, not a view somebody links to. */
    const [laneFilter, setLaneFilter] = useState('');

    /* THE PLANNER HOOKS SIT WITH THE OTHERS, ABOVE THE EARLY RETURN.
       Declared where the handlers are instead, they come after the
       'Project not available' return and React counts a different
       number of hooks on the two renders. It fails as "Rendered more
       hooks than during the previous render" and takes the whole
       board down, not just the panel. */
    const [plan, setPlan] = useState<Plan | null>(null);
    const [planPick, setPlanPick] = useState<Record<number, string>>({});
    const [planTaken, setPlanTaken] = useState<number[]>([]);
    const [planRoad, setPlanRoad] = useState(false);
    const pollRef = useRef<number | null>(null);
    /* The cards we already hold, and the cursor that says what we have seen.
       Refs rather than state: a poll reads and replaces both, and making them
       state would re-run the effect that polls and restart the interval every
       fifteen seconds. */
    const cardsRef = useRef<ReadonlyMap<number, BoardOrder>>(new Map());
    const cursorRef = useRef<string | null>(null);
    /* A full load every so often regardless, so that any drift between what
       we hold and what is really there corrects itself without anybody
       noticing. The membership arriving whole on every poll means drift
       should be impossible; this is for the case where it is not. */
    const pollsRef = useRef(0);

    const base = `/api/projects/${code}/uh`;
    const query = params.toString();

    const load = useCallback(async (full = false) => {
        try {
            /* Every tenth poll asks for the whole board, which at fifteen
               seconds is about every two and a half minutes. */
            const wantsFull = full || cursorRef.current === null || pollsRef.current % FULL_EVERY === 0;
            const parts = [query, wantsFull ? '' : `since=${encodeURIComponent(cursorRef.current!)}`]
                .filter(Boolean).join('&');
            const wire = await api<BoardWire<BoardOrder, Courier, Activity>>(`${base}/board${parts ? `?${parts}` : ''}`);

            const merged = mergeBoard(wire, cardsRef.current);
            cardsRef.current = merged.cards;
            cursorRef.current = merged.cursor;
            pollsRef.current += 1;
            setData(merged.view as BoardData);
            setStale(false);

            /* A card the membership named and we do not hold. Not a gap to
               draw: ask again for everything, immediately. See lib/board.ts
               for why this is better than a placeholder. */
            if (merged.missing.length > 0 && !wantsFull) {
                cursorRef.current = null;
                void load(true);
            }
        } catch (err) {
            /* Say the board has stopped updating rather than leaving a
               dispatcher reading minute-old numbers as if they were live.
               During a wave that is the difference between a late delivery
               and a missed one. */
            setStale(true);
            setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Could not load the board' });
        }
    }, [base, query]);

    /* A filter change rebuilds `load`, and the cache behind it belongs to the
       previous filter: a board scoped to one pharmacy holds none of the cards
       the unscoped one will reference. Dropping the cursor here makes the
       next call a full load. */
    useEffect(() => {
        cardsRef.current = new Map();
        cursorRef.current = null;
        pollsRef.current = 0;
        void load(true);
    }, [load]);

    useEffect(() => {
        const tick = () => { if (!document.hidden) void load(); };
        pollRef.current = window.setInterval(tick, POLL_MS);
        // Catch up immediately when the tab comes back, rather than showing a
        // stale board until the next interval.
        document.addEventListener('visibilitychange', tick);
        return () => {
            if (pollRef.current !== null) window.clearInterval(pollRef.current);
            document.removeEventListener('visibilitychange', tick);
        };
    }, [load]);


    /* Above every early return: hooks run in the same order every render.
       The feed only. The pool groups and the lanes hold a page each of their
       own, in PoolGroup and LaneStops, because one page number shared across
       nine pharmacies would turn to page 2 for all of them at once. */
    const pagedFeed = usePaged(data?.activity ?? []);
    /* The driver lanes. Three fitted on a screen and twenty-three do not:
       each lane is a card carrying every stop on the run, so the contract's
       full fleet is several thousand pixels of scroll with the lane you
       want as likely to be at the bottom as the top.

       Filtered before paged, so the count under the pager is the count of
       what matches rather than of the whole board. Matching on the driver's
       name and on the run's label, which is where "Wave 3" and "STAT" live
       -- the two things a dispatcher says out loud when looking for one. */

    /* ─── THE FILTERS AT THE TOP NARROW THE DRIVERS TOO (23 November 2026)
     *
     * Choose a pharmacy and the header, the pool and every stop on every
     * lane narrow to it -- the server applies the filter to the ORDERS, and
     * a lane's stops are orders. The lanes themselves did not narrow,
     * because a run belongs to a DRIVER and not to a counter, so there was
     * nothing on a run row to filter by.
     *
     * The result on screen was a column of drivers reading "0 of 0 done"
     * under a pharmacy they do not serve: at the Texas Diabetes Institute,
     * two names with nothing on them above the one name with seventeen. A
     * dispatcher scrolling that is reading the roster, not the board.
     *
     * So a lane whose stops have all been filtered away is not drawn. The
     * test is counts.total, which the server computes AFTER applying the
     * filter, so this says exactly "this driver has nothing matching what
     * you asked for" and nothing else.
     *
     * TWO THINGS IT DELIBERATELY DOES NOT DO.
     *
     * With no filter set, nothing is hidden -- including a run with no
     * stops on it at all, which is a driver waiting for work and is the
     * drop target for giving them some.
     *
     * And it hides lanes from the SCREEN only. data.lanes is left whole,
     * because targetsFor() reads it to decide who may be offered a card at
     * a counter, and that question is about the driver's home pharmacy
     * rather than about what they happen to be carrying. Narrowing the list
     * it reads would quietly take drivers out of the assignment dropdown,
     * which is the opposite of the problem being fixed.
     *
     * TRUNCATION IS NOT AN EMPTY LANE. Past the card cap the server drops
     * settled work first, so a finished driver's stops can be missing from
     * a response that is honest about it. Hiding them then would turn a
     * stated gap into a disappearance, so nothing is hidden while the board
     * says it is carrying a subset. */
    const narrowed = ['siteId', 'serviceType', 'zone'].some((k) => (params.get(k) ?? '') !== '');
    const carryingAll = data?.carrying.truncated !== true;
    const hasWorkHere = (l: Lane) => !narrowed || !carryingAll || l.counts.total > 0;
    /** Every lane the filters leave standing, before the Find a driver box
     *  narrows it further. The box's own threshold counts this rather than
     *  what it has already matched, or typing a letter would make the box
     *  that did the typing disappear. */
    const lanesOnBoard = (data?.lanes ?? []).filter(hasWorkHere);
    const laneMatches = lanesOnBoard.filter((l) => {
        const q = laneFilter.trim().toLowerCase();
        if (q === '') return true;
        return l.courier.name.toLowerCase().includes(q)
            || l.courier.username.toLowerCase().includes(q)
            || l.run.label.toLowerCase().includes(q);
    });
    /** Drivers on the board with nothing matching the filters. Said out
     *  loud below: a row that vanishes without a word is how a board starts
     *  being mistrusted. */
    const laneElsewhere = (data?.lanes ?? []).length - lanesOnBoard.length;
    const pagedLanes = usePaged(laneMatches);

    /* NARROWED BY THE DAY THE BOARD IS SHOWING, which is the one in the box
       until the first response names it. Undefined until then, so the first
       list is every pharmacy and the second is the day's -- the board is
       already a screen that fills in as answers arrive, and a filter that
       waited for a date would be empty at the moment somebody reaches for
       it. See PharmacyFilter.

       ABOVE THE EARLY RETURN, like every other hook on this screen: below
       it, a member without this project renders one fewer hook than the
       render before and React tears the component down. */
    const onDay = (params.get('serviceDate') ?? '') || data?.serviceDate || '';
    const sites = usePharmacies(code, onDay === '' ? undefined : { from: onDay, to: onDay });

    if (!project) {
        return (<><h1>Project not available</h1><Link className="izy-btn secondary" to="/">Back to projects</Link></>);
    }

    const set = (key: string, value: string) => {
        const next = new URLSearchParams(params);
        if (value === '') next.delete(key); else next.set(key, value);
        setParams(next, { replace: true });
    };
    const get = (key: string) => params.get(key) ?? '';


    async function act(fn: () => Promise<unknown>, ok: string) {
        setBusy(true);
        setMsg(null);
        try {
            await fn();
            setMsg({ kind: 'ok', text: ok });
            await load();
        } catch (err) {
            setMsg(err instanceof ApiError
                ? { kind: 'error', text: err.message, details: err.details }
                : { kind: 'error', text: 'That did not work' });
        } finally {
            setBusy(false);
        }
    }

    /* ── WHO MAY DESTROY AN ORDER FROM HERE.
     *
     * The same pair the server allows -- requireProjectRole('admin','lead')
     * on DELETE /orders/:id -- and the same pair the take-an-order panel
     * already offers it to. Three screens agreeing by accident is how they
     * stop agreeing, so this is written as the thing it is: not "admin",
     * which is what was asked for in words, but dispatch, which is what the
     * route enforces. Offering it to a lead the server refuses would draw a
     * button that 403s, and a button that 403s reads as a broken product
     * rather than as a permission somebody does not have.
     *
     * A courier never sees the board at all; a pharmacy may raise an order
     * and read its own back, and destroying one is not theirs to do. */
    const canDelete = project?.role === 'admin' || project?.role === 'lead';

    /** Destroy one waiting order. There is no undo and no cancel here.
     *
     * NOT act(), because the sentence afterwards is not a constant: what a
     * person needs told is what went WITH it -- an invoice now short a
     * line, photographs gone from the bucket -- and only the response
     * knows. describeRemoval builds it, shared with the order panel so the
     * two screens cannot drift on how a deletion is reported.
     *
     * It reloads the board rather than splicing the card out, exactly as
     * assign does: deleting the last order on a planned run empties the
     * run, and the board should show what is there rather than what this
     * screen believes is left. */
    const remove = async (order: BoardOrder) => {
        setBusy(true);
        setMsg(null);
        try {
            const gone = await api<Removed>(`${base}/orders/${order.id}`, { method: 'DELETE', json: {} });
            setMsg({ kind: 'ok', text: describeRemoval(gone) });
            await load();
        } catch (err) {
            setMsg(err instanceof ApiError
                ? { kind: 'error', text: err.message, details: err.details }
                : { kind: 'error', text: 'Could not delete that order' });
        } finally {
            setBusy(false);
        }
    };

    /** Put an order on a run, or on a driver who has not got one yet.
     *
     * The target is `run:<id>` or `courier:<username>`, because the dropdown
     * now offers both and a bare number could not tell them apart.
     * allowMove covers dragging between lanes. */
    /* ONE WAY TO HAND STOPS TO SOMEBODY, used by the pool card and by the
       planner below. It was inlined into assign() while the panel was off
       the board; a second copy for the panel is the "second place for the
       rules to drift" that got the FIRST planner deleted. */
    const sendTo = async (orderIds: number[], target: string, label: string) => {
        const refused = (r: unknown) => (r as { rejected?: Array<{ error?: string }> }).rejected ?? [];
        const stop = (r: unknown) => {
            const no = refused(r);
            if (no.length > 0) throw new ApiError(409, no[0]?.error ?? 'Could not assign that order');
        };

        if (target.startsWith('courier:')) {
            /* ONE CALL, NOT TWO. The create endpoint takes its stops with
               it, so there is no window in which a run exists with
               nothing on it because the second request failed -- which
               would leave an empty lane on the board and the card still
               in the pool, looking like the assignment simply vanished. */
            stop(await api(`${base}/runs`, {
                method: 'POST',
                json: {
                    courierUsername: target.slice('courier:'.length),
                    label,
                    serviceDate: data?.serviceDate,
                    orderIds,
                },
            }));
            return;
        }

        const runId = Number(target.slice('run:'.length));
        stop(await api(`${base}/runs/${runId}/stops`, {
            method: 'POST', json: { orderIds, allowMove: true },
        }));
    };

    const assign = (orderId: number, target: string) => act(
        () => sendTo([orderId], target, 'Wave'),
        `Order ${orderId} assigned.`,
    );

    /* ───────────────────────────── the wave planner, third time
     *
     * BUILT AND REMOVED TWICE BEFORE, the second time on the owner's
     * instruction the day it shipped, with the note where it used to sit
     * saying to ask before writing it again. Asked and answered on
     * 28 November 2026: build it.
     *
     * Everything the second attempt did right is kept, because the first
     * one was deleted for the opposite of each:
     *
     *   no picker of its own -- every dropdown is targetsFor(), the same
     *   list the pool offers for a single card;
     *
     *   it creates nothing new -- assigning a cluster is sendTo(), the same
     *   call, custody event and audit trail as the pool;
     *
     *   nothing moves until somebody presses a button on ONE cluster.
     *   Grouping stops is arithmetic; deciding who drives is the judgement
     *   University Health took back on 2 November when auto-assign went
     *   off, and a panel that assigned a whole wave would take it again.
     *
     * Keyed by the cluster's FIRST ORDER ID, never by position: an index
     * shifts when a cluster is taken and would carry somebody else's chosen
     * driver onto a different pile of stops.
     *
     * WHAT IS NEW is the clustering choice. `road` divides a counter's
     * stops by real driving distance instead of by ZIP; see
     * modules/uh/cluster-road.ts. It is a toggle rather than the default so
     * the two can be compared, and it falls back to the ZIP plan with a
     * note when routing is not configured.
     */

    const clusterKey = (c: PlanCluster) => c.orderIds[0] ?? -1;

    /** The planner names a DRIVER; the dropdown offers runs and drivers.
     *
     *  A "courier:<username>" value is wrong for somebody who is already out
     *  on a lane -- that option does not exist, the select falls blank, and
     *  the preselection silently does nothing. So the lane they are already
     *  driving is looked for FIRST and the idle option only as a fallback.
     *
     *  targetsFor() used to expose `username` and no longer does, so the
     *  lane is found through data.lanes rather than through the option
     *  list. Preselection is a convenience and never binding: when neither
     *  is found the dispatcher simply picks from the dropdown. */
    const optionFor = (siteId: number, username: string | null): string => {
        if (username === null) return '';
        const options = targetsFor(siteId);
        const lane = (data?.lanes ?? []).find((l) => l.courier.username === username);
        const asRun = lane ? options.find((o) => o.value === `run:${lane.run.id}`) : undefined;
        if (asRun) return asRun.value;
        return options.find((o) => o.value === `courier:${username}`)?.value ?? '';
    };

    const planWave = () => {
        const site = sites.find((x) => String(x.id) === get('siteId'));
        if (!site) return Promise.resolve();
        const day = get('serviceDate') || data?.serviceDate || '';
        return act(
            async () => {
                const got = await api<Plan>(
                    `${base}/runs/propose?site=${encodeURIComponent(site.code)}`
                    + (day ? `&serviceDate=${encodeURIComponent(day)}` : '')
                    + (planRoad ? '&clustering=road' : ''),
                );
                setPlan(got);
                setPlanTaken([]);
                setPlanPick(Object.fromEntries(got.runs.map((c, i) => [
                    clusterKey(c),
                    optionFor(site.id, got.suggested[i]?.username ?? null),
                ])));
            },
            'Planned.',
        );
    };

    const assignCluster = (cluster: PlanCluster) => {
        const key = clusterKey(cluster);
        const target = planPick[key] ?? '';
        if (target === '') return Promise.resolve();
        const n = cluster.orderIds.length;
        return act(
            async () => {
                await sendTo(cluster.orderIds, target, cluster.kind === 'stat' ? 'STAT' : 'Wave');
                /* Struck off the moment it becomes a real run. Leaving it
                   there invites a second press, and the second press would
                   move the same stops onto somebody else -- which the
                   server would allow, because by then they are an ordinary
                   assigned order being reassigned. */
                setPlanTaken((taken) => [...taken, key]);
            },
            `${n} ${n === 1 ? 'stop' : 'stops'} assigned.`,
        );
    };

    const unassign = (orderId: number, runId: number) => act(
        () => api(`${base}/runs/${runId}/stops/${orderId}`, { method: 'DELETE' }),
        `Order ${orderId} returned to the pool.`,
    );

    const autoSequence = (runId: number, strategy: 'nearest' | 'due' | 'road') => act(
        () => api(`${base}/runs/${runId}/sequence/auto`, { method: 'POST', json: { strategy } }),
        `Run ${runId} sequenced.`,
    );


    const startRun = () => act(
        () => api(`${base}/runs`, { method: 'POST', json: { courierUsername: newRunCourier, label: 'Wave', serviceDate: data?.serviceDate } }),
        `Run started for ${newRunCourier}.`,
    ).then(() => setNewRunCourier(''));

    /* THE POOL'S "Assign to..." IS A LIST OF LANES, AND IT USED TO BE ALL OF
     * THEM.
     *
     * The run-proposal picker below was narrowed to the counter's own drivers
     * on 2 November and this one was missed, which is the half that dispatch
     * actually uses: every card waiting at Wheatley offered every driver on
     * the board, including drivers based at counters on the other side of the
     * city. Reported 2 November as "still see all drivers in the dropdown".
     *
     * ON SHIFT AND MAPPED TO THAT PHARMACY, both. A lane exists because a run
     * was made, and a run outlives the shift that started it: a driver who
     * went home at two still has today's lane, and offering it at four hands
     * work to somebody who is not working.
     *
     * AND THE OTHER HALF, WHICH WAS MISSING UNTIL 3 NOVEMBER. A lane is a run
     * that already exists. A driver who has signed in, gone on shift and is
     * standing at the counter has no run yet, so a list built only from lanes
     * cannot contain them at all -- reported on 3 November as a driver who
     * was mapped to the counter and on shift, with only one other name in
     * the dropdown. He was not being filtered out by the pharmacy rule; he
     * was never a candidate, because the list was a list of runs wearing
     * drivers' names, and the other name was there only because that driver
     * happened to have started one.
     *
     * Picking a driver with no run starts one, with the card on it. That is
     * what choosing them meant. Sending a dispatcher to the Start a run panel
     * to make an empty run and then come back to fill it is ceremony, and it
     * is ceremony at the one moment they are busiest. */
    const targetsFor = (siteId: number) => {
        const mapped = (c: { homeSiteId: number | null; alsoCovers?: number[] }) =>
            c.homeSiteId === siteId || (c.alsoCovers ?? []).includes(siteId);

        const running = (data?.lanes ?? [])
            .filter((l) => l.courier.onShift === true && mapped(l.courier))
            .map((l) => ({
                value: `run:${l.run.id}`,
                label: `${l.courier.name}${l.run.label ? ` (${l.run.label})` : ''}`,
            }));

        /* idleCouriers is exactly "on the board, with no lane today", so
           these two lists cannot name the same person twice. */
        const free = (data?.idleCouriers ?? [])
            .filter((c) => c.onShift && mapped(c))
            .map((c) => ({ value: `courier:${c.username}`, label: `${c.name} — starts a run` }));

        return [...running, ...free];
    };

    /* ON SHIFT, FROM THE SHIFTS TABLE. Not `present`, which is "used the app
       in the last ten minutes" -- a driver halfway between two addresses is
       on shift and quiet, and both panels below would be wrong about them.
       See courierNote() for the same distinction on the lane pills. */
    const onShift = (data?.couriers ?? []).filter((c) => c.onShift);
    const onShiftCount = onShift.length;
    /* Somebody who can be given a run right now: on shift, without one,
       AND based at the pharmacy the board is filtered to.
     *
     * THE FILTER AT THE TOP NOW MEANS SOMETHING HERE TOO. This panel offered
     * every driver on shift anywhere, so a dispatcher working Wheatley was
     * shown eighteen names of whom one drives Wheatley -- the same complaint
     * as the assignment dropdown, in the one control that creates a run
     * rather than fills it.
     *
     * Home counter or cover, the same rule as targetsFor and the pool picker:
     * three places now answer "who may take this pharmacy’s work" and they
     * have to answer it the same way.
     *
     * UNFILTERED MEANS UNNARROWED. With no pharmacy chosen the board is
     * showing the whole contract, and so does this. */
    const startable = (data?.idleCouriers ?? [])
        .filter((c) => c.onShift)
        .filter((c) => {
            const wanted = Number(get('siteId'));
            if (!Number.isInteger(wanted) || wanted <= 0) return true;
            if (c.homeSiteId === wanted) return true;
            return (c.alsoCovers ?? []).includes(wanted);
        });

    if (data === null) return <div className="izy-card"><Loading label="Loading the board" /></div>;

    /* Couriers carrying more than one run today. Their lanes say which. */
    const runsPer = new Map<string, number>();
    for (const lane of data.lanes) {
        runsPer.set(lane.courier.username, (runsPer.get(lane.courier.username) ?? 0) + 1);
    }
    const twiceOver = new Set([...runsPer].filter(([, n]) => n > 1).map(([u]) => u));

    const s = data.summary;

    /* The pharmacy a run collects from, by name. `bySite` is every counter
       with work today, which is every counter a proposed run can name. */
    const siteNames = new Map(data.bySite.map((b) => [b.site.id, b.site.name]));
    const siteName = (id: number) => siteNames.get(id) ?? sites.find((x) => x.id === id)?.name ?? `site ${id}`;


    return (
        <>
            <h1>Dispatch board</h1>
            <p className="izy-sub">
                <Link to={`/projects/${code}`}>{project.name}</Link> · {data.serviceDate} · {data.timezone}
                {' · '}
                {stale
                    ? <span className="izy-stat-bad">not updating, last read at {clock(data.generatedAt)}</span>
                    : <span className="izy-muted">updated {clock(data.generatedAt)}, every 15 seconds</span>}
            </p>

            {msg && (
                <div className={`izy-alert ${msg.kind}`} role={msg.kind === 'error' ? 'alert' : 'status'}>
                    {msg.text}
                    {msg.details && msg.details.length > 0 && <ul>{msg.details.map((d) => <li key={d}>{d}</li>)}</ul>}
                </div>
            )}

            <div className="izy-card">
                <div className="izy-row">
                    <label className="izy-field">Day
                        <input type="date" value={get('serviceDate') || data.serviceDate} onChange={(e) => set('serviceDate', e.target.value)} />
                    </label>
                    <PharmacyFilter
                        sites={sites}
                        value={get('siteId')}
                        onChange={(v) => { set('siteId', v); }}
                        anyLabel="any"
                    />
                    <label className="izy-field">Service
                        <select value={get('serviceType')} onChange={(e) => set('serviceType', e.target.value)}>
                            <option value="">any</option>
                            <option value="scheduled">scheduled</option>
                            <option value="stat">STAT</option>
                            <option value="adhoc">ad hoc</option>
                        </select>
                    </label>
                    <label className="izy-field">Zone
                        <select value={get('zone')} onChange={(e) => set('zone', e.target.value)}>
                            <option value="">any</option>
                            {[1, 2, 3, 4, 5].map((z) => <option key={z} value={z}>Zone {z}</option>)}
                            <option value="out_of_area">out of area</option>
                        </select>
                    </label>
                    <button className="izy-btn secondary" type="button" onClick={() => setParams(new URLSearchParams(), { replace: true })}>Clear</button>
                    <button className="izy-btn secondary" type="button" onClick={() => { void load(); }}>Refresh</button>
                </div>
                <div className="izy-statline" style={{ marginTop: 10 }}>
                    <span><b>{s.total}</b> {s.total === 1 ? 'order' : 'orders'}</span>
                    <span><b>{s.unassigned}</b> unassigned</span>
                    <span><b>{s.assigned}</b> assigned</span>
                    <span><b>{s.inTransit}</b> in transit</span>
                    <span><b>{s.delivered}</b> delivered</span>
                    {s.failed > 0 && <span><b>{s.failed}</b> failed</span>}
                    <span className={s.dueSoon > 0 ? 'izy-stat-warn' : undefined}><b>{s.dueSoon}</b> due soon</span>
                    <span className={s.overdue > 0 ? 'izy-stat-bad' : undefined}><b>{s.overdue}</b> overdue</span>
                </div>
                {/* The counts above are the whole day. The cards below may not
                    be, on a day big enough, and a board that quietly showed a
                    subset would be the same fault the orders list had. */}
                {/* A DAY TOO BIG FOR ONE BOARD IS A DAY WORKED ONE COUNTER AT
                    A TIME. University Health run 1,417 deliveries on a
                    Tuesday across eight pharmacies; the largest single
                    counter is 241. Raising the card limit would only trade a
                    truncated board for an unusable one, so this offers the
                    thing that actually works and says why. */}
                {data.carrying?.truncated && get('siteId') === '' && (
                    <div className="izy-alert warn" role="status" style={{ marginTop: 8 }}>
                        <p style={{ marginTop: 0 }}>
                            <b>{data.carrying.of} deliveries today</b>, and the board is showing{' '}
                            {data.carrying.shown} of them as cards. The counts above are the whole day.
                            Pick a pharmacy to work one counter at a time.
                        </p>
                        <div className="izy-row">
                            {(data.bySite ?? []).map((s) => (
                                <button
                                    key={s.site.id}
                                    type="button"
                                    className="izy-btn secondary"
                                    onClick={() => set('siteId', String(s.site.id))}
                                >
                                    {s.site.name} ({s.open})
                                    {s.overdue > 0 && <span className="izy-stat-bad"> {s.overdue} late</span>}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
                {data.carrying?.truncated && get('siteId') !== '' && (
                    <p className="izy-muted" style={{ marginTop: 6 }}>
                        Showing {data.carrying.shown} of {data.carrying.of}. Completed work is left off
                        the board before anything a dispatcher can act on.
                    </p>
                )}
            </div>

            {/* Above the pool, deliberately. Everything below this line is
                work sitting still; this is the only thing on the board with
                a courier standing still behind it, waiting to be told yes or
                no. Staff only, so a courier who reaches /board directly does
                not fire a request the server will refuse. */}

            <div className="izy-board">
                <Section
                    id="uh.board.pool"
                    title="Unassigned"
                    /* The count in the summary, not the title, so it reads
                       the same way as every other section on this page. The
                       whole number stays visible when the section is folded,
                       which is the one fact a dispatcher must never lose. */
                    summary={s.unassigned === 0 ? 'nothing waiting' : `${s.unassigned} waiting`}
                >
                  {/* Still a labelled region, not a plain div: a section
                      with an aria-label is a landmark a screen reader can
                      jump to, and "the unassigned pool" is one of the two
                      places on this page somebody navigates straight to. */}
                  <section aria-label="Unassigned pool">
                    {data.pool.length === 0 ? <div className="izy-muted">Nothing waiting.</div> : data.pool.map((group) => (
                        <PoolGroup
                            key={group.site.id}
                            group={group}
                            projectCode={code}
                            busy={busy}
                            laneOptions={targetsFor(group.site.id)}
                            onDragStart={setDragging}
                            assign={assign}
                            canDelete={canDelete}
                            remove={remove}
                        />
                    ))}
                  </section>
                </Section>

                    {/* Above the lanes, not after them. It was the last cell
                        of a wrapping grid, so the control that starts a
                        courier's day drifted further down the page with every
                        courier who already had one: at the beginning of a
                        shift, when it is the only thing a dispatcher wants, it
                        sat below two rows of cards. Folded once everybody is
                        out, because then it is a control with nothing to do. */}
                    <Section
                        id="uh.board.startrun"
                        title="Start a run"
                        /* Open while it has something to do, folded when it
                           does not. "Is the start of the day" was the first
                           rule here and it was the wrong one: a courier who
                           comes on shift at two o'clock still needs a run,
                           and by then the panel had folded itself away. */
                        defaultOpen={startable.length > 0}
                        summary={startable.length === 0
                            ? (onShiftCount === 0 ? 'nobody is on shift' : 'everybody on shift has a run')
                            : `${startable.length} on shift without a run`}
                    >
                        {startable.length === 0 ? (
                            /* TWO DIFFERENT NOTHINGS. "Everybody has a run" is
                               a finished morning; "nobody is on shift" is a
                               day that has not started, and a dispatcher who
                               reads the first when the second is true goes
                               looking for a fault that is not there. */
                            <p className="izy-muted">
                                {onShiftCount === 0
                                    ? 'Nobody is on shift. A driver has to go on shift in the app before they can be given a run.'
                                    : get('siteId') !== ''
                                        /* A THIRD NOTHING, since the list is
                                           narrowed to one counter: "everybody
                                           has a run" would be false about the
                                           contract and send a dispatcher
                                           looking for work that is not there. */
                                        ? 'No driver on shift at this pharmacy is free. Clear the pharmacy filter to see the rest.'
                                        : 'Every driver on shift already has a run today.'}
                            </p>
                        ) : (
                            <div className="izy-row">
                                <label className="izy-field">Courier
                                    <select value={newRunCourier} onChange={(e) => setNewRunCourier(e.target.value)}>
                                        <option value="">Choose a courier</option>
                                        {startable.map((c) => (
                                            <option key={c.username} value={c.username}>{c.name}{courierNote(c)}</option>
                                        ))}
                                    </select>
                                </label>
                                <button className="izy-btn" type="button" disabled={busy || newRunCourier === ''} onClick={() => { void startRun(); }}>
                                    Start run
                                </button>
                            </div>
                        )}
                    </Section>

                    {/*  THE WAVE PLANNER, AND IT IS THE THIRD ONE.
                        Removed 3 November, rebuilt and removed again on
                        6 November, and the note that sat here said to ask
                        before writing it a third time. Asked on
                        28 November; the answer was to build it. What got
                        the earlier ones deleted is in the handlers above:
                        no picker of its own, nothing created that the pool
                        does not create, and one cluster assigned at a
                        time. */}
                    <Section
                        id="uh.board.waveplanner"
                        title="Wave planner"
                        summary={plan === null
                            ? 'Group the waiting stops at this pharmacy into rounds'
                            : `${plan.runs.length - planTaken.length} of ${plan.runs.length} left to assign`}
                    >
                        {get('siteId') === '' ? (
                            /* A PHARMACY FIRST. The planner is per counter
                               because a round collects at one, and planning
                               nine at once is the thing the first version
                               did that nobody wanted. */
                            <p className="izy-muted">
                                Choose a pharmacy at the top of the board to plan its waiting stops.
                            </p>
                        ) : (
                            <>
                                <div className="izy-row">
                                    <button
                                        className="izy-btn secondary"
                                        type="button"
                                        disabled={busy}
                                        onClick={() => { void planWave(); }}
                                    >
                                        {plan === null ? 'Plan the wave' : 'Re-plan'}
                                    </button>
                                    {/* THE CHOICE IS ON THE SCREEN RATHER THAN
                                        IN A SETTING, because the two answers
                                        are worth comparing before either is
                                        trusted and a dispatcher is the one who
                                        can tell which looks drivable. Re-plan
                                        with it on and off and the same stops
                                        come back grouped two ways. */}
                                    <label className="izy-field">
                                        <input
                                            type="checkbox"
                                            checked={planRoad}
                                            onChange={(e) => { setPlanRoad(e.target.checked); }}
                                        />
                                        {' '}
                                        Group by driving distance
                                    </label>
                                </div>

                                {plan !== null && plan.notes.length > 0 && (
                                    /* The planner's own sentences, not codes. They say
                                       when the day does not fit, and that is the number
                                       a dispatcher can still act on at 12:05. */
                                    <ul className="izy-muted">
                                        {plan.notes.map((n) => <li key={n}>{n}</li>)}
                                    </ul>
                                )}

                                {plan !== null && plan.runs.length === 0 && (
                                    <p className="izy-muted">
                                        Nothing waiting to group at this pharmacy. Every stop is either on a run
                                        already or has not been imported yet.
                                    </p>
                                )}

                                {plan !== null && plan.runs.map((cluster) => {
                                    const key = clusterKey(cluster);
                                    if (planTaken.includes(key)) return null;
                                    const siteId = cluster.siteIds[0] ?? Number(get('siteId'));
                                    const options = targetsFor(siteId);
                                    const picked = planPick[key] ?? '';
                                    const stops = cluster.orderIds.length;
                                    return (
                                        <div className="izy-card" key={key}>
                                            <div className="izy-row">
                                                <b>
                                                    {cluster.kind === 'stat' ? 'STAT \u00b7 ' : ''}
                                                    {stops} {stops === 1 ? 'stop' : 'stops'}
                                                </b>
                                                <span className="izy-muted">
                                                    ZIP {cluster.zips.slice(0, 6).join(', ')}
                                                    {cluster.zips.length > 6 && ` +${cluster.zips.length - 6} more`}
                                                </span>
                                                {cluster.earliestDueAt !== null && (
                                                    <span className="izy-muted">
                                                        first due {clock(cluster.earliestDueAt)}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="izy-row">
                                                <label className="izy-field">
                                                    Driver
                                                    <select
                                                        value={picked}
                                                        aria-label={`Driver for the ${stops}-stop round in ${cluster.zips[0] ?? 'this area'}`}
                                                        onChange={(e) => { setPlanPick((p) => ({ ...p, [key]: e.target.value })); }}
                                                    >
                                                        <option value="">Choose a driver</option>
                                                        {options.map((o) => (
                                                            <option key={o.value} value={o.value}>{o.label}</option>
                                                        ))}
                                                    </select>
                                                </label>
                                                <button
                                                    className="izy-btn"
                                                    type="button"
                                                    disabled={busy || picked === ''}
                                                    onClick={() => { void assignCluster(cluster); }}
                                                >
                                                    Assign {stops} {stops === 1 ? 'stop' : 'stops'}
                                                </button>
                                            </div>
                                            {options.length === 0 && (
                                                <p className="izy-muted">
                                                    No driver at this pharmacy is on shift, so nothing can be
                                                    assigned here until somebody goes on shift in the app.
                                                </p>
                                            )}
                                        </div>
                                    );
                                })}

                                {plan !== null && plan.unplaced.length > 0 && (
                                    /* Never silently dropped. The planner returns every
                                       order it could not place, and the count is what tells
                                       a dispatcher at noon that today needs more drivers --
                                       while there is still time to ring them. */
                                    <div className="izy-alert warn" role="status">
                                        {plan.unplaced.length} {plan.unplaced.length === 1 ? 'stop' : 'stops'} did
                                        not fit in any round. Today needs {plan.driversNeeded}{' '}
                                        {plan.driversNeeded === 1 ? 'driver' : 'drivers'} at this capacity.
                                    </div>
                                )}
                            </>
                        )}
                    </Section>

                    {/* ───────────────────────────────── THE LANES, IN PAGES.

                        Every lane is a card with every stop on it. Three
                        drivers is a screen; twenty-three is about four
                        thousand pixels of scroll, and the one a dispatcher
                        wants is as likely to be at the bottom as the top.
                        So: eight at a time, the same page size as every
                        other list, with a filter above for the case where
                        you know whose lane you want.

                        The pager says the total, which is the part that
                        matters: a page of eight lanes is otherwise
                        indistinguishable from a day with eight drivers. */}
                    {/* Against what is on the board after the filters, not
                        against the whole day. A box offering to narrow nine
                        lanes down from twenty-three is offering to narrow
                        something the dispatcher cannot see. */}
                    {lanesOnBoard.length > PAGE_SIZE && (
                        <label className="izy-field izy-lane-filter">Find a driver
                            <input
                                value={laneFilter}
                                onChange={(e) => { setLaneFilter(e.target.value); pagedLanes.setPage(0); }}
                                placeholder="name or pharmacy"
                                aria-label="Filter lanes by driver"
                            />
                        </label>
                    )}
                    {pagedLanes.total === 0 && laneFilter !== '' && (
                        <p className="izy-muted">
                            No driver on the board matches “{laneFilter}”. {lanesOnBoard.length} {lanesOnBoard.length === 1 ? 'lane' : 'lanes'} in all.
                        </p>
                    )}
                    {/* THE ONES THAT ARE NOT DRAWN, COUNTED. The filters
                        above hide drivers carrying nothing that matches
                        them, and a dispatcher who knows nineteen people are
                        out has to be told where the other sixteen went --
                        otherwise the board looks like it lost them. */}
                    {laneElsewhere > 0 && (
                        <p className="izy-muted">
                            {laneElsewhere} more {laneElsewhere === 1 ? 'driver is' : 'drivers are'} out
                            today with nothing matching these filters. Clear them to see
                            {laneElsewhere === 1 ? ' their lane' : ' their lanes'}.
                        </p>
                    )}
                    {/* ─── A COLUMN OF DRIVERS, NOT A WALL OF CARDS.
                        It was an auto-fill grid of 280px cards, one per
                        run, each holding its stops as further bordered
                        cards -- cards inside cards, three deep with the
                        stop's own actions. On a dispatcher's screen that
                        is twelve little boxes to read across before you
                        find the driver you are looking for, and on a
                        narrow one it is a single column anyway, just with
                        more borders.

                        Now each driver is a foldable section down the
                        page and each stop is a ROW inside it, the way the
                        driver roster does it. Folded, the header still
                        says who it is and how far through they are, which
                        is what the grid was really being read for.

                        THE DROP TARGET IS THE WRAPPER, not the section.
                        Section renders its own element and knows nothing
                        about dragging; wrapping it keeps the drag and
                        drop working without teaching a shared primitive
                        about this one screen. */}
                    <div className="izy-board-lanes">
                    {pagedLanes.rows.map((lane) => (
                        <div
                            key={lane.run.id}
                            onDragOver={(e) => { e.preventDefault(); }}
                            onDrop={(e) => { e.preventDefault(); if (dragging !== null) void assign(dragging, `run:${lane.run.id}`); setDragging(null); }}
                        >
                        <Section
                            /* Keyed by run, so folding one wave does not
                               fold the same driver's other one -- and so a
                               dispatcher who only watches three counters
                               can fold the rest once and have it stay. */
                            id={`uh.board.lane.${lane.run.id}`}
                            className="izy-lane"
                            title={twiceOver.has(lane.courier.username)
                                ? `${lane.courier.name} · ${runName(lane)}`
                                : lane.courier.name}
                            summary={(
                                <>
                                    {lane.counts.done} of {lane.counts.total} done
                                    {lane.counts.overdue > 0 && <span className="izy-stat-bad"> · {lane.counts.overdue} overdue</span>}
                                </>
                            )}
                            actions={(
                                <span className={`izy-pill ${lane.courier.onShift ? '' : 'muted'}`} title={lane.courier.lastSeenAt ?? 'never signed in'}>
                                    {/* The pill answers "is this person working", and the
                                        time answers "are they in touch". Separate, because
                                        a quiet phone is not a finished shift. */}
                                    {lane.courier.onShift
                                        ? (lane.courier.present ? 'on shift' : `on shift · ${seenLabel(lane.courier)}`)
                                        : `off shift · ${seenLabel(lane.courier)}`}
                                </span>
                            )}
                        >
                            <p className="izy-muted">
                                {lane.run.label || 'Run'} {lane.run.id} · {lane.counts.done} of {lane.counts.total} done
                                {lane.counts.overdue > 0 && <span className="izy-stat-bad"> · {lane.counts.overdue} overdue</span>}
                                {lane.currentStop && <> · now at stop {lane.currentStop.sequence}</>}
                                {lane.courier.position && (
                                    <>
                                        {' · '}
                                        {/* Coordinates, not an address, and always with their age:
                                            this is where the phone was when it last sent an event,
                                            not where the courier is now. */}
                                        <a
                                            href={`https://www.google.com/maps/search/?api=1&query=${lane.courier.position.lat},${lane.courier.position.lng}`}
                                            target="_blank"
                                            rel="noreferrer"
                                            className={lane.courier.position.fresh ? undefined : 'izy-stat-warn'}
                                        >
                                            {positionLabel(lane.courier.position)}
                                        </a>
                                    </>
                                )}
                            </p>

                            <div className="izy-row">
                                <button className="izy-btn secondary small" type="button" disabled={busy || lane.counts.total === 0}
                                    onClick={() => { void autoSequence(lane.run.id, 'nearest'); }}>
                                    Sequence by distance
                                </button>
                                <button className="izy-btn secondary small" type="button" disabled={busy || lane.counts.total === 0}
                                    onClick={() => { void autoSequence(lane.run.id, 'due'); }}>
                                    Sequence by deadline
                                </button>
                                {/* DRIVING ORDER, AND IT SAYS WHICH IT IS. "By
                                    distance" is straight-line and this is the
                                    road; a dispatcher choosing between them
                                    needs the difference in the label, not in a
                                    tooltip. When the server has no optimizer
                                    configured the click comes back with a
                                    sentence saying so and naming the two that
                                    do work. */}
                                <button className="izy-btn secondary small" type="button" disabled={busy || lane.counts.total === 0}
                                    onClick={() => { void autoSequence(lane.run.id, 'road'); }}>
                                    Sequence by driving
                                </button>
                            </div>

                            <LaneStops
                                lane={lane}
                                projectCode={code}
                                busy={busy}
                                onDragStart={setDragging}
                                unassign={unassign}
                            />
                        </Section>
                        </div>
                    ))}
                    </div>
                    <Pager
                        of={pagedLanes}
                        noun="drivers"
                        note={laneFilter === '' ? undefined : `filtered from ${data.lanes.length}`}
                    />

                    <Section
                        id="board-activity"
                        title="What just happened"
                        summary={data.activity.length === 0 ? 'nothing recorded yet' : `${data.activity.length} recent`}
                    >
                        {data.activity.length === 0 ? (
                            <p className="izy-muted">No courier has recorded anything today yet.</p>
                        ) : (
                            <ol className="izy-feed">
                                {pagedFeed.rows.map((a) => (
                                    <li key={a.id}>
                                        <span className="izy-feed-when">{since(a.minutesAgo)}</span>
                                        <span>
                                            <b>{a.courierName}</b> {EVENT_LABEL[a.type] ?? a.type}{' '}
                                            <Link to={`/projects/${code}/orders/${a.orderId}`}>{a.recipientName}</Link>
                                            {a.externalRef && <> · {a.externalRef}</>}
                                            {/* The courier's own words about a failure are the most
                                                useful thing on this feed, so they are not truncated
                                                away into a status pill. */}
                                            {(a.reason || a.note) && (
                                                <div className="izy-muted">
                                                    {a.type === 'attempted' ? (REASON_LABEL[a.reason] ?? a.reason) : a.reason}
                                                    {a.note && <> · {a.note}</>}
                                                </div>
                                            )}
                                        </span>
                                    </li>
                                ))}
                            </ol>
                        )}
                        <Pager of={pagedFeed} noun="events" />
                    </Section>

            </div>
        </>
    );
}

/* One pharmacy's waiting orders, paged.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TICKET 5.15 LEFT THE POOL WHOLE AND 7.8 PAGES IT. WHY THAT CHANGED.
 *
 * 5.15's reason was that a dispatcher drags cards out of here, and you
 * cannot drag a card that is on another page. That was true and is still
 * true. What it missed is that dragging was never the only way: every card
 * carries an "Assign to..." select covering the same ground, so paging
 * removes a shortcut and not a capability.
 *
 * Against that: Robert B. Green sends 241 a day, and the noon wave put all
 * of them in the document at once on a screen that re-renders every fifteen
 * seconds. Nobody reads 241 cards. They work the top of the pile.
 *
 * The count stays in the heading whatever page you are on, which is the part
 * that has to be true: a dispatcher must never be able to mistake a page of
 * eight for the whole of what is waiting.
 */
function PoolGroup({ group, projectCode, busy, laneOptions, onDragStart, assign, canDelete, remove }: {
    group: { site: SiteRef; orders: BoardOrder[]; overdue: number };
    projectCode: string;
    busy: boolean;
    laneOptions: Array<{ value: string; label: string }>;
    onDragStart: (id: number | null) => void;
    assign: (orderId: number, target: string) => void | Promise<void>;
    canDelete: boolean;
    remove: (order: BoardOrder) => void | Promise<void>;
}) {
    /* SIX, NOT THE USUAL EIGHT. Nine counters are nine of these stacked down
       one column, so the page size here multiplies by nine rather than
       standing alone. Six keeps a pharmacy's slice short enough that the
       counter below it is still on screen. */
    const paged = usePaged(group.orders, 6);
    return (
        <Section
            id={`uh.pool.${group.site.code ?? group.site.id}`}
            title={group.site.name}
            /* Folding is per counter and remembered, because a dispatcher
               working the Green wave does not want Wheatley's seven
               deliveries between them and the next card. */
            defaultOpen
            summary={`${group.orders.length} waiting${group.overdue > 0 ? `, ${group.overdue} overdue` : ''}`}
        >
            {paged.rows.map((o) => (
                <OrderCard
                    key={o.id}
                    order={o}
                    draggable
                    onDragStart={() => onDragStart(o.id)}
                    onDragEnd={() => onDragStart(null)}
                    projectCode={projectCode}
                    /* ── DELETE SITS UNDER "ASSIGN TO...", AND IS NOT INSIDE
                         THE SAME CONDITION.

                         The select is drawn only when there is somewhere to
                         assign to; with nobody on shift, laneOptions is
                         empty and the whole action cell used to be null.
                         That is exactly the morning somebody needs to throw
                         away the ad hoc call that was taken twice -- no
                         drivers yet, a pool full of work that has not
                         started. Tying the delete to the presence of a
                         driver would hide it at the only time the pool is
                         certainly untouched.

                         The two are separate conditions for that reason,
                         and the cell is null only when neither applies. */
                    action={laneOptions.length === 0 && !canDelete ? null : (
                        <>
                            {laneOptions.length > 0 && (
                                <label className="izy-assign">
                                    <span className="izy-visually-hidden">Assign order {o.id} to</span>
                                    <select
                                        aria-label={`Assign order ${o.id} to`}
                                        value=""
                                        disabled={busy}
                                        onChange={(e) => { if (e.target.value) void assign(o.id, e.target.value); }}
                                    >
                                        <option value="">Assign to...</option>
                                        {laneOptions.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
                                    </select>
                                </label>
                            )}
                            {canDelete && (
                                <div className="izy-assign-delete">
                                    <DeleteOrderControl
                                        orderId={o.id}
                                        recipientName={o.recipientName}
                                        status={o.status}
                                        disabled={busy}
                                        onDelete={() => remove(o)}
                                    />
                                </div>
                            )}
                        </>
                    )}
                />
            ))}
            <Pager of={paged} noun="waiting" />
        </Section>
    );
}

/* One courier's stops, paged.
 *
 * 5.15's other reason for leaving the board alone was that hiding stops nine
 * and up hides who is late. The lane header answers that directly -- it says
 * "x of y done" and the overdue count beside it, on every page -- so what is
 * off screen is stated rather than hidden. A lane of thirty cards was also
 * the reason a dispatcher had to scroll past one courier to reach the next.
 *
 * "Return to pool" is on every card, so reassigning across lanes works from
 * any page: it costs a return and an assign where a drag was one movement.
 */
function LaneStops({ lane, projectCode, busy, onDragStart, unassign }: {
    lane: Lane;
    projectCode: string;
    busy: boolean;
    onDragStart: (id: number | null) => void;
    unassign: (orderId: number, runId: number) => void | Promise<void>;
}) {
    const paged = usePaged(lane.stops);
    if (lane.stops.length === 0) return <div className="izy-muted">No stops yet.</div>;
    return (
        <>
            {paged.rows.map((stop) => (
                <OrderCard
                    key={stop.order.id}
                    order={stop.order}
                    sequence={stop.sequence}
                    current={lane.currentStop?.order.id === stop.order.id}
                    draggable
                    onDragStart={() => onDragStart(stop.order.id)}
                    onDragEnd={() => onDragStart(null)}
                    projectCode={projectCode}
                    action={(
                        <button
                            className="izy-btn secondary"
                            type="button"
                            disabled={busy}
                            onClick={() => { void unassign(stop.order.id, lane.run.id); }}
                        >
                            Return to pool
                        </button>
                    )}
                />
            ))}
            <Pager of={paged} noun="stops" />
        </>
    );
}

/* ONE DELIVERY, AS A ROW.
 *
 * It was a bordered card four lines tall inside a lane that was itself a
 * card inside a grid -- three depths of border around one address. A
 * dispatcher reads this list to find a stop and move it, which is a
 * scanning job, and scanning down aligned columns beats reading a stack
 * of boxes.
 *
 * THE COLUMNS, and why these: what it is, who and where, and the one
 * control. The deadline and the status ride with the address rather than
 * taking a column of their own, because they are read when the eye has
 * already stopped on the row, not while running down it.
 *
 * STILL DRAGGABLE, and still marked when it is the stop the courier is
 * working. Those are the two things the card shape was carrying that the
 * row has to keep.
 */
function OrderCard({ order, sequence, current, action, draggable, onDragStart, onDragEnd, projectCode }: {
    order: BoardOrder;
    sequence?: number;
    current?: boolean;
    action: React.ReactNode;
    draggable?: boolean;
    onDragStart?: () => void;
    onDragEnd?: () => void;
    projectCode: string;
}) {
    const label = slaLabel(order.sla);
    const clock = clockFor(useProjectTimezone(projectCode));
    return (
        <div
            className={`izy-stop-row${current ? ' is-current' : ''}`}
            draggable={draggable}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
        >
            <div className="izy-stop-row-what">
                {sequence !== undefined && <b>{sequence}. </b>}
                <Link to={`/projects/${projectCode}/orders/${order.id}`}>#{order.id}</Link>
                {' '}<span className="izy-muted">{order.serviceType}</span>
                {/* The zone was on the card only when there was not one:
                    "out of area" showed, zone 1 to 5 showed nothing. So the
                    board offered a zone filter while the cards a dispatcher
                    drags between vans never said which zone they were in,
                    which is the one thing you are splitting the work by. */}
                {order.zone === null
                    ? <> <span className="izy-pill warn">out of area</span></>
                    : <> <span className="izy-pill muted">zone {order.zone}</span></>}
                {label.text && <> <span className={`izy-pill ${label.tone === 'muted' ? 'muted' : label.tone}`}>{label.text}</span></>}
            </div>
            <div className="izy-stop-row-who">
                <div>{order.recipientName}</div>
                <div className="izy-muted">{order.address}, {order.city} {order.zip}</div>
                <div className="izy-muted">due {clock(order.dueAt)} · {order.status}</div>
            </div>
            <div className="izy-stop-row-do">{action}</div>
        </div>
    );
}

/** What a run is called on screen: its label, or its number when it has none. */
function runName(lane: { run: { id: number; label: string } }): string {
    return lane.run.label.trim() || `Run ${lane.run.id}`;
}
