/* "Email PODs to UH" -- a pharmacy's signed sheets for the day, as one PDF.
 *
 * One button for one pharmacy on one date, and a second for every pharmacy
 * that worked that date. Both post to the same endpoint; `allSites` is the
 * only difference, and the modal reads the per-site results back.
 *
 * ── A RANGE, FROM 19 DECEMBER 2026, AS ONE EMAIL A DAY.
 *
 * The button used to vanish the moment the two date boxes differed, because
 * the endpoint is one pharmacy on one date and an attachment covering a
 * range would be a file whose name is a lie. That is still true of the
 * endpoint and the attachment, and the answer asked for is the other one:
 * the range goes as a sequence of single days, each its own email with its
 * own PDF, so the mail accommodates it however long the range is. The loop
 * is here rather than on the server because each day is then a request of
 * ordinary length, and a month is thirty of them with the screen reporting
 * each -- not one request that a proxy gives up on at the twentieth day.
 *
 * NO UI LIBRARY. izy-modal, izy-modal-back and izy-btn are the application's
 * own, the same ones ClusterDialog uses, so this inherits the responsive
 * behaviour the board already has rather than bringing its own.
 */

import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';

interface Props {
    code: string;
    /** The day, or the first day of a range. */
    serviceDate: string;
    /** The last day of a range. Absent, or equal to serviceDate, is one day. */
    to?: string | undefined;
    /** Absent means every pharmacy that has a finished delivery that day. */
    siteId?: number | undefined;
    pharmacy?: string | undefined;
    /** Delivered plus failed, over the whole range. Zero disables the
     *  button: there is nothing to send, and finding that out from a 404 is
     *  worse than being told. */
    orderCount: number;
    /** How long to wait before each retry of a day the server did not
     *  answer. Tests pass zeros; nothing else should set it. */
    retryDelaysMs?: number[] | undefined;
}

/* ── A DAY THE SERVER DID NOT ANSWER IS TRIED AGAIN, FROM 19 DECEMBER 2026.
 *
 * The first month sent through the range: day one went, and every day
 * after it came back "Request failed (502)" -- a bare proxy answer with no
 * JSON, which is what Render returns while the process is down. /health
 * showed the process had restarted in the middle of the loop. Whatever
 * restarted it, twenty days should not have been lost to a restart that
 * takes under a minute, so a 502, 503, 504 or a dropped connection waits
 * and tries the same day again, four attempts across a minute, before it
 * is written down as not sent. A JSON refusal is an answer and is not
 * retried. */
const RETRY_DELAYS_MS = [10_000, 20_000, 30_000];
const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
/* "Did not answer" is a dropped connection, or a gateway status with NO
   message behind it -- the proxy's page, which api() reports as "Request
   failed (N)". The application's own 503 ("not configured") carries a
   sentence and is an answer: trying it again would only repeat it. */
const didNotAnswer = (e: unknown): boolean => !(e instanceof ApiError)
    || ((e.status === 502 || e.status === 503 || e.status === 504) && /^Request failed \(\d+\)$/.test(e.message));

interface Send { sent_at: string; sent_by: string; part: number; parts: number; message_id: string | null; error: string | null }
interface PartResult { part: number; parts: number; messageId: string | null; bytes: number; orders: number; files: number; pages: number; oversize: boolean; error: string | null }
interface SkippedSheet { orderId: number; kind: string; contentType: string }
interface SiteResult { siteId: number; pharmacy: string; recipients: string[]; orders: number; missingSheet: number[]; skipped: SkippedSheet[]; oversizeOrders: number[]; results: PartResult[] }
interface SiteFailure { siteId: number; error: string; status: number }
type Outcome = SiteResult | SiteFailure;

/** What one day of the range came to. `note` is a day that sent nothing
 *  and was not a failure: nothing finished on it, or it had already gone. */
interface DayResult { day: string; outcomes: Outcome[]; note?: string }

const failed = (o: Outcome): o is SiteFailure => 'error' in o && !('results' in o);
const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/** Every calendar day from `from` to `to` inclusive, as YYYY-MM-DD. Done in
 *  UTC on purpose: the strings are dates, not instants, and local midnight
 *  arithmetic skips or doubles a day across a clock change. */
export function daysBetween(from: string, to: string): string[] {
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) return from === '' ? [] : [from];
    const out: string[] = [];
    for (let t = start; t <= end; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
    return out;
}

