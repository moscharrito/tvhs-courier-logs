/* What a University Health pharmacist sees.
 *
 * The screen answers the question a pharmacist actually rings us about: where
 * is the medication I sent this morning, and what happened to the one that did
 * not arrive. So today is the default, the counts are at the top, and anything
 * that failed is at the top of the list rather than sorted by time with the
 * failures buried in the middle.
 *
 * It shows their own pharmacies only, and nothing about our couriers beyond a
 * first name. Both of those are enforced by the server; this screen never
 * receives the rest, which is why it cannot leak it by accident later.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { clockFor, todayRange } from '../../lib/when';
import { Loading } from '../../app/Loading';
import { Section } from '../../app/Section';
import { Pager, usePaged } from '../../app/Pager';
import { Thread } from '../../app/Thread';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { useLive, agoLabel } from '../../app/useLive';
import { describeFilter } from '../../lib/drilldown';
import { slaLabel, type Sla } from './Orders';
import { ListDrops } from './ListDrops';
import { CourierPhone } from '../../lib/CourierPhone';

interface Pharmacy { id: number; code: string; name: string }

/**
 * How far away a delivery is, as the server worked it out.
 *
 * A POSITION IN A QUEUE, NOT A ROUTED ARRIVAL. The server cannot send a
 * patient's address to a routing service, so this is "N stops ahead of it at
 * about M minutes a stop" and `note` says so in those words. Rendering it as
 * a clock time would turn an average into a promise, which is why nothing
 * here formats one.
 *
 * Optional because a page served by an older server has no such field, and a
 * portal that throws is worse than one missing a column.
 */
interface Eta {
    /** Minutes from now. Null for every basis but 'estimated'. */
    minutes: number | null;
    stopsAhead: number | null;
    basis: 'no_run' | 'not_collected' | 'no_history' | 'too_far' | 'arrived' | 'estimated';
    /** One sentence saying what this is, or why there is no figure. */
    note: string;
}

/**
 * "about 25 minutes", "about 1 hr 20 min".
 *
 * Rounded to five minutes above a quarter of an hour, because the input is a
 * median multiplied by a queue length and "about 73 minutes" claims a
 * precision it has not got.
 */
export function awayLabel(minutes: number): string {
    const m = minutes > 15 ? Math.round(minutes / 5) * 5 : minutes;
    if (m < 60) return `about ${m} min`;
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return rest === 0 ? `about ${h} hr` : `about ${h} hr ${rest} min`;
}

interface ClientOrder {
    id: number; reference: string; serviceType: string; serviceDate: string;
    pharmacy: string; recipientName: string; address: string; city: string; zip: string;
    /** Null is out of area, which is the value worth seeing. */
    zone: number | null;
    status: string; receivedAt: string; dueAt: string | null; pickedUpAt: string | null;
    arrivedAt: string | null; deliveredAt: string | null; returnedAt: string | null;
    receivedBy: string; noSignatureReason: string; failureReason: string;
    courier: string;
    /* A number to ring the courier on. Optional: a browser holding a cached
       bundle can outlive the server that grew this field, and the component
       below renders "N/A" for an absence either way. */
    courierPhone?: string | null;
    sla: Sla;
    /** How far away it is. See the Eta note above; absent on an older server. */
    eta?: Eta | null;
    /* How the pharmacy sent it (drizzle/0051). Optional so a page served by
       an older server renders rather than throwing: these are new fields on
       an endpoint the portal already had. */
    handlingFlags?: string[];
    signatureRule?: 'anyone' | 'adult' | 'patient_only';
    authorisedSigners?: string;
    refrigerated?: boolean;
    controlled?: boolean;
    idRequired?: boolean;
}

interface ListResponse {
    from: string; to: string; pharmacies: Pharmacy[];
    orders: ClientOrder[]; truncated: boolean; notes: string[];
    /* How many the range holds, whatever came back. The contract manager
     * could previously only be told that there were "more", which is not
     * something you can reconcile a month against. Optional because an older
     * server does not send it, and `orders.length` is the honest fallback. */
    total?: number;
    /** The ceiling that produced this answer, and the highest one allowed. */
    limit?: number;
    maxRows?: number;
}

/* What "show everything" asks for.
 *
 * The SERVER holds the real ceiling and clamps this to it, so the two cannot
 * disagree in a direction that matters: a number past the ceiling comes back
 * as the ceiling, with `maxRows` saying what it was. The figure here only has
 * to be large enough to mean "all of it" for a month of nine pharmacies. */
const ALL_ROWS = 10_000;

interface SummaryResponse {
    serviceDate: string; timezone: string; pharmacies: Pharmacy[];
    byStatus: Record<string, number>; total: number;
    /* Everything without an outcome: see OPEN_STATUSES on the server. */
    outstanding: number; delivered: number; notDelivered: number;
    /* Its own figure now. It is in the total and was in none of the other
     * three, so the numbers at the top of the page did not add up on any day
     * something was cancelled. Optional only so an older server does not
     * blank the row. */
    cancelled?: number;
    /* Whether this contract takes its lists through the portal at all. The
     * server holds it (listRelease.allowPortalUpload) and refuses the upload
     * when it is off, so this only decides whether to offer the link.
     * Absent reads as off, which is the safe direction: an older server that
     * does not send it has not had the setting switched on. */
    canUploadList?: boolean;
    /** True for the contract manager: they may reset their own counters'
     *  passwords. Absent for an ordinary pharmacy. */
    canResetPortalPasswords?: boolean;
    /* True for an account that oversees the contract rather than standing
     * at a counter -- the contract manager and the billing staff. It grants
     * nothing: it decides whether the COUNTER'S OWN panels are offered.
     * Absent reads as a counter, which is the safe direction: an older
     * server that does not send it leaves the screen exactly as it was. */
    overseesContract?: boolean;
    notes: string[];
}

const STATUS_LABEL: Record<string, string> = {
    pending: 'Received by us', ready: 'Waiting for a courier', assigned: 'Courier assigned',
    picked_up: 'On the way', delivered: 'Delivered', failed: 'Not delivered', cancelled: 'Cancelled',
};

/** Failures first: they are the only rows that need a person to do something. */
const needsAttention = (o: ClientOrder) => o.status === 'failed' || o.sla.state === 'overdue';

/**
 * Which tone a status carries.
 *
 * Deliberately not one colour per status. Three outcomes matter to somebody
 * reading this page: it arrived, it did not, or it is still in the air. A
 * palette with seven entries is a legend nobody reads.
 *
 * The names are izy-pill's, which the whole application already uses, rather
 * than a second vocabulary invented here: '' is the green default, 'off' is
 * the refusal red, 'warn' is amber and 'muted' is grey.
 */
