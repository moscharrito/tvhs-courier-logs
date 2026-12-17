/* "Email PODs to UH" -- a pharmacy's signed sheets for the day, as one PDF.
 *
 * One button for one pharmacy on one date, and a second for every pharmacy
 * that worked that date. Both post to the same endpoint; `allSites` is the
 * only difference, and the modal reads the per-site results back.
 *
 * NO UI LIBRARY. izy-modal, izy-modal-back and izy-btn are the application's
 * own, the same ones ClusterDialog uses, so this inherits the responsive
 * behaviour the board already has rather than bringing its own.
 */

import { useEffect, useState } from 'react';
import { api } from '../lib/api';

interface Props {
    code: string;
    serviceDate: string;
    /** Absent means every pharmacy that has a finished delivery that day. */
    siteId?: number | undefined;
    pharmacy?: string | undefined;
    /** Delivered plus failed. Zero disables the button: there is nothing
     *  to send, and finding that out from a 404 is worse than being told. */
    orderCount: number;
}

interface Send { sent_at: string; sent_by: string; part: number; parts: number; message_id: string | null; error: string | null }
interface PartResult { part: number; parts: number; messageId: string | null; bytes: number; orders: number; files: number; pages: number; oversize: boolean; error: string | null }
interface SkippedSheet { orderId: number; kind: string; contentType: string }
interface SiteResult { siteId: number; pharmacy: string; recipients: string[]; orders: number; missingSheet: number[]; skipped: SkippedSheet[]; oversizeOrders: number[]; results: PartResult[] }
interface SiteFailure { siteId: number; error: string; status: number }
type Outcome = SiteResult | SiteFailure;

const failed = (o: Outcome): o is SiteFailure => 'error' in o && !('results' in o);
const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

export function EmailPodsButton({ code, serviceDate, siteId, pharmacy, orderCount }: Props) {
    const allSites = siteId === undefined;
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
    const [done, setDone] = useState<Outcome[] | null>(null);

    useEffect(() => {
        if (allSites || serviceDate === '') { setLast(null); return; }
        let live = true;
        api<{ sends: Send[] }>(`${base}/status?siteId=${siteId}&serviceDate=${serviceDate}`)
            .then((j) => { if (live) setLast(j.sends[0] ?? null); })
            .catch(() => { if (live) setLast(null); });
        return () => { live = false; };
    }, [base, siteId, serviceDate, allSites]);

    const send = async (force: boolean) => {
        setBusy(true); setErr(''); setConfirm('');
        try {
            const body = allSites ? { serviceDate, allSites: true, force } : { siteId, serviceDate, force };
            const out = await api<SiteResult | { serviceDate: string; sites: Outcome[] }>(base, { method: 'POST', json: body });
            setDone('sites' in out ? out.sites : [out]);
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

    const close = () => { setOpen(false); setErr(''); setConfirm(''); setDone(null); };
    const sentLine = last && last.error === null
        ? `Last sent ${new Date(last.sent_at).toLocaleString('en-US', { timeZone: 'America/Chicago' })} by ${last.sent_by}`
        : null;

    return (
        <>
            <button
                type="button"
                className="izy-btn secondary"
                disabled={busy || orderCount === 0 || serviceDate === ''}
                title={orderCount === 0 ? 'Nothing delivered or returned on this date' : undefined}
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
                            {allSites ? `Every pharmacy with a finished delivery on ${serviceDate}` : `${pharmacy ?? 'This pharmacy'} · ${serviceDate}`}
                        </p>

                        {done === null && (
                            <>
                                <p>
                                    The signed sheets for {orderCount} delivered or undelivered{' '}
                                    {orderCount === 1 ? 'delivery' : 'deliveries'} will be bound into one PDF, one sheet to
                                    a page with an index at the front, and sent with a manifest from
                                    contracts@izyglobalservices.com to the configured University Health recipients.
                                    Identification photographs are not included. A day too large for one email goes as
                                    several.
                                </p>
                                {sentLine !== null && <p className="izy-alert" role="status">{sentLine}. Sending again delivers a duplicate.</p>}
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
                                    {done.map((o) => (
                                        <li key={o.siteId}>
                                            {failed(o) ? (
                                                <>Site {o.siteId}: <b>not sent</b> — {o.error}</>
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