export function EmailPodsButton({ code, serviceDate, to, siteId, pharmacy, orderCount, retryDelaysMs = RETRY_DELAYS_MS }: Props) {
    const allSites = siteId === undefined;
    const days = daysBetween(serviceDate, to ?? serviceDate);
    const range = days.length > 1;
    const base = `/api/projects/${code}/uh/pod-email`;
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [last, setLast] = useState<Send | null>(null);
    const [err, setErr] = useState('');
    /* The 422 is not an error, it is a question: a fifth of the day has no
       proof on file. Holding it separately is what lets the modal offer to
       send anyway instead of making somebody press the same button twice
       and hope. */
    const [confirm, setConfirm] = useState('');
    /* On a range, the days that asked the question. "Send anyway" sends
       those and only those; the days that went are kept in `partial`. */
    const [pending, setPending] = useState<string[]>([]);
    const [partial, setPartial] = useState<DayResult[]>([]);
    const [progress, setProgress] = useState('');
    const [done, setDone] = useState<DayResult[] | null>(null);

    useEffect(() => {
        if (allSites || range || serviceDate === '') { setLast(null); return; }
        let live = true;
        api<{ sends: Send[] }>(`${base}/status?siteId=${siteId}&serviceDate=${serviceDate}`)
            .then((j) => { if (live) setLast(j.sends[0] ?? null); })
            .catch(() => { if (live) setLast(null); });
        return () => { live = false; };
    }, [base, siteId, serviceDate, allSites, range]);

    const post = async (day: string, force: boolean): Promise<Outcome[]> => {
        const body = allSites ? { serviceDate: day, allSites: true, force } : { siteId, serviceDate: day, force };
        for (let attempt = 0; ; attempt += 1) {
            try {
                const out = await api<SiteResult | { serviceDate: string; sites: Outcome[] }>(base, { method: 'POST', json: body });
                return 'sites' in out ? out.sites : [out];
            } catch (e) {
                const wait = retryDelaysMs[attempt];
                if (wait === undefined || !didNotAnswer(e)) throw e;
                setProgress(`The server did not answer for ${day}; trying again in ${Math.round(wait / 1000)} s (attempt ${attempt + 2} of ${retryDelaysMs.length + 1})`);
                await sleep(wait);
            }
        }
    };

    const sendOne = async (force: boolean) => {
        setBusy(true); setErr(''); setConfirm('');
        try {
            setDone([{ day: serviceDate, outcomes: await post(serviceDate, force) }]);
            if (!allSites && siteId !== undefined) {
                api<{ sends: Send[] }>(`${base}/status?siteId=${siteId}&serviceDate=${serviceDate}`)
                    .then((j) => setLast(j.sends[0] ?? null)).catch(() => {});
            }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            /* Both refusals are recoverable and both say so in words. The
               409 is almost always a double tap; the 422 is a judgement
               somebody has to make having seen the number. */
            if (/last 10 minutes|no signed sheet/.test(msg)) setConfirm(msg);
            else setErr(msg);
        } finally { setBusy(false); }
    };

    /** The range: one request a day, in order, nothing stopping the rest.
     *  A day with nothing finished is a line, not a failure; a day sent in
     *  the last ten minutes is skipped, because on a range that is the
     *  previous run of this same loop and not a second tap; a day short of
     *  proofs is held back and asked about once, for all such days. */
    const sendRange = async (force: boolean) => {
        setBusy(true); setErr(''); setConfirm('');
        const targets = force ? pending : days;
        const results: DayResult[] = force ? [...partial] : [];
        const asked: string[] = [];
        let question = '';
        try {
            for (const [i, day] of targets.entries()) {
                setProgress(`Sending ${day} (${i + 1} of ${targets.length})`);
                try {
                    results.push({ day, outcomes: await post(day, force) });
                } catch (e) {
                    const status = e instanceof ApiError ? e.status : 0;
                    const msg = e instanceof Error ? e.message : String(e);
                    if (status === 404) results.push({ day, outcomes: [], note: 'nothing delivered or returned that day' });
                    else if (status === 409) results.push({ day, outcomes: [], note: 'sent in the last 10 minutes, skipped' });
                    else if (status === 422 && !force) { asked.push(day); question = question || msg; }
                    else if (status === 503) { setErr(msg); setPartial(results); return; }
                    else results.push({ day, outcomes: [{ siteId: 0, error: msg, status }] });
                }
            }
            if (asked.length > 0) {
                setPending(asked);
                setPartial(results);
                setConfirm(
                    `${asked.length === 1 ? `${asked[0]} is` : `${asked.length} days are`} short of proofs `
                    + `(${question}) Send anyway sends ${asked.length === 1 ? 'that day' : 'those days'}; `
                    + `${results.length} ${results.length === 1 ? 'day has' : 'days have'} already gone.`,
                );
                return;
            }
            results.sort((a, b) => a.day.localeCompare(b.day));
            setDone(results);
        } finally { setBusy(false); setProgress(''); }
    };

    const send = (force: boolean) => (range ? sendRange(force) : sendOne(force));

    const close = () => {
        setOpen(false); setErr(''); setConfirm(''); setDone(null); setPending([]); setPartial([]); setProgress('');
    };
    const sentLine = last && last.error === null
        ? `Last sent ${new Date(last.sent_at).toLocaleString('en-US', { timeZone: 'America/Chicago' })} by ${last.sent_by}`
        : null;
    const span = range ? `${serviceDate} to ${to}` : serviceDate;

    return (
        <>
            <button
                type="button"
                className="izy-btn secondary"
                disabled={busy || orderCount === 0 || serviceDate === ''}
                title={orderCount === 0 ? `Nothing delivered or returned ${range ? 'in this range' : 'on this date'}` : undefined}
                onClick={() => setOpen(true)}
            >
                {allSites ? 'Email every pharmacy to UH' : sentLine ? 'Resend PODs to UH' : 'Email PODs to UH'}
            </button>
            {sentLine !== null && !allSites && <span className="izy-muted izy-nowrap">{sentLine}</span>}

            {open && (
                <div className="izy-modal-back" role="presentation" onMouseDown={close}>
                    <div
                        className="izy-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-label="Email proofs of delivery to University Health"
                        onMouseDown={(e) => e.stopPropagation()}
                    >
                        <h2>Email PODs to UH</h2>
                        <p className="izy-muted">
                            {allSites ? `Every pharmacy with a finished delivery on ${span}` : `${pharmacy ?? 'This pharmacy'} · ${span}`}
                        </p>

                        {done === null && (
                            <>
                                <p>
                                    {range && <>One email per {allSites ? 'pharmacy per ' : ''}day, {days.length} days. </>}
                                    The signed sheets for {orderCount} delivered or undelivered{' '}
                                    {orderCount === 1 ? 'delivery' : 'deliveries'} will be bound into one PDF{range ? ' per day' : ''}, one sheet to
                                    a page with an index at the front, and sent from
                                    contracts@izyglobalservices.com to the configured University Health recipients.
                                    Identification photographs are not included. A day too large for one email goes as
                                    several.
                                </p>
                                {sentLine !== null && <p className="izy-alert" role="status">{sentLine}. Sending again delivers a duplicate.</p>}
                                {progress !== '' && <p className="izy-muted" role="status">{progress}</p>}
                                {err !== '' && <div className="izy-alert error" role="alert">{err}</div>}
                                {confirm !== '' && <div className="izy-alert error" role="alert">{confirm}</div>}
                                <div className="izy-row-actions izy-pod-email-actions">
                                    <button type="button" className="izy-btn secondary" disabled={busy} onClick={close}>Cancel</button>
                                    <button type="button" className="izy-btn" disabled={busy} onClick={() => void send(confirm !== '')}>
                                        {busy ? 'Sending...' : confirm !== '' ? 'Send anyway' : 'Send'}
                                    </button>
                                </div>
                            </>
                        )}

                        {done !== null && (
                            <>
                                <ul className="izy-plain-list">
                                    {done.map((d) => (
                                        <li key={d.day}>
                                            {range && <b>{d.day}</b>}
                                            {d.note !== undefined && <>{range ? ': ' : ''}<span className="izy-muted">{d.note}</span></>}
                                            {d.outcomes.length > 0 && (
                                                <ul className="izy-plain-list">
                                                    {d.outcomes.map((o) => (
                                                        <li key={`${d.day}-${o.siteId}`}>
                                                            {failed(o) ? (
                                                                <>{o.siteId === 0 ? 'Not sent' : <>Site {o.siteId}: <b>not sent</b></>} — {o.error}</>
                                                            ) : (
                                                                <>
                                                                    <b>{o.pharmacy}</b>: {o.results.filter((r) => r.error === null).length} of {o.results.length}
                                                                    {o.results.length === 1 ? ' email' : ' emails'} sent to {o.recipients.length} recipients
                                                                    {' '}({o.orders} orders, {mb(o.results.reduce((n, r) => n + r.bytes, 0))})
                                                                    {o.missingSheet.length > 0 && <> · {o.missingSheet.length} with no sheet on file</>}
                                                                    {o.skipped.length > 0 && <> · {o.skipped.length} sheet(s) in a format the PDF cannot carry</>}
                                                                    {o.oversizeOrders.length > 0 && <> · {o.oversizeOrders.length} too large for one email</>}
                                                                    {o.results.some((r) => r.error !== null) && (
                                                                        <div className="izy-alert error" role="alert">
                                                                            {o.results.find((r) => r.error !== null)?.error}
                                                                        </div>
                                                                    )}
                                                                </>
                                                            )}
                                                        </li>
                                                    ))}
                                                </ul>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                                <div className="izy-row-actions izy-pod-email-actions">
                                    <button type="button" className="izy-btn" onClick={close}>Close</button>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            )}
        </>
    );
}