function statusTone(o: ClientOrder): string {
    if (o.status === 'delivered') return '';
    if (o.status === 'failed') return 'off';
    if (o.status === 'cancelled') return 'muted';
    return o.sla.state === 'overdue' ? 'off' : 'warn';
}

/**
 * One of the four figures at the top, as something you can open.
 *
 * A button rather than a link because it narrows the page it is already on.
 * Nought is not a link: there is nothing behind it, and a reader who clicks
 * one and lands on "Nothing for this day" learns only that the page is
 * unreliable.
 */
function Count({ n, label, onPick }: { n: number; label: string; onPick: () => void }) {
    if (n === 0) return <><b>{n}</b><span>{label}</span></>;
    return (
        <>
            <b>
                <button type="button" className="izy-link" onClick={onPick} aria-label={`Show the ${n} ${label}`}>
                    {n}
                </button>
            </b>
            <span>{label}</span>
        </>
    );
}

/* ─── WHO IS CARRYING TODAY'S WORK.
 *
 * The dispatch board's lane, with every control taken off it. What the
 * server will and will not put in here -- this counter's stops only, a
 * first name, no last-seen, no position -- is decided in the /drivers
 * route in modules/uh/client-portal.ts, and nothing on this page can
 * widen it: a field the server does not send cannot be drawn.
 *
 * TAKEN OFF ON 25 NOVEMBER AND BACK ON THE 26TH, FOR COUNTERS ONLY. The
 * accounts that rejected it oversee nine pharmacies between them -- the
 * contract manager and billing -- and for them it really was a roster of
 * which of our staff is carrying somebody's parcels. A counter is not in
 * that position: the four parcels in that van this afternoon are its
 * own. `forCounter` on the response is the gate and the server is the
 * one that decides it; see the note at /drivers. */
interface PortalLane {
    run: { id: number; label: string };
    courier: { name: string; onShift: boolean };
    /** In run sequence. The numbers have gaps: a gap is another counter's stop. */
    stops: Array<{ sequence: number; order: ClientOrder }>;
    /** The next one of THIS pharmacy's stops still to do. */
    currentStopOrderId: number | null;
    counts: { total: number; remaining: number; done: number; overdue: number };
}

interface DriversResponse {
    serviceDate: string;
    lanes: PortalLane[];
    /**
     * Whether the figures below are this account's OWN counters' work.
     *
     * NOT A PERMISSION. Whether the section appears at all is decided by
     * whether the server sent any lanes -- the contract manager and
     * billing get none, which is the gate. This only decides what the
     * heading and the caption claim about the arithmetic.
     *
     * False is our own staff, reading the portal through: there is no
     * one counter to narrow to, so the lanes are the whole contract.
     *
     * READ AS `=== true` AND NEVER FOR ABSENCE, because the two mistakes
     * are not equal. Calling the contract "your own deliveries" invites
     * a pharmacist to read nine counters' work as theirs; calling one
     * counter "the whole contract" merely overstates what they are
     * looking at. So a response that does not say falls to the second.
     */
    forCounter?: boolean;
    notes: string[];
}

/**
 * The stops inside one lane, paged.
 *
 * Its own pager, like the board's, because one page number shared across
 * every lane would turn "page 2" into a different driver's second page.
 */
function PortalLaneStops({ lane, clock }: { lane: PortalLane; clock: (iso: string | null) => string }) {
    const paged = usePaged(lane.stops);
    if (lane.stops.length === 0) return <div className="izy-muted">No stops yet.</div>;
    return (
        <>
            {paged.rows.map((stop) => (
                <PortalStopRow
                    key={stop.order.id}
                    order={stop.order}
                    sequence={stop.sequence}
                    current={lane.currentStopOrderId === stop.order.id}
                    clock={clock}
                />
            ))}
            <Pager of={paged} noun="stops" />
        </>
    );
}

/**
 * One stop, as a row, in the board's own shape and classes.
 *
 * TWO COLUMNS WHERE THE BOARD HAS THREE. The third is the board's control
 * cell, and there is no control to put in it. The row is not a link
 * either: #9047 on the board opens our staff order page, which is not a
 * page a pharmacy has. Their way into a delivery is the Proof button on
 * the list below, which is already theirs.
 */
function PortalStopRow({ order, sequence, current, clock }: {
    order: ClientOrder;
    sequence: number;
    current: boolean;
    clock: (iso: string | null) => string;
}) {
    const label = slaLabel(order.sla);
    return (
        <div className={`izy-stop-row is-view-only${current ? ' is-current' : ''}`}>
            <div className="izy-stop-row-what">
                <b>{sequence}. </b>
                #{order.id}
                {' '}<span className="izy-muted">{order.serviceType}</span>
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
        </div>
    );
}

