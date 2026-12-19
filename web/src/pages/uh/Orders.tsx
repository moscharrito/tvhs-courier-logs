/* The staff order screen.
 *
 * A dispatcher's questions are "what is late", "what has this pharmacy sent
 * today", "where is the order this caller is asking about". So the filters
 * are the first thing on the page and the time remaining is the first thing
 * on a row: a list sorted by id would be a list nobody can act on.
 *
 * The summary counts come from the server over the same filtered set, so the
 * header cannot disagree with the table under it.
 */

import { Fragment, useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { EmailPodsButton } from '../../components/EmailPodsButton';
import { clockFor, todayRange } from '../../lib/when';
import { Loading } from '../../app/Loading';
import { Pager, usePaged } from '../../app/Pager';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { PharmacyFilter, usePharmacies } from './PharmacyFilter';
import { displayName } from '../../lib/people';
import { CourierPhone } from '../../lib/CourierPhone';

export interface Sla {
    state: 'open' | 'due_soon' | 'overdue' | 'met' | 'missed' | 'not_applicable';
    minutesToDue: number | null;
    onTime: boolean | null;
    measuredAt: string | null;
    measuredFrom: 'arrived' | 'delivered' | null;
}

export interface OrderRow {
    id: number;
    siteId: number;
    externalRef: string;
    serviceType: string;
    serviceDate: string;
    recipientName: string;
    address: string;
    city: string;
    zip: string;
    /** THE DESTINATION ZIP'S BAND off the bid table. What they are invoiced
     *  on most of the time, which is why it is no longer read as the billing
     *  band on its own: see billingZone. Not what the courier is paid on
     *  either -- see payZone. */
    zone: number | null;
    /** WHAT IT ACTUALLY BILLS AT, decided by the server.
     *
     *  A pharmacy can bill flat whatever the destination ZIP says -- BC3
     *  despatches by FedEx, so its addresses identify a patient rather than
     *  name somewhere we drive -- and `zone` above cannot express that. The
     *  rule lives on the server (order-pricing.ts: FLAT_ZONE_SITES) and the
     *  answer is sent; no screen re-derives it, because a rule in two places
     *  is two rules.
     *
     *  Optional for an older server, and billedZone() below falls back to
     *  `zone` when it is missing. `zipZone` is carried so a screen can show
     *  the band it would otherwise have billed rather than silently swapping
     *  one number for another. */
    billingZone?: {
        zone: number | null; flat: boolean; zipZone: number | null; because: string;
    };
    /** THE COURIER'S BAND -- the offer letter's distance from the pickup
     *  pharmacy, in miles, banded 0-10 / 11-25 / 26-50 / 51+.
     *
     *  Optional because a server older than this build does not send it, and
     *  null when the pharmacy-and-ZIP pair has no measured distance. Neither
     *  may be rendered as zone 1: paying the bottom band for an unmeasured
     *  stop is the fault this field exists to end. */
    payZone?: number | null;
    payMiles?: number | null;
    /** HOW FAR OUTSIDE THE ZONES, and not `payMiles` above it. payMiles is
     *  the distance the courier is paid on, measured from the pickup
     *  pharmacy; this is the distance Addendum 2 clause 9 prices an
     *  unzoned delivery at. The server has sent it all along and this
     *  screen never read it. Null when nobody has supplied one, which is
     *  the state that blocks the invoice line. */
    outOfAreaMiles?: number | null;
    /** 'road' or 'straight-line'. A straight line understates a drive, so a
     *  screen quoting the miles should say which kind they are. */
    payBasis?: string | null;
    status: string;
    /** Fridge, Controlled, ID, Patient only -- the short words every
     *  surface shows, built server-side by modules/uh/handling.ts so the
     *  list cannot phrase a handling rule differently from the proof of
     *  delivery. Optional: a server older than this build does not send it,
     *  and most orders have none. */
    handlingFlags?: string[];
    dueAt: string | null;
    assignedTo: string | null;
    /** The courier's name. Optional: a server older than this build does
     *  not send it, and the row falls back to the username. */
    assignedToName?: string | null;
    /** A number to ring them on, as the roster typed it. Optional for the
     *  same reason, and empty for most of the roster until it is filled in. */
    assignedToPhone?: string | null;
    sla: Sla;
}

/** What the Courier box resolved to. Staff identifiers only: this exists so
 *  an empty table can explain itself, and nothing of a patient's is in it. */
export interface CourierMatch {
    typed: string;
    matched: { username: string; name: string | null }[];
}

/** One page of the list, and how much of the whole it is. */
interface OrderPage {
    orders: OrderRow[];
    courierMatch?: CourierMatch;
    total: number;
    returned: number;
    nextCursor: string | null;
}

interface Summary {
    total: number;
    byStatus: Record<string, number>;
    overdue: number;
    onTime: { met: number; missed: number; measured: number; rate: number | null };
}

const STATUSES = ['pending', 'ready', 'assigned', 'picked_up', 'delivered', 'failed', 'cancelled'];
const STATUS_LABEL: Record<string, string> = {
    pending: 'Pending', ready: 'Ready', assigned: 'Assigned', picked_up: 'Picked up',
    delivered: 'Delivered', failed: 'Failed', cancelled: 'Cancelled',
};

/** Time left, or how late it is. The thing a dispatcher reads first. */
/** The band a delivery bills at, and whether a flat rule decided it.
 *
 *  Every screen that used to read `zone` and call it the billing band comes
 *  through here instead, so the order page, the board, this list and the
 *  invoice cannot disagree. Falls back to `zone` for a server that predates
 *  the field -- which is the same answer that server would have given. */
export function billedZone(o: Pick<OrderRow, 'zone'> & Partial<Pick<OrderRow, 'billingZone'>>): {
    zone: number | null; flat: boolean; zipZone: number | null; because: string;
} {
    return o.billingZone ?? { zone: o.zone, flat: false, zipZone: o.zone, because: '' };
}

export function slaLabel(sla: Sla): { text: string; tone: 'ok' | 'warn' | 'off' | 'muted' } {
    switch (sla.state) {
        case 'overdue': return { text: `${Math.abs(sla.minutesToDue ?? 0)} min late`, tone: 'off' };
        case 'due_soon': return { text: `${sla.minutesToDue} min left`, tone: 'warn' };
        case 'open': return { text: `${sla.minutesToDue} min left`, tone: 'muted' };
        case 'met': return { text: 'on time', tone: 'ok' };
        case 'missed': return { text: `late by ${Math.abs(sla.minutesToDue ?? 0)} min`, tone: 'off' };
        default: return { text: '', tone: 'muted' };
    }
}

/**
 * Is this a name or a telephone number?
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ONE BOX, BECAUSE A DISPATCHER WITH A CALLER ON THE LINE HAS ONE THING.
 *
 * Asked for on 11 December: patients ring about a delivery, and the ones
 * who cannot give a usable name -- a relative calling on their behalf, a
 * spelling we hold differently, a number that rang in and said nothing --
 * leave the caller ID as the only key in the room. Two boxes would make
 * somebody classify what they are holding before they can type it, while
 * the patient waits.
 *
 * THE RULE IS NARROW ON PURPOSE. A term made only of digits and the
 * punctuation telephone numbers are written with is a number; everything
 * else is a name. "+1 (210) 555-0147" is a number, "O'Brien" is a name, and
 * there is no patient name that survives having its letters taken away --
 * so nothing here is a guess that can go wrong quietly.
 *
 * ONE KEY OR THE OTHER, NEVER BOTH. The server ANDs its filters, so a term
 * sent as a name AND a number asks for a patient whose name is their
 * telephone number, and answers every time with nothing.
 */
const LOOKS_LIKE_A_NUMBER = /^[0-9+().\s-]+$/;
export function searchKeyFor(term: string): 'recipientName' | 'recipientPhone' {
    return LOOKS_LIKE_A_NUMBER.test(term) ? 'recipientPhone' : 'recipientName';
}
/** Matches MIN_PHONE_DIGITS on the server. Four is the tail of a number and
 *  is what a caller gives when asked to confirm theirs; three would match a
 *  tenth of the contract. */
const MIN_PHONE_DIGITS = 4;
export const digitsIn = (term: string): number => (term.match(/\d/g) ?? []).length;

export function Orders() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);
    /* The header already names the project's zone; these times are in it. */
    const timezone = useProjectTimezone(code);
    const clock = clockFor(timezone);
    const [params, setParams] = useSearchParams();

    const [orders, setOrders] = useState<OrderRow[] | null>(null);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [error, setError] = useState<string | null>(null);
    /* How many exist against how many are loaded, and where to continue from.
       University Health run up to 1,500 deliveries a day; this screen used to
       request 200, page through them client-side, and give a dispatcher no
       way to tell that was not the day. */
    const [total, setTotal] = useState(0);
    /* What the Courier box resolved to on the server, so an empty table can
       say whether the name found nobody or found somebody with nothing on. */
    const [courierMatch, setCourierMatch] = useState<CourierMatch | null>(null);
    const [cursor, setCursor] = useState<string | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);

    /* ── THE ONE FILTER THAT IS NOT IN THE URL ────────────────────────────
     *
     * Every other filter lives in the query string, which is what makes a
     * dispatcher's view shareable and survivable across a refresh. A
     * patient's name may not: an address bar reaches browser history, the
     * referrer header sent to anything this page loads, proxies and access
     * logs, and the warning printed above these boxes has said so since the
     * screen was built.
     *
     * So this one is component state and goes to the server in a POST body.
     * It is lost on a refresh, which is a cost and is the right way round --
     * a name that survives a reload is a name written down somewhere. */
    const [recipientName, setRecipientName] = useState('');
    const [searchingFor, setSearchingFor] = useState('');

    /* Typed a number, but not enough of one to ask with. Derived rather than
       stored, so it cannot drift out of step with the box. */
    const tooFewDigits = recipientName.trim() !== ''
        && searchKeyFor(recipientName.trim()) === 'recipientPhone'
        && digitsIn(recipientName) < MIN_PHONE_DIGITS;

    const query = params.toString();
    /* ── THE DAY THIS OPENS ON, AND THE OLD LINKS THAT STILL WORK.
     *
     * todayRange is the rule every date filter follows since 22 November:
     * both ends on today until somebody changes them. See lib/when.ts.
     *
     * `serviceDate` is read as a fallback rather than dropped. The server
     * still honours it, so a bookmark or a pasted link carrying one would
     * otherwise filter the list to a day the boxes did not show -- a
     * screen disagreeing with itself, which reads as a bug in the filter.
     * Seeding both ends with it makes the link mean what it meant. */
    const opening = todayRange(timezone);
    const day = params.get('serviceDate') ?? '';
    const from = (params.get('from') ?? '') || day || opening.from;
    const to = (params.get('to') ?? '') || day || opening.to;
    /* Narrowed by the dates above it, so a counter that had nothing in the
       range is not offered as a way to find nothing. See PharmacyFilter. */
    const sites = usePharmacies(code, { from, to });

    /* The same filters the bundle route understands, under the names it
       reads them by. It shares none of this screen's vocabulary beyond the
       four below, so anything else -- the courier, the one search box, the
       proof filter -- is left off rather than passed and ignored. */
    const podQuery = (() => {
        const out = new URLSearchParams();
        /* from/to straight through, because that is what the bundle route
           anchors on natively -- it only ever took `date` as shorthand for
           both ends, which is what this screen used to have to offer. */
        out.set('from', from);
        out.set('to', to);
        /* `handling` joined the four on 2 December 2026, at the same time
           as the filter, and the client route learned it in the same
           change. A narrowed list whose proof bundle quietly returns the
           whole day is worse than a button that refuses. */
        for (const key of ['siteId', 'status', 'serviceType', 'handling', 'zone']) {
            const value = params.get(key);
            if (value) out.set(key, value);
        }
        return out.toString();
    })();
    const base = `/api/projects/${code}/uh/orders`;

    const load = useCallback(async () => {
        setError(null);
        try {
            if (searchingFor !== '') {
                /* One request, carrying its own counts: the summary route is
                   a GET and cannot be told the name, and a header reading
                   "2962 orders" over a table of three is worse than no
                   header at all. */
                const page = await api<OrderPage & { summary: Summary }>(`${base}/search`, {
                    method: 'POST',
                    /* Rebuilt from the query STRING, not from the params object:
                       a fresh object identity in the dependency list below is
                       a refetch on every render. */
                    json: Object.fromEntries([...new URLSearchParams(query), [searchKeyFor(searchingFor), searchingFor]]),
                });
                setOrders(page.orders);
                setTotal(page.total);
                setCursor(page.nextCursor);
                setSummary(page.summary);
                setCourierMatch(page.courierMatch ?? null);
                return;
            }
            const [page, sum] = await Promise.all([
                api<OrderPage>(`${base}${query ? `?${query}` : ''}`),
                api<Summary>(`${base}/summary${query ? `?${query}` : ''}`),
            ]);
            setOrders(page.orders);
            setTotal(page.total);
            setCursor(page.nextCursor);
            setSummary(sum);
            setCourierMatch(page.courierMatch ?? null);
        } catch {
            setError('Could not load orders.');
            setOrders([]);
            setTotal(0);
            setCursor(null);
        }
    }, [base, query, searchingFor]);

    /* Appends rather than replaces, so the rows already on screen keep their
       place while a dispatcher is reading them. */
    const loadMore = useCallback(async () => {
        if (!cursor || loadingMore) return;
        setLoadingMore(true);
        try {
            /* THE SECOND PAGE OF A NAME SEARCH IS STILL A NAME SEARCH. A
               GET here would quietly page through the unfiltered day and
               append it under the three rows somebody was reading. */
            const page = searchingFor !== ''
                ? await api<OrderPage>(`${base}/search`, {
                    method: 'POST',
                    json: Object.fromEntries([...new URLSearchParams(query), [searchKeyFor(searchingFor), searchingFor], ['cursor', cursor]]),
                })
                : await api<OrderPage>(`${base}?${query ? `${query}&` : ''}cursor=${encodeURIComponent(cursor)}`);
            setOrders((prev) => [...(prev ?? []), ...page.orders]);
            setTotal(page.total);
            setCursor(page.nextCursor);
        } catch {
            setError('Could not load the rest of the orders.');
        } finally {
            setLoadingMore(false);
        }
    }, [base, query, searchingFor, cursor, loadingMore]);

    useEffect(() => { void load(); }, [load]);

    /* Above the early returns: it holds state, so it has to run every render
       whether or not this member can see the project. */
    const paged = usePaged(orders ?? []);

    if (!project) {
        return (
            <>
                <h1>Project not available</h1>
                <Link className="izy-btn secondary" to="/">Back to projects</Link>
            </>
        );
    }

    const set = (key: string, value: string) => {
        const next = new URLSearchParams(params);
        if (value === '') next.delete(key); else next.set(key, value);
        setParams(next, { replace: true });
    };
    const get = (key: string) => params.get(key) ?? '';
    /* ── WHAT "EMAIL PODS TO UH" IS LOOKING AT.
     *
     * One service date, which on this screen means the two date boxes
     * holding the same value -- see the note beside them. A pharmacy if one
     * is chosen, every pharmacy if not.
     *
     * The count is delivered plus failed from the server's own summary, not
     * from the rows on screen: this list pages at 200 and the counts have to
     * be of the whole filtered set or the button lies about a busy day. */
    const oneDay = from !== '' && from === to ? from : '';
    const podSiteId = get('siteId') !== '' ? Number(get('siteId')) : null;
    const podCount = (summary?.byStatus['delivered'] ?? 0) + (summary?.byStatus['failed'] ?? 0);

    /* ── ONE DROPDOWN, TWO PARAMETERS ─────────────────────────────────────
     *
     * The Service box offers the three service levels and, since 2 December
     * 2026, the two handling flags. They are not the same kind of thing: a
     * level is one value on the order, and Fridge and Controlled are two
     * independent booleans that a STAT delivery can carry as well. So they
     * travel as separate query parameters and the server never conflates
     * them -- see the handling filter in modules/uh/orders.ts, which says
     * at length why folding them into service_type would be wrong.
     *
     * What the single control costs is that the two cannot be combined from
     * here: picking Fridge clears a service level and the other way round.
     * That is the honest consequence of one box, and it is why BOTH are
     * cleared on every change rather than only the one being replaced. A
     * stale `serviceType` left behind a `handling` would silently narrow to
     * the intersection, and the dropdown would show one of the two while
     * filtering on both -- a screen disagreeing with itself.
     *
     * The URL can still express the pair, because the server takes them
     * separately. Nothing here has to change on the day the screen wants to.
     *
     * NOT TWO CALLS TO `set`. It builds its next value from `params`, which
     * does not update until the render after, so set('serviceType','') then
     * set('handling','x') would drop the first of the two. One object, one
     * setParams.
     */
    /** Whether the Out of zone box is ticked. Read from the URL like every
     *  other filter, so a shared link opens on the same table -- and read
     *  here rather than at the row, because the Zone column changes what
     *  it prints with it. */
    const outOfZone = get('zone') === 'out_of_area';

    const HANDLING = 'handling:';
    const serviceValue = get('handling') !== '' ? `${HANDLING}${get('handling')}` : get('serviceType');
    const setService = (value: string) => {
        const next = new URLSearchParams(params);
        next.delete('serviceType');
        next.delete('handling');
        if (value.startsWith(HANDLING)) next.set('handling', value.slice(HANDLING.length));
        else if (value !== '') next.set('serviceType', value);
        setParams(next, { replace: true });
    };

    return (
        <>
            <h1>Orders</h1>
            <p className="izy-sub">
                <Link to={`/projects/${code}`}>{project.name}</Link> · {project.timezone}
            </p>

            <div className="izy-card">
                {/* ONE BOX ABOVE THE DROPDOWNS, not instead of them. Somebody
                    with a reference or a pharmacy in front of them types it
                    here and does not have to work out which filter it belongs
                    to; somebody narrowing a day still wants the dropdowns.
                    What it may look at is an allow list on the server
                    (modules/uh/search.ts) and a patient name is not on it. */}
                <div className="izy-row">
                    <label className="izy-field" style={{ minWidth: 320 }}>Search
                        <input
                            value={get('q')}
                            onChange={(e) => set('q', e.target.value)}
                            placeholder="reference, pharmacy, status, courier, zone"
                        />
                    </label>
                </div>
                <p className="izy-muted">
                    Patient names and addresses are deliberately not searchable: a name typed into a
                    search box ends up in the URL, and URLs reach browser history, proxies and logs.
                </p>
                <div className="izy-row">
                    {/* ── A RANGE, NOT A DAY. Asked for on 22 November 2026.
                        This was one "Service date" box, which answers "what
                        happened on the second" and cannot answer "what have
                        we not evidenced this month" -- and the two exports
                        beside it are exactly the thing somebody wants a
                        month of.

                        The server has taken from/to on this endpoint all
                        along; only the screen was missing them.

                        A SINGLE DAY IS STILL ONE CLICK: the two boxes hold
                        the same date, which is what a bookmark carrying the
                        old ?serviceDate= resolves to -- see `day` above, so
                        a saved link narrows the way it always did rather
                        than silently widening to today. */}
                    <label className="izy-field">From
                        <input type="date" value={from} onChange={(e) => set('from', e.target.value)} />
                    </label>
                    <label className="izy-field">To
                        <input type="date" value={to} onChange={(e) => set('to', e.target.value)} />
                    </label>
                    <PharmacyFilter
                        sites={sites}
                        value={get('siteId')}
                        onChange={(v) => { set('siteId', v); }}
                        anyLabel="any"
                    />
                    <label className="izy-field">Status
                        <select value={get('status')} onChange={(e) => set('status', e.target.value)}>
                            <option value="">any</option>
                            {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                        </select>
                    </label>
                    {/* The two groups are labelled rather than run together
                        in one list, because "ad hoc" and "Fridge items" are
                        answers to different questions and a flat list of
                        five reads as five service levels. The browser draws
                        an optgroup label as a non-selectable heading, which
                        is exactly what this is. */}
                    <label className="izy-field">Service
                        <select value={serviceValue} onChange={(e) => setService(e.target.value)}>
                            <option value="">any</option>
                            <optgroup label="Service level">
                                <option value="scheduled">scheduled</option>
                                <option value="stat">STAT</option>
                                <option value="adhoc">ad hoc</option>
                            </optgroup>
                            <optgroup label="Handling">
                                <option value={`${HANDLING}refrigerated`}>Fridge items</option>
                                <option value={`${HANDLING}controlled`}>Controlled items</option>
                            </optgroup>
                        </select>
                    </label>
                    {/* The placeholder says what it now accepts. It matched a
                        username exactly and case sensitively while the table
                        beside it printed names, so the one word a dispatcher
                        could read off a row was the one word that returned
                        nothing. See couriersMatching in modules/uh/orders.ts. */}
                    <label className="izy-field">Courier
                        <input value={get('assignedTo')} onChange={(e) => set('assignedTo', e.target.value)} placeholder="name or username, or unassigned" />
                    </label>
                    <label className="izy-field">Reference
                        <input value={get('ref')} onChange={(e) => set('ref', e.target.value)} placeholder="Rx number" />
                    </label>
                    <label className="izy-field" style={{ minWidth: 150 }}>Late only
                        <span><input type="checkbox" checked={get('overdue') === 'true'} onChange={(e) => set('overdue', e.target.checked ? 'true' : '')} /> past due</span>
                    </label>
                    {/* THE STOPS WITH NOTHING TO SHOW FOR THEMSELVES.
                        A courier whose upload will not go at the door may
                        carry on rather than stand there holding medication,
                        so a settled order can have no picture behind it.
                        Until this, the only thing that found one was
                        University Health asking for that proof.

                        BOTH ENDINGS, since 18 November: a delivery wants
                        its signed form or doorstep picture, a failed stop
                        wants its exception photograph. The server asks each
                        outcome for its own proof rather than for "a
                        photograph", which would call a delivery evidenced
                        by the picture of why it did not happen.

                        AND THE ONES THAT NEVER ENDED, since 22 November.
                        An order still sitting at assigned the morning after
                        has no proof of anything, and that is a worse gap
                        than a delivery missing its picture rather than a
                        lesser one: nobody has said what became of the
                        medication. It was reported from production as the
                        filter finding nothing, which is exactly what it
                        looks like from here.

                        A pending order is still not here. It was never
                        given to a courier, so it is a dispatch gap rather
                        than a missing proof, and Late only beside this
                        already finds it.

                        THE THREE SITUATIONS ARE IN THE LABEL rather than in
                        a note underneath, because the first question
                        anybody asks of an empty result is which rows it was
                        looking at. It is a long label and it is shorter
                        than the conversation it saves.

                        {' '} IS LOAD-BEARING. This label is a flex column,
                        so the two halves are separate boxes and a screen
                        reader reads their concatenation. The sibling above
                        gets its space for free by being one line long; this
                        one is wrapped over several, and the JSX transform
                        drops the space at the start of the line -- Chrome
                        read out "Proof of deliverydelivered, no photo"
                        while the screen looked perfectly correct.

                        DO NOT RELY ON THE TEST TO CATCH IT IF YOU REMOVE
                        THIS. jsdom renders the space whether or not it is
                        written, so the suite is green either way; this was
                        found by looking at the real page, on 18 November
                        2026, and only the real page can find it again. */}
                    <label className="izy-field" style={{ minWidth: 250 }}>Proof of delivery
                        <span>
                            <input
                                type="checkbox"
                                checked={get('noPhoto') === 'true'}
                                onChange={(e) => set('noPhoto', e.target.checked ? 'true' : '')}
                            />{' '}delivered or failed with no photo, or never finished</span>
                    </label>
                    {/* ── THE DELIVERIES OUTSIDE EVERY PRICED ZONE ─────────
                        Asked for on 3 December 2026.

                        IT SENDS `zone=out_of_area`, THE PARAMETER THE BOARD
                        HAS ALWAYS SENT, rather than anything new: the
                        server reads it as `o.zone IS NULL`, which is the
                        one definition of out of area in the system. A
                        second parameter meaning the same thing is a second
                        thing to keep in step with the zone table.

                        A CHECKBOX AND NOT A SIXTH ENTRY IN A ZONE DROPDOWN,
                        because this screen has no zone dropdown and the
                        question is a yes/no one: Addendum 2 clause 9 makes
                        these the stops that need prior authorisation
                        before they can be billed, so "show me the ones
                        that need chasing" is the whole use.

                        Unticked it sends NOTHING, not `zone=`. An empty
                        parameter is a filter the server has to decide to
                        ignore, and the request with the box off is then
                        not the request this screen made yesterday. */}
                    <label className="izy-field" style={{ minWidth: 190 }}>Out of zone
                        <span>
                            <input
                                type="checkbox"
                                checked={get('zone') === 'out_of_area'}
                                onChange={(e) => set('zone', e.target.checked ? 'out_of_area' : '')}
                            />{' '}Deliveries made outside UH established zips</span>
                    </label>
                    <button
                        className="izy-btn secondary"
                        type="button"
                        onClick={() => {
                            setParams(new URLSearchParams(), { replace: true });
                            setRecipientName('');
                            setSearchingFor('');
                        }}
                    >Clear</button>
                    {/* Carries the same query the list was built from, so the
                        file is what is on screen. A plain link rather than a
                        fetch and a blob: a blob URL would keep a copy of a
                        spreadsheet full of patient names alive in the tab
                        until it was closed. */}
                    {/* OFF WHILE A NAME SEARCH IS RUNNING. The export is a
                        plain link carrying the query string, which is the
                        whole reason it can claim to be "what is on screen" --
                        and a name is deliberately not in that query string.
                        Left enabled it would hand somebody a spreadsheet of
                        the whole day labelled as their search. */}
                    {searchingFor === '' ? (
                        <>
                            <a className="izy-btn secondary" href={`/api/projects/${code}/uh/orders/export.xlsx${query ? `?${query}` : ''}`}>
                                Export to Excel
                            </a>
                            {/* ── THE SAME WEEK, WITH THE DOCUMENTS IN IT ──
                                University Health have had this on their own
                                portal since the bundler was built, and when
                                they ring about a week's proofs it is dispatch
                                who answer. Sending them to find an
                                administrator for a file the system already
                                makes is the kind of gap that gets solved by
                                somebody building a second one.

                                IT IS THE PORTAL'S ROUTE, deliberately. A
                                bundler on this router would be a second
                                answer to "what proves this delivery", and
                                that pair has already drifted once -- see the
                                note at the top of pod-photos.ts. The server
                                scopes it to this caller either way.

                                THE DAY BOX IS `date`, NOT `serviceDate`.
                                This screen filters one service date; the
                                portal's gatherOrders anchors on from/to and
                                takes `date` as the shorthand for both ends.
                                Passing the whole query string straight
                                through would have dropped the day silently
                                and bundled whatever the default range was,
                                which is a much larger file about the wrong
                                week. */}
                            <a className="izy-btn secondary" href={`/api/projects/${code}/uh/client/orders-with-pod.zip${podQuery ? `?${podQuery}` : ''}`}>
                                Export with proof of delivery
                            </a>
                        </>
                    ) : (
                        <span className="izy-muted">Export is off while searching by name</span>
                    )}

                    {/* ── SENDING THE DAY TO THE CLIENT, from the screen that
                        already has the day on it.

                        THE ENDPOINT WANTS ONE DATE, and until 19 December
                        2026 so did the buttons: they appeared only when the
                        two boxes held the same one, because an attachment
                        covering a range would be a file whose name is a
                        lie. Reported on 19 December as the button
                        disappearing. The attachment is still one day; the
                        button now takes the range and sends it as one
                        email a day, each its own PDF, which is what the
                        mail accommodates. See EmailPodsButton.

                        The count is the server's own, over the same filters
                        this screen is showing -- delivered plus failed, the
                        two statuses that are billed and the two the server
                        collects. Zero disables the button, because finding
                        out there was nothing to send from a 404 is worse
                        than being told before pressing it. */}
                    {/* ── AND ONLY AN ADMINISTRATOR SEES IT, from 18 December
                        2026. The server is the guard -- pod-email.ts is
                        admin and the access matrix asserts it -- and this
                        is so the button is not DRAWN for somebody it would
                        refuse.
                        
                        There was no role test here at all. It did not leak:
                        a pharmacy cannot load `summary`, so the block never
                        rendered for one. But that is the data failing, not
                        a decision, and it held only while the summary
                        stayed out of reach -- a courier CAN load it, and
                        would have been shown a button that answers 403.
                        The screen now says who it is for. */}
                    {from !== '' && summary !== null && project?.role === 'admin' && (
                        <>
                            {podSiteId !== null && (
                                <EmailPodsButton
                                    code={code}
                                    siteId={podSiteId}
                                    pharmacy={sites.find((s) => s.id === podSiteId)?.name}
                                    serviceDate={from}
                                    to={to}
                                    orderCount={podCount}
                                />
                            )}
                            {/* Every counter that worked that day. Shown with
                                no pharmacy chosen, because that is when it is
                                the thing being asked for; beside a single
                                pharmacy it reads as a wider version of the
                                button next to it and gets pressed by
                                mistake. */}
                            {podSiteId === null && (
                                <EmailPodsButton code={code} serviceDate={from} to={to} orderCount={podCount} />
                            )}
                        </>
                    )}
                    <button className="izy-btn secondary" type="button" onClick={() => { void load(); }}>Refresh</button>
                </div>
                {/* ── BY PATIENT NAME, AND NOT IN THE ADDRESS BAR ───────────
                    Its own row with its own button, because it does not
                    behave like the filters above it: those update the URL as
                    you type and survive a reload, and this one deliberately
                    does neither. Typing into it changes nothing until it is
                    submitted, and a refresh forgets it. */}
                <form
                    className="izy-row"
                    style={{ marginTop: 8 }}
                    onSubmit={(e) => {
                        e.preventDefault();
                        /* A number too short to ask with is not submitted at
                           all. The server would answer it with nothing, which
                           is safe but reads as "no such patient" -- and the
                           dispatcher would retype the same three digits. */
                        if (tooFewDigits) return;
                        setSearchingFor(recipientName.trim());
                    }}
                >
                    <label className="izy-field" style={{ minWidth: 260 }}>Recipient name or phone
                        <input
                            value={recipientName}
                            onChange={(e) => setRecipientName(e.target.value)}
                            placeholder="a name or number a caller read out"
                        />
                    </label>
                    <button className="izy-btn secondary" type="submit" disabled={tooFewDigits}>Find</button>
                    {/* ── WHAT IS ACTUALLY BEING SEARCHED FOR ──────────────
                        The box and the live search are two different things:
                        typing changes the box, pressing Find changes the
                        search. Emptying the box therefore does NOT stop the
                        search, and the first time that happened it looked
                        like the Courier filter was broken -- a courier typed
                        beside a forgotten name returns nothing, and nothing
                        on screen said a name was still in play.

                        So the term is printed. A filter whose value cannot
                        be seen is a filter that gets blamed on the filter
                        next to it. */}
                    {searchingFor !== '' && (
                        <>
                            {/* WHICH OF THE TWO IT WAS TAKEN AS, not just what
                                was typed. The box accepts either and decides
                                silently, so a dispatcher who gets no rows back
                                needs to be able to see that their "0147" was
                                read as a number and not as a name. */}
                            <span className="izy-pill warn">
                                also matching {searchKeyFor(searchingFor) === 'recipientPhone' ? 'the number' : 'the name'}
                                {' '}“{searchingFor}”
                            </span>
                            <button
                                className="izy-btn secondary"
                                type="button"
                                onClick={() => { setRecipientName(''); setSearchingFor(''); }}
                            >Stop searching</button>
                        </>
                    )}
                </form>
                {/* Typed but not submitted. Without this the box reads as the
                    live filter while the list behind it answers something
                    else. */}
                {tooFewDigits && (
                    <p className="izy-muted" style={{ marginTop: 8 }}>
                        That is {digitsIn(recipientName)} {digitsIn(recipientName) === 1 ? 'digit' : 'digits'}.
                        {' '}Give at least {MIN_PHONE_DIGITS} — the last four of the number will do.
                    </p>
                )}
                {!tooFewDigits && recipientName.trim() !== searchingFor && (
                    <p className="izy-muted" style={{ marginTop: 8 }}>
                        {recipientName.trim() === ''
                            ? 'The box is empty but something is still being matched. Press Find to search for nothing, or Stop searching.'
                            : 'Not applied yet — press Find.'}
                    </p>
                )}
                <p className="izy-muted" style={{ marginTop: 8 }}>
                    A name or number is sent in the request rather than put in the address bar, so it
                    does not reach browser history, proxies or logs — and it is forgotten when this
                    page reloads. Anything made only of digits is taken as a telephone number, and a
                    number is matched whole or on its last digits. The pharmacy reference a caller
                    reads out is still the surer match.
                </p>
            </div>

            {summary && (
                <div className="izy-card">
                    <div className="izy-statline">
                        <span><b>{summary.total}</b> {summary.total === 1 ? 'order' : 'orders'}</span>
                        <span className={summary.overdue > 0 ? 'izy-stat-bad' : undefined}><b>{summary.overdue}</b> overdue</span>
                        {STATUSES.filter((s) => summary.byStatus[s]).map((s) => (
                            <span key={s}>{STATUS_LABEL[s]}: <b>{summary.byStatus[s]}</b></span>
                        ))}
                        <span>
                            on time:{' '}
                            <b>{summary.onTime.rate === null ? 'no data' : `${summary.onTime.rate}%`}</b>
                            {summary.onTime.measured > 0 && <span className="izy-muted"> ({summary.onTime.met} of {summary.onTime.measured})</span>}
                        </span>
                    </div>
                    <p className="izy-muted" style={{ marginTop: 6 }}>
                        On time is measured at arrival, not at delivery: an on-time arrival counts as the success
                        even when nobody answers the door.
                    </p>
                </div>
            )}

            <div className="izy-card">
                {error && <div className="izy-alert error" role="alert">{error}</div>}
                {orders === null ? <Loading label="Loading orders" /> : orders.length === 0 ? (
                    /* ── WHICH KIND OF EMPTY ───────────────────────────────
                       "No orders match these filters" is true when nobody is
                       called that AND when somebody is and has nothing on.
                       The first is a typo to correct, the second is an
                       answer, and reading one as the other is what made the
                       Courier box look broken three times over. The server
                       sends back what the text resolved to; this says it. */
                    <div className="izy-muted">
                        {courierMatch && courierMatch.matched.length === 0 ? (
                            <>
                                No courier here matches “{courierMatch.typed}”, so nothing can be
                                listed. Check the spelling against the Courier column, or clear the box.
                            </>
                        ) : courierMatch && courierMatch.matched.length > 0 ? (
                            <>
                                {courierMatch.matched.map((m) => m.name ?? m.username).join(', ')}
                                {courierMatch.matched.length === 1 ? ' matches' : ' match'} “{courierMatch.typed}”,
                                but {courierMatch.matched.length === 1 ? 'has' : 'have'} no orders matching the
                                other filters — try clearing the date or the status.
                            </>
                        ) : 'No orders match these filters.'}
                    </div>
                ) : (
                    <table className="izy-table">
                        <thead>
                            <tr>
                                <th>Date</th><th>Due</th><th>Order</th><th>Recipient</th><th>Address</th>
                                <th>Zone</th><th>Service</th><th>Status</th><th>Courier</th>
                            </tr>
                        </thead>
                        <tbody>
                            {paged.rows.map((o) => {
                                const label = slaLabel(o.sla);
                                /* The same rule the deliveries list uses: a
                                   row somebody has to do something about is
                                   findable while scrolling past it, not only
                                   once it has been read. Late or failed, and
                                   nothing else: marking half the table marks
                                   nothing. */
                                const needsAttention = o.sla.state === 'overdue' || o.status === 'failed';
                                return (
                                    <tr key={o.id} className={needsAttention ? 'izy-row-bad' : undefined}>
                                        {/* THE DAY, BECAUSE "1:02 PM" DOES NOT SAY WHICH ONE.
                                            Searching a recipient or an address returns their
                                            whole history, and four rows reading 1:02 PM, 1:43
                                            PM, 10:38 PM and 9:27 PM look like one frantic
                                            afternoon rather than four separate days.

                                            PRINTED, NOT FORMATTED. serviceDate is already
                                            YYYY-MM-DD, which is what every other date in this
                                            application is. Putting it through dateFor would
                                            parse it as midnight UTC and render the day before
                                            it in Chicago -- the invoice bug that function's own
                                            comment was written about. A date that is already a
                                            date needs no conversion, and converting it is the
                                            only way to get it wrong. */}
                                        <td className="izy-nowrap">{o.serviceDate}</td>
                                        <td>
                                            {clock(o.dueAt)}
                                            {label.text && <><br /><span className={`izy-pill ${label.tone === 'muted' ? 'muted' : label.tone}`}>{label.text}</span></>}
                                        </td>
                                        <td>
                                            <Link to={`/projects/${code}/orders/${o.id}`}>#{o.id}</Link>
                                            {o.externalRef && <><br /><span className="izy-muted">{o.externalRef}</span></>}
                                        </td>
                                        <td>{o.recipientName}</td>
                                        <td>{o.address}<br /><span className="izy-muted">{o.city} {o.zip}</span></td>
                                        {/* THE MILES, BUT ONLY WHILE THE BOX IS TICKED.
                                            Asked for that way on 3 December 2026: with
                                            the filter off the column reads as it always
                                            has, and with it on every row is unzoned, so
                                            the distance is the one thing left that tells
                                            them apart -- it is what clause 9 prices and
                                            what has to be on the authorisation. One
                                            decimal, and the words alone when nobody has
                                            supplied a distance, which is the state that
                                            stops the line being billed at all. */}
                                        <td>{(() => {
                                            /* A FLAT BAND IS A BAND, NOT A
                                               MISSING ONE. A FedEx counter's
                                               unzoned rows filled this column
                                               with "out of area" while the
                                               invoice billed them zone 1, so
                                               the one column somebody
                                               reconciles a bill against was
                                               the column disagreeing with it. */
                                            const bz = billedZone(o);
                                            if (bz.flat) {
                                                return <>{bz.zone}{' '}<span className="izy-pill muted" title={bz.because}>flat</span></>;
                                            }
                                            return bz.zone === null
                                                ? (
                                                    <span className="izy-pill warn">
                                                        {outOfZone
                                                            ? `Out of zone${typeof o.outOfAreaMiles === 'number' ? ` · ${o.outOfAreaMiles.toFixed(1)} mi` : ''}`
                                                            : 'out of area'}
                                                    </span>
                                                )
                                                : bz.zone;
                                        })()}</td>
                                        {/* THE LEVEL, AND WHAT THE PACKAGE IS UNDER IT.
                                            The flags were on the order page and the
                                            courier's stop screen and nowhere on this
                                            list, so filtering to fridge items gave a
                                            table with nothing on it saying which rows
                                            were fridge items -- a filter nobody could
                                            check. Same presenter as every other
                                            surface, so the words agree with the proof
                                            of delivery. Fridge is the warn tone it
                                            carries everywhere else: it is the one with
                                            a clock on it. */}
                                        <td>
                                            {o.serviceType}
                                            {(o.handlingFlags ?? []).length > 0 && <br />}
                                            {/* THE SPACE IS LOAD-BEARING and jsdom will not
                                                tell you. izy-pill is inline-block with no
                                                margin, so two of them written adjacent --
                                                which is what a bare .map emits -- render
                                                with their rounded ends touching and read
                                                as one smudged pill. Seen on the real page
                                                on 2 December 2026; the suite was green
                                                either way, exactly as the note on the Proof
                                                of delivery label above warns. A leading
                                                space collapses at the start of the line
                                                after the <br />, so the first pill is not
                                                indented by it. */}
                                            {(o.handlingFlags ?? []).map((f) => (
                                                <Fragment key={f}> <span className={`izy-pill ${f === 'Fridge' ? 'warn' : ''}`}>{f}</span></Fragment>
                                            ))}
                                        </td>
                                        <td>{STATUS_LABEL[o.status] ?? o.status}</td>
                                        {/* By name, with a number under it. The username
                                            behind it is an email address, which is why it is
                                            not the second line -- see lib/people.ts. */}
                                        <td>{o.assignedTo
                                            ? <>
                                                {displayName({ name: o.assignedToName ?? '', username: o.assignedTo })}
                                                <CourierPhone phone={o.assignedToPhone} />
                                            </>
                                            : <span className="izy-muted">unassigned</span>}</td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
                {/* THIS USED TO SAY NOTHING UNTIL 500 ROWS, and the request
                    only ever asked for 200, so it never said anything at all.
                    The count now comes from the server's own total over the
                    same filters, so a short list announces itself. */}
                <Pager
                    of={paged}
                    noun="orders"
                    note={total > (orders?.length ?? 0)
                        ? `${orders?.length ?? 0} of ${total} loaded`
                        : undefined}
                />
                {total > (orders?.length ?? 0) && (
                    <p style={{ marginTop: 8 }}>
                        <button type="button" className="izy-btn secondary" onClick={() => void loadMore()} disabled={loadingMore}>
                            {loadingMore ? 'Loading...' : `Load the next ${Math.min(200, total - (orders?.length ?? 0))}`}
                        </button>
                        <span className="izy-muted" style={{ marginLeft: 10 }}>
                            {total - (orders?.length ?? 0)} more match these filters. Narrowing them is quicker than loading everything.
                        </span>
                    </p>
                )}
            </div>
        </>
    );
}