export function ClientPortal() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);
    /* The zone that matters here is the contract's, because this is the page
       University Health reads a proof of delivery against, and the PDF behind
       the Proof button is printed in it. */
    const timezone = useProjectTimezone(code);
    const clock = clockFor(timezone);
    const [params, setParams] = useSearchParams();
    const base = `/api/projects/${code}/uh/client`;

    const [summary, setSummary] = useState<SummaryResponse | null>(null);
    const [list, setList] = useState<ListResponse | null>(null);
    const [drivers, setDrivers] = useState<DriversResponse | null>(null);
    const [open, setOpen] = useState<number | null>(null);
    const [msg, setMsg] = useState<string | null>(null);
    /* Whether this reader has asked for the whole range rather than the first
       page. Component state rather than a URL parameter on purpose: it is a
       thing somebody did to this screen, not a view worth putting in a link
       and sending to a colleague on hospital wifi. */
    const [showAll, setShowAll] = useState(false);

    /* TODAY, NOT BLANK. Blank meant no filter at all, so University
       Health opened this on every delivery there had ever been and read
       the first page of it. Emptying either box still clears the filter;
       it is the opening answer that changed. */
    const opening = todayRange(timezone);
    const from = params.get('from') ?? opening.from;
    const to = params.get('to') ?? opening.to;
    const status = params.get('status') ?? '';
    const reference = params.get('reference') ?? '';
    /* The one box. `reference` stays read for links made before it existed:
       a bookmark somebody saved should not stop working. */
    const search = params.get('q') ?? '';
    const siteId = params.get('siteId') ?? '';
    /* Carried so the service-level rows on the performance page can drill in
       here. There is no control for it on this page: it arrives by link, and
       the "showing" line below says it is applied so nobody is left looking
       at a short list with no visible reason. */
    const serviceType = params.get('serviceType') ?? '';

    const query = new URLSearchParams();
    if (from) query.set('from', from);
    if (to) query.set('to', to || from);
    if (status) query.set('status', status);
    if (reference) query.set('reference', reference);
    if (siteId) query.set('siteId', siteId);
    if (serviceType) query.set('serviceType', serviceType);
    if (search) query.set('q', search);
    const qs = query.toString();

    /* The list query, which is the filters plus however much of them this
       reader asked for. Kept apart from `query` so the export links below
       carry the filters and NOT the row ceiling: a spreadsheet cut to the
       first page of a screen is the bug this whole change is about. */
    const listQuery = new URLSearchParams(query);
    if (showAll) listQuery.set('limit', String(ALL_ROWS));
    const listQs = listQuery.toString();

    const load = useCallback(async () => {
        setMsg(null);
        try {
            const [s, l, d] = await Promise.all([
                api<SummaryResponse>(`${base}/summary`),
                api<ListResponse>(`${base}/orders${listQs ? `?${listQs}` : ''}`),
                /* The day being looked at, not today: a pharmacist who has
                   put yesterday in the date box is asking who carried
                   yesterday's work, and a driver list stuck on today would
                   be the one thing on the screen describing a different
                   day. `from` is the opening today-range when nobody has
                   touched the boxes.

                   AND ITS OWN FAILURE, SWALLOWED. This section is not
                   served to three of the thirteen accounts and was absent
                   from every build before the 26th, so a 404 or an error
                   from it is an ordinary state of the world -- and it
                   must not be able to take the deliveries list down with
                   it, which is what the page is actually for. */
                api<DriversResponse>(`${base}/drivers?date=${encodeURIComponent(from)}`)
                    /* A 200 WITHOUT LANES IS THE SAME ABSENCE. A server or
                       a proxy that answers this path with some other body
                       has not served the section either, and the render
                       below reads `lanes.length` on anything that is not
                       null -- so it is made null here, once, rather than
                       guarded at every place the lanes are read. */
                    .then((d) => (Array.isArray(d?.lanes) ? d : null))
                    .catch(() => null),
            ]);
            setSummary(s);
            setList(l);
            setDrivers(d);
        } catch (err) {
            setMsg(err instanceof ApiError ? err.message : 'Could not load your deliveries.');
        }
        /* `from` as well as listQs. It is already inside listQs today, so
           this changes nothing at runtime -- it is here so that a later
           edit which drops the date from the list query does not quietly
           freeze the driver list on whatever day it first loaded. */
    }, [base, listQs, from]);
    useEffect(() => { void load(); }, [load]);

    /* The screen stays current on its own, because this sits open on a
       pharmacy counter all day and the question it answers changes under the
       reader. It stops when the tab is hidden and when a pharmacist pauses it
       to read a row without it moving. */
    const live = useLive(load, 20);


    /* Attention first: a pharmacist opening this wants the ones that went
       wrong, and those must not be on page 4. The paging itself moved into
       DeliveryTable, which is the only thing that renders these. */
    const rows = [...(list?.orders ?? [])].sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));

    /* By pharmacy, preserving the attention-first order inside each. Built
       from the rows actually returned rather than from the account's
       pharmacies, so a pharmacy with nothing today does not appear as an
       empty section somebody has to collapse. */
    const groups = [...rows.reduce((map, o) => {
        const list2 = map.get(o.pharmacy) ?? [];
        list2.push(o);
        map.set(o.pharmacy, list2);
        return map;
    }, new Map<string, ClientOrder[]>())].sort((a, b) => a[0].localeCompare(b[0]));
    /* Eight counters today, so this control stays hidden. It is here so a
       contract that adds a site is not also the thing that discovers this
       list was never paged. Each pharmacy's own table pages separately,
       inside DeliveryTable. */
    const pagedGroups = usePaged(groups);

    if (!project) {
        return (<><h1>Not available</h1><Link className="izy-btn secondary" to="/">Back</Link></>);
    }
    if (summary === null || list === null) {
        return msg
            ? (<><h1>Deliveries</h1><div className="izy-alert error" role="alert">{msg}</div></>)
            : <div className="izy-card"><Loading label="Loading your deliveries" /></div>;
    }

    const set = (key: string, value: string) => {
        const next = new URLSearchParams(params);
        if (value === '') next.delete(key); else next.set(key, value);
        setParams(next, { replace: true });
    };

    /**
     * Today, narrowed to one status, from a figure at the top of the page.
     *
     * The other filters are dropped rather than kept: the counts are for
     * today across this account, so leaving a pharmacy or a reference in
     * place would show fewer rows than the number just clicked. A figure that
     * disagrees with the list underneath it is the one thing this page cannot
     * afford, because somebody quotes it at us later.
     */
    const today = (status: string) => {
        const next = new URLSearchParams();
        next.set('from', summary.serviceDate);
        next.set('to', summary.serviceDate);
        if (status !== '') next.set('status', status);
        setParams(next, { replace: true });
    };

    /* What the list is currently narrowed to, in words, for somebody who
       arrived here by clicking a number on the performance page and needs to
       know which number they clicked.

       ── THE DEFAULT DAY IS NOT A NARROWING, and leaving it in made this
       banner permanent. Since 22 November the page opens on today at both
       ends rather than blank, so `from` and `to` are always set; describing
       them would put "Showing 2026-11-22" above every visit, next to a
       "Show everything for today" button that does nothing because today is
       already what you are looking at. A control that cannot change
       anything teaches people to ignore the row it sits in, and that row
       is the only thing explaining a short list to somebody who arrived by
       link.

       The dates are left out ONLY when they are exactly the opening pair.
       A real one-day filter arriving by link -- from the performance page,
       on a day that happens to be today -- is a narrowing somebody chose,
       but it is also indistinguishable from the default and reads the same
       either way: the card heading underneath prints the day regardless. */
    const opened = todayRange(timezone);
    const defaultDay = from === opened.from && to === opened.to;
    const narrowedTo = describeFilter(
        {
            from: defaultDay ? '' : from,
            to: defaultDay ? '' : to,
            status,
            siteId,
            serviceType,
            reference,
        },
        summary.pharmacies.find((p) => String(p.id) === siteId)?.name,
    );

    const detail = rows.find((o) => o.id === open) ?? null;

    return (
        <>
            {/* THE COUNTER'S NAME IS THE HEADING when there is one counter.
            
                It read "Deliveries", with the pharmacy demoted to grey text
                underneath, which is the right way round for the contract
                manager looking at eight of them and the wrong way round for
                Robert B. Green looking at their own. A pharmacist opening
                their portal should see their pharmacy's name first; it is
                the difference between their screen and a filtered view of
                ours. Eight counters keep the generic heading, because no one
                of them is the subject. */}
            {summary.pharmacies.length === 1 ? (
                <>
                    <h1>{summary.pharmacies[0]!.name}</h1>
                    <p className="izy-sub">
                        Deliveries for {summary.serviceDate}
                        {/* Named, because every time below it is in this zone
                            and the reader may not be. */}
                        {' · '}{summary.timezone}
                    </p>
                </>
            ) : (
                <>
                    <h1>Deliveries</h1>
                    <p className="izy-sub">
                        {summary.pharmacies.map((p) => p.name).join(', ') || 'No pharmacies assigned'}
                        {' · '}{summary.serviceDate}
                        {' · '}{summary.timezone}
                    </p>
                </>
            )}

            {/* Karthik Munnam's reporting list, one click away rather than a
                workbook somebody has to email them. */}
            <p>
                <Link className="izy-btn secondary" to={`/projects/${code}/performance`}>
                    Performance and reports
                </Link>
                {/* The other direction: this page says what happened to the
                    list, and that one is where the next list comes from. A
                    pharmacy that can read its deliveries here and still has
                    to email tomorrow's spreadsheet is doing the job twice.

                    Offered only where the contract has agreed to it. Until
                    University Health say whether lists come through the
                    portal or by email, the answer is email, and a link to a
                    page the server would refuse is worse than no link.

                    AND NOT TO SOMEBODY WITHOUT A COUNTER. The contract
                    manager and the billing staff oversee nine pharmacies
                    and dispense at none, so "send a list" on their screen
                    is a question with no answer: whose list, from which
                    counter? Off for them from 12 November 2026, on
                    University Health's own reading of the page. */}
                {summary.canUploadList === true && summary.overseesContract !== true && (
                    <>
                        {' '}
                        <Link className="izy-btn secondary" to={`/projects/${code}/send-list`}>
                            Send a list
                        </Link>
                    </>
                )}
                {/* The contract manager only, and deliberately NOT the
                    billing staff beside him: they read and export, and
                    rotating a counter's password stays with the person who
                    runs the contract. It is the membership that decides, not
                    this line -- billing simply does not carry the capability
                    -- so the link and the endpoint behind it cannot
                    disagree. */}
                {summary.canResetPortalPasswords === true && (
                    <>
                        {' '}
                        <Link className="izy-btn secondary" to={`/projects/${code}/pharmacy-logins`}>
                            Pharmacy logins
                        </Link>
                    </>
                )}
            </p>

            {msg && <div className="izy-alert error" role="alert">{msg}</div>}
            {summary.notes.map((n) => (
                <div key={n} className="izy-alert warn" role="status">{n}</div>
            ))}

            <div className="izy-card">
                <div className="izy-row-between">
                    <h2>Today</h2>
                    {/* What a live screen owes its reader: whether it is live,
                        when it last managed to look, and a way to stop it
                        moving while they read a row. */}
                    <span className="izy-muted">
                        <span aria-hidden="true">{live.paused ? '■' : '●'}</span>
                        {' '}{live.paused ? 'Paused' : 'Live'}
                        {' · '}
                        <span role="status" aria-live="off">updated {agoLabel(live.secondsAgo)}</span>
                        {' '}
                        <button
                            type="button"
                            className="izy-btn secondary"
                            onClick={() => live.setPaused(!live.paused)}
                        >
                            {live.paused ? 'Resume' : 'Pause'}
                        </button>
                        {' '}
                        <button type="button" className="izy-btn secondary" onClick={live.refresh} disabled={live.busy}>
                            {live.busy ? 'Refreshing' : 'Refresh'}
                        </button>
                    </span>
                </div>
                {/* THE COUNTS ARE THE TOP OF THE DRILL-DOWN AND ARE LINKS.
                    Each one sets the filters below rather than navigating
                    away, so the rows that appear are the ones the figure
                    counted, on today, and the reader can see in the filter
                    boxes exactly what they are now looking at.

                    They are buttons rather than anchors because this changes
                    the query on the page it is already on. */}
                <div className="izy-stats">
                    {/* "SENT TO COURIER", NOT "SENT TO US".

                        This page is read by University Health, so "us" is
                        whoever the reader takes it to mean -- and on a screen
                        with their own name at the top, the natural reading is
                        the hospital. It is the opposite: the figure counts
                        what the pharmacy handed to the courier. Renamed on
                        their own reading of it, 12 November 2026. */}
                    <div><Count n={summary.total} onPick={() => today('')} label="sent to courier" /></div>
                    <div><Count n={summary.outstanding} onPick={() => today('open')} label="still out" /></div>
                    <div><Count n={summary.delivered} onPick={() => today('delivered')} label="delivered" /></div>
                    <div className={summary.notDelivered > 0 ? 'izy-stat-bad' : undefined}>
                        <Count n={summary.notDelivered} onPick={() => today('failed')} label="not delivered" />
                    </div>
                    {summary.cancelled !== undefined && summary.cancelled > 0 && (
                        <div><Count n={summary.cancelled} onPick={() => today('cancelled')} label="cancelled" /></div>
                    )}
                </div>
                <p className="izy-muted">
                    Any of these opens the deliveries behind it. Still out, delivered, not delivered
                    and cancelled add up to what was sent to the courier.
                </p>
            </div>

            <div className="izy-card">
                <div className="izy-row">
                    <label className="izy-field">From
                        <input type="date" value={from} onChange={(e) => set('from', e.target.value)} />
                    </label>
                    <label className="izy-field">To
                        <input type="date" value={to} onChange={(e) => set('to', e.target.value)} />
                    </label>
                    <label className="izy-field">Status
                        <select value={status} onChange={(e) => set('status', e.target.value)}>
                            <option value="">any</option>
                            {Object.entries(STATUS_LABEL).map(([value, label]) => (
                                <option key={value} value={value}>{label}</option>
                            ))}
                        </select>
                    </label>
                    {summary.pharmacies.length > 1 && (
                        <label className="izy-field">Pharmacy
                            <select value={siteId} onChange={(e) => set('siteId', e.target.value)}>
                                <option value="">any</option>
                                {summary.pharmacies.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                        </label>
                    )}
                    <label className="izy-field">Search
                        <input
                            value={search}
                            onChange={(e) => set('q', e.target.value)}
                            placeholder="RX-1234, a pharmacy, delivered, zone 2"
                        />
                    </label>
                    <button className="izy-btn secondary" type="button" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
                        Clear
                    </button>
                </div>
                {/* Said plainly, because a pharmacist will otherwise try it and
                    assume the system is broken when it returns nothing. */}
                <p className="izy-muted">
                    One box: your own reference, a pharmacy, a status, a service level or a zone.
                    Patient names and addresses are deliberately not searchable, and that is not an
                    omission: a name typed into a search box ends up in the URL, and URLs reach
                    browser history, proxies and server logs.
                </p>
            </div>

            {/* ──────────────────────────────────────────────────────────
                WHO IS CARRYING IT. Above the deliveries, because "is anyone
                out with my work" is the question asked first, and "where is
                delivery 9047" is asked second and answered by the table
                below.

                THE DISPATCH BOARD'S LANE, which is what was asked for: the
                same fold, the same stop rows, the same pager inside it.
                What is not here is everything that writes -- Return to
                pool, the two sequence buttons, and dragging a stop between
                drivers. All three would let one counter rearrange a run
                that is carrying another counter's work. The server sends no
                control either, so this is not a screen that could be made
                live by someone editing only this file.

                The stops are this pharmacy's stops. See the /drivers route
                in modules/uh/client-portal.ts for why, and for why the
                sequence numbers therefore have gaps in them.

                LANES ARE THE WHOLE CONDITION, and that is deliberate. Who
                may see this is the server's business -- the contract
                manager and billing are sent none -- so a page that also
                tried to decide it would be a second copy of a rule that
                has already changed once. The null is the request having
                failed or never been served. An empty list is a quiet day,
                and a heading over nothing would be read as drivers having
                gone missing.
                ────────────────────────────────────────────────────────── */}
            {drivers !== null && drivers.lanes.length > 0 && (
                <>
                    {/* THE HEADING MOVES WITH THE ARITHMETIC. "your
                        deliveries" over the whole contract would be
                        wrong in the one direction that matters, so the
                        two readers get two sentences rather than one
                        that is true for neither. */}
                    <h2 id="portal-drivers-heading">
                        {drivers.forCounter === true
                            ? 'Drivers out with your deliveries'
                            : 'Drivers out across the contract'}
                    </h2>
                    <p className="izy-muted">
                        {drivers.serviceDate}
                        {' · '}
                        {/* SAID OUT LOUD, because a pharmacist who knows a
                            driver has twenty stops will otherwise read "4 of
                            6 done" as the driver's whole day and conclude
                            they have stopped working. */}
                        {drivers.forCounter === true
                            ? <>every figure here is your own deliveries only,
                                not the driver’s whole round</>
                            /* And the staff reading: no counter to narrow
                               to, so these ARE the driver's whole rounds.
                               Said just as plainly, because somebody
                               checking a pharmacy's screen needs to know
                               they are not looking at what the pharmacy
                               looks at. */
                            : <>every pharmacy on the contract — this is not what one
                                counter sees</>}
                    </p>
                    <div className="izy-board-lanes">
                        {drivers.lanes.map((lane) => (
                            <Section
                                /* Keyed by run, like the board, so one
                                   driver's second wave folds separately --
                                   and so a counter that only watches the
                                   morning run can fold the rest once and
                                   have it stay. */
                                key={lane.run.id}
                                id={`uh.portal.lane.${lane.run.id}`}
                                className="izy-lane"
                                title={lane.courier.name}
                                summary={(
                                    <>
                                        {lane.counts.done} of {lane.counts.total} done
                                        {lane.counts.overdue > 0 && <span className="izy-stat-bad"> · {lane.counts.overdue} overdue</span>}
                                    </>
                                )}
                                actions={(
                                    /* The bare pill is already the green one;
                                       `muted` is the grey. There is no `ok`
                                       modifier, and asking for one would have
                                       rendered green and looked right.

                                       No last-seen clock beside it, unlike
                                       the board's. Whether somebody is
                                       working today is operationally fair to
                                       tell a client; roughly where our staff
                                       were eleven minutes ago is not. */
                                    <span className={lane.courier.onShift ? 'izy-pill' : 'izy-pill muted'}>
                                        {lane.courier.onShift ? 'on shift' : 'off shift'}
                                    </span>
                                )}
                            >
                                <p className="izy-muted">
                                    {lane.run.label.trim() || 'Run'} {lane.run.id} · {lane.counts.done} of {lane.counts.total} done
                                    {lane.counts.overdue > 0 && <span className="izy-stat-bad"> · {lane.counts.overdue} overdue</span>}
                                </p>
                                <PortalLaneStops lane={lane} clock={clock} />
                            </Section>
                        ))}
                    </div>
                </>
            )}

            <div className="izy-card">
                {/* WHAT THIS LIST IS, SAID IN WORDS, for somebody who got
                    here by clicking a figure on the performance page. Without
                    it they are looking at a short list and a set of filter
                    boxes they did not fill in, and the most natural reading
                    of that is that deliveries are missing. */}
                {narrowedTo !== '' && (
                    <div className="izy-row-between">
                        <p className="izy-muted">Showing {narrowedTo}</p>
                        <button
                            type="button"
                            className="izy-btn secondary"
                            onClick={() => setParams(new URLSearchParams(), { replace: true })}
                        >
                            Show everything for today
                        </button>
                    </div>
                )}
                <div className="izy-row-between">
                    <h2>{list.from === list.to ? list.from : `${list.from} to ${list.to}`}</h2>
                    <span className="izy-muted">
                        {rows.length} {rows.length === 1 ? 'delivery' : 'deliveries'}
                        {/* A plain link carrying the same query the list was
                            built from, so the file is what is on screen. Not a
                            fetch and a blob: the browser knows how to save a
                            download, and a blob URL would keep a copy of a
                            spreadsheet full of patient names alive in the tab
                            until it was closed. The same reasoning as the
                            proof-of-delivery PDF below. */}
                        {rows.length > 0 && (
                            <>
                                {' · '}
                                <a href={`${base}/orders.xlsx${params.toString() ? `?${params}` : ''}`}>
                                    Export to Excel
                                </a>
                                {/* AND THE PROOF OF EVERY ONE OF THEM, from
                                    12 November 2026. Checking an invoice line
                                    against the signature behind it meant
                                    opening each delivery and downloading its
                                    document one at a time -- two hundred of
                                    those for a week of one pharmacy, which is
                                    not a thing anybody finishes. The archive
                                    carries the same spreadsheet with a column
                                    naming each row's own document.

                                    A plain link for the same reason as the
                                    one above: the browser knows how to save a
                                    download, and a few hundred megabytes of
                                    patient data held alive in a blob URL
                                    until the tab closes is the opposite of
                                    what no-store is for. */}
                                {' · '}
                                <a href={`${base}/orders-with-pod.zip${params.toString() ? `?${params}` : ''}`}>
                                    Export with proof of delivery
                                </a>
                            </>
                        )}
                    </span>
                </div>
                {/* HOW MANY THERE ARE, AND A WAY TO SEE THEM.

                    This read "Showing the first 500. Narrow the dates to see
                    the rest", which is sound for a pharmacist looking at
                    today and useless to the person who oversees nine
                    pharmacies: his question IS the month, and he was told
                    only that there was more without being told how much.
                    Reported on 12 November 2026.

                    So: the figure, and a button. Past the server's ceiling
                    the honest answer is still a narrower range, and the
                    spreadsheet -- which has no such limit -- is named rather
                    than left for somebody to remember. */}
                {list.truncated && (
                    <div className="izy-alert warn" role="status">
                        Showing the first {rows.length.toLocaleString()} of {(list.total ?? rows.length).toLocaleString()}.
                        {(list.total ?? 0) <= (list.maxRows ?? ALL_ROWS) ? (
                            <>
                                {' '}
                                <button
                                    type="button"
                                    className="izy-btn secondary"
                                    onClick={() => {
                                        setShowAll(true);
                                        /* A list of several thousand rows
                                           must not reload itself every
                                           twenty seconds under somebody
                                           reading it. */
                                        live.setPaused(true);
                                    }}
                                >
                                    Show all {(list.total ?? rows.length).toLocaleString()}
                                </button>
                            </>
                        ) : (
                            <>
                                {' '}Narrow the dates to see the rest on screen, or export to Excel,
                                which has no such limit.
                            </>
                        )}
                    </div>
                )}
                {showAll && !list.truncated && (
                    <div className="izy-alert" role="status">
                        Showing all {rows.length.toLocaleString()}. Live updating is paused while
                        this many are on screen.
                        {' '}
                        <button
                            type="button"
                            className="izy-btn secondary"
                            onClick={() => { setShowAll(false); live.setPaused(false); }}
                        >
                            Back to the first page
                        </button>
                    </div>
                )}
                {rows.length === 0 ? (
                    <p className="izy-muted">Nothing for this day.</p>
                ) : groups.length > 1 ? (
                    /* THE SHARED FOLDING PANEL, not a toggle invented here.
                       It remembers what a pharmacist folded away, it says
                       what is inside while folded, and it is a real heading
                       with a real button. My first version of this did none
                       of those: it was a bare button, forgot every reload,
                       and was invisible to anything navigating by heading. */
                    <>
                    {pagedGroups.rows.map(([pharmacy, list]) => {
                        const bad = list.filter(needsAttention).length;
                        return (
                            <Section
                                key={pharmacy}
                                id={`portal-pharmacy-${pharmacy.toLowerCase().replace(/\W+/g, '-')}`}
                                title={pharmacy}
                                summary={`${list.length} ${list.length === 1 ? 'delivery' : 'deliveries'}${bad > 0 ? `, ${bad} need attention` : ''}`}
                            >
                                <DeliveryTable rows={list} clock={clock} open={open} setOpen={setOpen} />
                            </Section>
                        );
                    })}
                    <Pager of={pagedGroups} noun="pharmacies" />
                    </>
                ) : (
                    <>
                        {/* Only for an account that HAS more than one counter.
                            It was passed unconditionally, so Robert B. Green
                            got a column repeating "University Health Robert
                            B. Green Pharmacy" on every row -- the widest
                            column on the page, carrying the same words as the
                            heading above it, on the screen they came to read.
                            The prop's own comment always said this; the call
                            site did not honour it. */}
                        <DeliveryTable
                            rows={rows} clock={clock} open={open} setOpen={setOpen}
                            showPharmacy={summary.pharmacies.length > 1}
                        />
                    </>
                )}
            </div>

            {/* ───────────────────── SENDING TOMORROW'S LIST ACROSS
            
                The portal shows a pharmacy what happened to today's
                deliveries, and until this the next day's list still went by
                email -- so the one screen they open every morning could not
                do the one thing they do every morning.
            
                NOT the "Send a list" link above, and not gated like it. That
                one imports: it reads the sheet, maps the columns and creates
                deliveries, which is a contract decision and is off. This
                hands a file over and creates nothing, which is exactly what
                the email attachment did, so there is nothing for the setting
                to protect. */}
            {/* Nor to somebody without a counter, for the same reason as
                "Send a list" above: this is a pharmacy's receipt for the
                paperwork IT handed us, and on the contract manager's screen
                it is nine pharmacies' paperwork in one pile answering a
                question he did not ask. */}
            {summary.overseesContract !== true && (
                <ListDrops
                    projectCode={code}
                    timezone={summary.timezone}
                    canUpload
                    canHandle={false}
                />
            )}

            {detail && <ProofOfDelivery code={code} order={detail} onClose={() => setOpen(null)} />}
        </>
    );
}

interface DetailResponse extends ClientOrder {
    packages: Array<{ description: string; quantity: number; signatureRequired: boolean; outcome: string; failureReason: string; failureNote: string }>;
    timeline: Array<{ type: string; at: string; by: string; signedName: string; reason: string }>;
    proofOfDelivery: { available: boolean; reason: string };
    /* The document cannot carry the photograph: the PDF writer draws vectors
       and embeds no images. So it is shown here instead, beside the link.
       Optional, because a browser holding a cached bundle can outlive the
       server that grew this field, and a proof of delivery panel that throws
       is worse than one with no photograph in it. */
    photo?: { available: boolean; reason: string };
    /* The signed part 3, proving undelivered medication reached a counter.
       Absent on a delivery that never came back, and absent entirely from a
       server older than this field -- hence optional, for the same reason
       `photo` is. */
    returnForm?: { available: boolean; reason: string };
    /** The signed sheet for the attempt. Optional on the stop, so an empty
     *  reason with `available: false` means only that nobody took one. */
    attemptPhoto?: { available: boolean; reason: string };
}

const EVENT_LABEL: Record<string, string> = {
    picked_up: 'Collected from the pharmacy', arrived: 'Courier arrived',
    delivered: 'Handed over', attempted: 'Could not deliver', returned: 'Returned to the pharmacy',
};

/** The proof of delivery, on screen. The printable document is ticket 3.2. */
/** One table of deliveries. Extracted so a grouped view and a flat one draw
 *  exactly the same rows rather than two renderings that drift. */
function DeliveryTable({ rows, clock, open, setOpen, showPharmacy = false }: {
    rows: ClientOrder[];
    clock: (iso: string | null) => string;
    open: number | null;
    setOpen: (id: number | null) => void;
    /** Only when the rows are not already under a pharmacy heading. A column
     *  repeating the heading above it is noise; a table with no pharmacy
     *  anywhere, which is what a single-pharmacy day used to render, leaves a
     *  contract manager guessing which counter they filtered to. */
    showPharmacy?: boolean;
}) {
    /* Paged here rather than at the two call sites, because there are two.
       Grouped by pharmacy, each counter's table was rendered whole: a
       contract manager opening Robert B. Green got 241 rows in one panel
       while the single-pharmacy view beside it paged at eight. One pager
       inside the table is also one page number per table, which is what
       grouped mode needs -- nine pharmacies sharing one would all turn to
       page 2 together. */
    const paged = usePaged(rows);
    return (
        <>
        <table className="izy-table">
            <thead>
                <tr>
                    {showPharmacy && <th>Pharmacy</th>}
                    <th>Patient</th><th>Address</th>
                    {/* Where it is going, in the terms the contract uses. Out
                        of area is the one worth noticing: nobody has agreed a
                        price for it. */}
                    <th>Zone</th>
                    <th>Status</th><th>Times</th><th>Courier</th><th />
                </tr>
            </thead>
            <tbody>
                {paged.rows.map((o) => (
                    <tr key={o.id} className={needsAttention(o) ? 'izy-row-bad' : undefined}>
                        {showPharmacy && <td>{o.pharmacy}</td>}
                        <td>
                            {o.recipientName}
                            {o.reference && <><br /><code>{o.reference}</code></>}
                            {/* HOW THEY SENT IT, against the patient it was
                                sent for. A pharmacy checking a delivery is
                                checking their own instruction was followed,
                                and the instruction belongs beside the name
                                rather than in a column of its own: most rows
                                have none of these, and an empty column on
                                every ordinary delivery is worse than a chip
                                on the few that matter. */}
                            {(o.handlingFlags ?? []).length > 0 && (
                                <><br />{(o.handlingFlags ?? []).map((f) => (
                                    <span key={f} className={`izy-pill ${f === 'Fridge' ? 'warn' : ''}`}>{f}</span>
                                ))}</>
                            )}
                        </td>
                        <td>{o.address}<br /><span className="izy-muted">{o.city} {o.zip}</span></td>
                        <td>
                            {o.zone === null
                                ? <span className="izy-pill warn">out of area</span>
                                : o.zone}
                        </td>
                        <td>
                            {/* A state, shaped like one. As a bare word it
                                carried the same weight as the address beside
                                it, so "not delivered" did not stand out from
                                a street name. The tone is the meaning: a
                                pharmacist scanning forty rows is looking for
                                the red ones. */}
                            <span className={`izy-pill ${statusTone(o)}`}>
                                {STATUS_LABEL[o.status] ?? o.status}
                            </span>
                            {o.status === 'failed' && o.failureReason && (
                                <><br /><span className="izy-muted">{o.failureReason.replace(/_/g, ' ')}</span></>
                            )}
                            {o.status !== 'delivered' && o.status !== 'failed' && (
                                <><br /><span className="izy-muted">{slaLabel(o.sla).text}</span></>
                            )}
                            {/* HOW FAR AWAY IT IS, which is the question this
                                page exists to answer and the one thing a
                                pharmacist previously had to open each row in
                                turn to find out.

                                Only when there is a figure. The server's
                                refusals are honest and necessary -- not yet
                                collected, not enough history -- but printed
                                against forty rows they are forty lines of
                                why-not, and the reason belongs on the
                                delivery somebody actually asked about. The
                                stops are shown beside the minutes so this
                                reads as a queue position rather than a
                                routed promise; it is not one. */}
                            {o.eta?.basis === 'estimated' && o.eta.minutes !== null && (
                                <><br /><strong>{awayLabel(o.eta.minutes)} away</strong>
                                    {o.eta.stopsAhead !== null && o.eta.stopsAhead > 0 && (
                                        <span className="izy-muted"> · {o.eta.stopsAhead} {o.eta.stopsAhead === 1 ? 'stop' : 'stops'} ahead</span>
                                    )}
                                </>
                            )}
                        </td>
                        <td className="izy-muted">
                            {o.pickedUpAt && <>collected {clock(o.pickedUpAt)}<br /></>}
                            {o.arrivedAt && <>arrived {clock(o.arrivedAt)}<br /></>}
                            {o.deliveredAt && <>delivered {clock(o.deliveredAt)}</>}
                            {!o.pickedUpAt && <>due {clock(o.dueAt)}</>}
                        </td>
                        {/* A first name and a number. The pharmacy ringing the
                            person holding their medication used to ring us, and
                            we looked it up and read it back -- a telephone game
                            with a prescription in the middle of it. Couriers
                            only: everybody else here is "Dispatch" rather than a
                            person, and the server sends no number for them. */}
                        <td>{o.courier
                            ? <>{o.courier}<CourierPhone phone={o.courierPhone} /></>
                            : <span className="izy-muted">not yet</span>}</td>
                        <td>
                            <button className="izy-btn secondary small" type="button" onClick={() => setOpen(o.id === open ? null : o.id)}>
                                {o.id === open ? 'Hide' : 'Proof'}
                            </button>
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
        <Pager of={paged} noun="deliveries" />
        </>
    );
}

function ProofOfDelivery({ code, order, onClose }: { code: string; order: ClientOrder; onClose: () => void }) {
    /* Same zone as the PDF this panel offers a link to. They used to
       disagree by the reader's offset from Central. */
    const clock = clockFor(useProjectTimezone(code));
    const [detail, setDetail] = useState<DetailResponse | null>(null);
    const [msg, setMsg] = useState<string | null>(null);
    /* The same two lists the dispatcher's order page pages, paged the same
       way. A pharmacist comparing this panel with what we see should not
       find one of them showing more than the other. */
    const pagedPackages = usePaged(detail?.packages ?? []);
    const pagedTimeline = usePaged(detail?.timeline ?? []);

    useEffect(() => {
        setDetail(null);
        api<DetailResponse>(`/api/projects/${code}/uh/client/orders/${order.id}`)
            .then(setDetail)
            .catch((err: unknown) => setMsg(err instanceof ApiError ? err.message : 'Could not load that delivery.'));
    }, [code, order.id]);

    return (
        /* A section, not a div: a div with an aria-label has no role, so the
           label names nothing and a screen reader user cannot jump to it. */
        <section className="izy-card izy-next" aria-label={`Proof of delivery for ${order.recipientName}`}>
            <div className="izy-row-between">
                <h2>{order.recipientName}</h2>
                <button className="izy-btn secondary small" type="button" onClick={onClose}>Close</button>
            </div>
            {msg && <div className="izy-alert error" role="alert">{msg}</div>}
            {!detail ? <Loading label="Loading the proof of delivery" /> : (
                <>
                    <table className="izy-table">
                        <tbody>
                            <tr><th>Your reference</th><td>{detail.reference || 'none'}</td></tr>
                            <tr><th>From</th><td>{detail.pharmacy}</td></tr>
                            <tr><th>To</th><td>{detail.address}, {detail.city} {detail.zip}</td></tr>
                            <tr><th>Service</th><td>{detail.serviceType}</td></tr>
                            <tr><th>Status</th><td>{STATUS_LABEL[detail.status] ?? detail.status}</td></tr>
                            {detail.receivedBy && <tr><th>Signed for by</th><td>{detail.receivedBy}</td></tr>}
                            {detail.noSignatureReason && <tr><th>Left without a signature</th><td>{detail.noSignatureReason}</td></tr>}
                            <tr><th>Courier</th><td>{detail.courier
                                ? <>{detail.courier}<CourierPhone phone={detail.courierPhone} /></>
                                : 'not yet assigned'}</td></tr>
                            {/* ON THE SCREEN AT LAST. The server has computed
                                this for a single delivery since it was built
                                and no page ever read it, so "estimated
                                delivery time", which University Health asked
                                for by name, existed only in the JSON.

                                The note is shown whether or not there is a
                                figure, because here it is the answer: a
                                pharmacist who opened one delivery to ask when
                                it will arrive is better served by "not yet
                                collected from the pharmacy" than by a blank
                                row. */}
                            {detail.eta && (
                                <tr>
                                    <th>How far away</th>
                                    <td>
                                        {detail.eta.basis === 'estimated' && detail.eta.minutes !== null
                                            ? <strong>{awayLabel(detail.eta.minutes)}</strong>
                                            : <span className="izy-muted">no estimate</span>}
                                        {detail.eta.note && (
                                            <><br /><span className="izy-muted">{detail.eta.note}</span></>
                                        )}
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>

                    <h3>What was sent</h3>
                    <ul className="izy-plain-list">
                        {pagedPackages.rows.map((p, i) => (
                            <li key={pagedPackages.from + i}>
                                {p.quantity} × {p.description}
                                {p.signatureRequired && <> · signature required</>}
                                {p.outcome === 'failed' && p.failureReason && (
                                    <> · <span className="izy-stat-bad">{p.failureReason.replace(/_/g, ' ')}</span>
                                        {p.failureNote && <> ({p.failureNote})</>}
                                    </>
                                )}
                            </li>
                        ))}
                    </ul>
                    <Pager of={pagedPackages} noun="items" />

                    <h3>What happened</h3>
                    <ol className="izy-feed">
                        {pagedTimeline.rows.map((e, i) => (
                            <li key={pagedTimeline.from + i}>
                                <span className="izy-feed-when">{clock(e.at)}</span>
                                <span>
                                    {EVENT_LABEL[e.type] ?? e.type}
                                    {e.by && <> · {e.by}</>}
                                    {e.signedName && <> · signed {e.signedName}</>}
                                    {e.reason && <div className="izy-muted">{e.reason.replace(/_/g, ' ')}</div>}
                                </span>
                            </li>
                        ))}
                    </ol>
                    <Pager of={pagedTimeline} noun="events" />

                    <div className="izy-row">
                        {/* A plain link, not a fetch and a blob: the browser
                            knows how to open a PDF, and a blob URL would keep
                            a copy of a patient's proof of delivery alive in
                            the tab until it is closed. */}
                        <a
                            className="izy-btn"
                            href={`/api/projects/${code}/uh/client/orders/${order.id}/pod.pdf`}
                            target="_blank"
                            rel="noreferrer"
                        >
                            Open the proof of delivery
                        </a>
                    </div>
                    {detail.proofOfDelivery.reason && (
                        <p className="izy-muted">{detail.proofOfDelivery.reason}</p>
                    )}
                    {/* The doorstep photograph.
                     *
                     * The src is our own endpoint, which checks this viewer
                     * may see this delivery and then redirects to a URL that
                     * expires in five minutes. The bytes come from storage to
                     * the browser and never through our server.
                     *
                     * No download button on purpose: this is a photograph of
                     * a patient's home, and the proof of delivery document is
                     * the thing meant to be kept. Anybody who needs the image
                     * itself can still save it, and will have thought about
                     * it first. */}
                    {detail.photo?.available && (
                        <figure className="izy-pod-photo">
                            <img
                                src={`/api/projects/${code}/uh/client/orders/${order.id}/photo`}
                                alt={`The delivery location for ${order.recipientName}`}
                                loading="lazy"
                            />
                            <figcaption className="izy-muted">
                                Photographed at the door by the courier.
                            </figcaption>
                        </figure>
                    )}
                    {!detail.photo?.available && detail.photo?.reason && (
                        <p className="izy-muted">{detail.photo.reason}</p>
                    )}
                </>
            )}

            {/* OUTSIDE the proof-of-delivery block, because a return is the
                opposite of one: these are the deliveries that did NOT
                happen, and the proof block is gated on the handover.

                A pharmacy's question about a failed delivery is not "show
                me the door", it is "where is my medication". The courier
                has photographed the signed part 3 at the counter on every
                return since the signature came off glass, and until now no
                screen showed it to the people whose medication it was. */}
            {/* ───────── WHY IT COULD NOT BE DELIVERED
                Before the return form, in the order the two things happened:
                the stop failed at the door, and the medication came back to
                a counter afterwards.

                "Where is my medication" is the first question a pharmacy
                asks about a failed delivery and the return form answers it.
                "What actually happened" is the second, and the only answer
                on this screen was a reason code chosen from a list of six.
                Addendum 1 bills every item on an attempted delivery, so the
                client paying for it may see what it rests on.

                SILENT WHEN THERE IS NOTHING. The slot is optional on the
                driver's screen -- there is nothing to photograph at an
                address that does not exist -- so a heading announcing an
                absence on every dry run would be a heading people learn to
                skip. See attemptPhotoStatus. */}
            {detail?.attemptPhoto?.available && (
                <>
                    <h3>The signed sheet for the attempt</h3>
                    <figure className="izy-pod-photo">
                        <img
                            src={`/api/projects/${code}/uh/client/orders/${order.id}/attempt-photo`}
                            alt={`The signed sheet the courier uploaded for ${order.recipientName}`}
                            loading="lazy"
                        />
                        <figcaption className="izy-muted">
                            Uploaded by the courier when the delivery was recorded as attempted. It
                            belongs to this delivery alone.
                        </figcaption>
                    </figure>
                </>
            )}
            {detail?.attemptPhoto && !detail.attemptPhoto.available && detail.attemptPhoto.reason && (
                <>
                    <h3>The signed sheet for the attempt</h3>
                    <p className="izy-muted">{detail.attemptPhoto.reason}</p>
                </>
            )}

            {detail?.returnForm?.available && (
                <>
                    <h3>The signed sheet for the return attempt</h3>
                    <figure className="izy-pod-photo">
                        <img
                            src={`/api/projects/${code}/uh/client/orders/${order.id}/return-form`}
                            alt={`The signed return form for ${order.recipientName}`}
                            loading="lazy"
                        />
                        <figcaption className="izy-muted">
                            Part 3 of the docket, signed at the counter when the packages were handed back
                            and photographed by the courier. One form covers everything returned together,
                            so it may list other deliveries brought back at the same time.
                        </figcaption>
                    </figure>
                </>
            )}
            {detail?.returnForm && !detail.returnForm.available && detail.returnForm.reason && (
                <>
                    <h3>The signed sheet for the return attempt</h3>
                    <p className="izy-muted">{detail.returnForm.reason}</p>
                </>
            )}

            {/* OUTSIDE the proof block, so it is there before a delivery has
                been made as well as after.
                
                The point of this panel is the delivery that went wrong, and
                those are the ones with no proof to show: a counter whose
                package never arrived needs somewhere to say so more than one
                whose package did. */}
            <Thread base={`/api/projects/${code}/uh`} orderId={order.id} label="Messages about this delivery" />
        </section>
    );
}
