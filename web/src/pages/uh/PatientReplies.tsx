/* What patients have texted back.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS SCREEN IS THE REASON THE REPLIES ARE WORTH KEEPING.
 *
 * Until 27 November 2026 a patient's reply was answered by Twilio's default
 * empty response and discarded. Storing them instead is only an improvement
 * if somebody reads them: a reply nobody sees is an instruction from a
 * patient that we accepted and ignored, which is worse than never having
 * had it, because now we hold it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * OUTSTANDING ONLY, BY DEFAULT.
 *
 * The question this page answers is "is there anything I have not dealt
 * with", not "what have patients ever said". Handled ones are one click
 * away and not on the screen, the same bargain the list-drops page strikes.
 *
 * THE BODY IS THE BIGGEST THING ON EACH ROW, because it is the only part a
 * dispatcher cannot guess. Everything else -- which delivery, which
 * patient, when -- is context for deciding whether to act on it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DISPATCH ONLY. The server refuses a pharmacy outright (see the header of
 * modules/uh/patient-replies.ts) and this page is behind the same roles, so
 * a counter never reaches it. That is the one thing in this module a
 * pharmacy is refused about its own deliveries, and it is deliberate: these
 * are a patient's unprompted words, addressed to the courier who texted
 * them rather than to the counter.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { Loading } from '../../app/Loading';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { clockFor } from '../../lib/when';

interface ReplyOrder {
    id: number;
    reference: string;
    patient: string;
    serviceDate: string;
    status: string;
    pharmacy: string;
}

interface Reply {
    id: number;
    phone: string;
    body: string;
    kind: 'message' | 'stop' | 'start';
    receivedAt: string;
    handled: boolean;
    handledAt: string | null;
    handledBy: string;
    /** Null when the number matched nothing we have sent. Still listed. */
    order: ReplyOrder | null;
}

/** One of the fixed sentences dispatch may send. Served with the list so
 *  there is no second copy of the wording in this bundle to drift. */
interface Canned {
    id: string;
    label: string;
    body: string;
}

interface Pharmacy {
    id: number;
    name: string;
}

interface Replies {
    replies: Reply[];
    /** Waiting overall, whatever the filters say. It feeds the badge. */
    outstanding: number;
    /** Matching the filters, which is what the pager counts against. */
    total: number;
    returned: number;
    limit: number;
    offset: number;
    pharmacies: Pharmacy[];
    canned: Canned[];
    repliesEnabled: boolean;
    /** Empty when texting works; the reason when it does not. */
    texting: string;
}

/** 2105559876 as a person would read it back. */
const pretty = (d: string): string => (/^\d{10}$/.test(d)
    ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`
    : d);

export function PatientReplies() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);
    const timezone = useProjectTimezone(code);

    const [data, setData] = useState<Replies | null>(null);
    const [showAll, setShowAll] = useState(false);
    const [siteId, setSiteId] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');
    /* WHERE THE PAGE STARTS, and it goes back to the top whenever the
       filters move. A changed filter with the offset left where it was
       lands somebody on page four of a three-page list, which reads as
       "no replies" and is the commonest way a pager lies. */
    const [offset, setOffset] = useState(0);
    const narrow = <T,>(set: (v: T) => void) => (v: T) => { set(v); setOffset(0); };
    const [msg, setMsg] = useState<string | null>(null);
    const [sent, setSent] = useState<string | null>(null);
    const [busy, setBusy] = useState<number | null>(null);
    /* WHICH REPLY, AND WHICH SENTENCE, awaiting a second press. Held as one
       object rather than two pieces of state so that picking a sentence on
       another card cannot leave the first one half-armed. */
    const [pending, setPending] = useState<{ replyId: number; canned: Canned } | null>(null);

    /* DECIDED BEFORE THE FETCH, not after it. The server refuses a
       pharmacy, so asking anyway would be a 403 on every visit from a
       counter -- noise in the log for an answer we already know, and a
       failed request whose error state races the refusal rendered below.
       Computed from the membership rather than the loaded data for the
       same reason: the data is what we are deciding not to ask for. */
    const mayRead = project?.role === 'admin' || project?.role === 'lead';

    const load = useCallback(async () => {
        if (!mayRead) return;
        setMsg(null);
        try {
            const query = new URLSearchParams();
            if (showAll) query.set('all', '1');
            if (siteId !== '') query.set('siteId', siteId);
            if (from !== '') query.set('from', from);
            if (to !== '') query.set('to', to);
            if (offset > 0) query.set('offset', String(offset));
            const qs = query.toString();
            setData(await api<Replies>(
                `/api/projects/${code}/uh/patient-replies${qs === '' ? '' : `?${qs}`}`,
            ));
        } catch (err) {
            setMsg(err instanceof ApiError ? err.message : 'Could not load the replies.');
        }
    }, [code, showAll, siteId, from, to, offset, mayRead]);
    useEffect(() => { void load(); }, [load]);

    if (!project) return <Loading />;
    const clock = clockFor(timezone);

    /* A COURIER IS NOT SENT AWAY BY THE ROUTER HERE, because the server is
       the one that decides and a redirect would have to duplicate its rule.
       What they get is this sentence. */
    if (!mayRead) {
        return (
            <div className="izy-card">
                <h1>Patient replies</h1>
                <p className="izy-muted">
                    Only dispatch reads these. They are what a patient wrote back about their
                    own delivery, so they are not shown at a pharmacy counter.
                </p>
            </div>
        );
    }

    const toggle = async (reply: Reply) => {
        setBusy(reply.id);
        try {
            await api(`/api/projects/${code}/uh/patient-replies/${reply.id}/handled`, {
                method: 'POST', json: { handled: !reply.handled },
            });
            await load();
        } catch (err) {
            setMsg(err instanceof ApiError ? err.message : 'Could not update that reply.');
        } finally {
            setBusy(null);
        }
    };

    /* THE SECOND PRESS. The first one only chose a sentence and showed it;
       nothing has left the building until this runs. A text to a patient
       cannot be recalled, which is the whole reason there are two. */
    const send = async (reply: Reply, canned: Canned) => {
        setBusy(reply.id);
        setMsg(null);
        setSent(null);
        try {
            await api(`/api/projects/${code}/uh/patient-replies/${reply.id}/reply`, {
                method: 'POST', json: { reply: canned.id },
            });
            setPending(null);
            /* SAID OUT LOUD AND LEFT ON THE SCREEN. The card is about to
               disappear -- answering marks it done -- so a dispatcher who
               looked away needs the page to still be telling them it went. */
            setSent(`Sent: "${canned.body}"`);
            await load();
        } catch (err) {
            setMsg(err instanceof ApiError ? err.message : 'Could not send that reply.');
        } finally {
            setBusy(null);
        }
    };

    return (
        <div>
            <header className="izy-row-between">
                <h1>Patient replies</h1>
                <Link className="izy-btn secondary" to={`/projects/${code}/board`}>Back to the board</Link>
            </header>

            {msg !== null && <div className="izy-alert error" role="alert">{msg}</div>}
            {sent !== null && <div className="izy-alert ok" role="status">{sent}</div>}
            {data === null ? <Loading /> : (
                <>
                    <p className="izy-muted">
                        {data.outstanding === 0
                            ? 'Nothing is waiting.'
                            : `${data.outstanding} waiting.`}
                        {' '}
                        {/* SAID OUT LOUD, because our messages do not ask for a
                            reply and somebody reading this page for the first
                            time will reasonably wonder where these came from. */}
                        These are texts patients sent us in answer to a delivery notice.
                    </p>

                    <p className="izy-rownote" role="status">
                        <span>
                            {showAll ? 'Showing everything, handled included.' : 'Showing what is still outstanding.'}
                        </span>
                        <button
                            className="izy-btn secondary"
                            type="button"
                            onClick={() => { setShowAll(!showAll); }}
                        >
                            {showAll ? 'Show only what is waiting' : 'Show the handled ones too'}
                        </button>
                    </p>

                    <div className="izy-row">
                        {(data.pharmacies?.length ?? 0) > 1 && (
                            <label className="izy-field">Pharmacy
                                <select
                                    value={siteId}
                                    onChange={(e) => { narrow(setSiteId)(e.target.value); }}
                                >
                                    <option value="">Every pharmacy</option>
                                    {(data.pharmacies ?? []).map((ph) => (
                                        <option key={ph.id} value={ph.id}>{ph.name}</option>
                                    ))}
                                </select>
                            </label>
                        )}
                        <label className="izy-field">From
                            <input
                                type="date"
                                value={from}
                                onChange={(e) => { narrow(setFrom)(e.target.value); }}
                            />
                        </label>
                        <label className="izy-field">To
                            <input
                                type="date"
                                value={to}
                                onChange={(e) => { narrow(setTo)(e.target.value); }}
                            />
                        </label>
                        {(siteId !== '' || from !== '' || to !== '') && (
                            <button
                                className="izy-btn secondary"
                                type="button"
                                onClick={() => {
                                    setSiteId(''); setFrom(''); setTo(''); setOffset(0);
                                }}
                            >
                                Clear the filters
                            </button>
                        )}
                    </div>

                    {/* A REPLY MATCHED TO NO DELIVERY HAS NO PHARMACY, so
                        naming one hides it. Said out loud, because a reply
                        that silently stops appearing is the one nobody
                        answers. */}
                    {siteId !== '' && (
                        <p className="izy-muted">
                            Replies we could not match to a delivery are not shown while a
                            pharmacy is chosen.
                        </p>
                    )}

                    {data.replies.length === 0 ? (
                        <p className="izy-muted">
                            {showAll ? 'No patient has replied yet.' : 'Nothing outstanding.'}
                        </p>
                    ) : data.replies.map((r) => (
                        <article
                            key={r.id}
                            className={`izy-card izy-reply${r.handled ? ' is-handled' : ''}`}
                        >
                            <p className="izy-sort-when">
                                {r.kind === 'stop' && <><span className="izy-pill warn">opted out</span>{' '}</>}
                                {r.kind === 'start' && <><span className="izy-pill">opted back in</span>{' '}</>}
                                <span className="izy-muted">{clock(r.receivedAt)}</span>
                                {' · '}
                                {/* The number, because ringing back is the
                                    commonest thing done from this page. */}
                                <a href={`tel:${r.phone}`}>{pretty(r.phone)}</a>
                            </p>

                            {/* THE WORDS THEMSELVES, LARGEST. */}
                            <blockquote className="izy-reply-body">{r.body}</blockquote>

                            {r.order === null ? (
                                /* NOT AN ERROR AND NOT HIDDEN. We could not match
                                   the number to anything we sent, which is the
                                   reply most likely to need somebody to ring. */
                                <p className="izy-muted">
                                    No delivery matches this number. Nothing we have texted went to it.
                                </p>
                            ) : (
                                <dl className="izy-sort-facts">
                                    <div><dt>Patient</dt><dd>{r.order.patient}</dd></div>
                                    <div><dt>Delivery</dt>
                                        <dd>
                                            <Link to={`/projects/${code}/orders/${r.order.id}`}>
                                                #{r.order.id}
                                            </Link>
                                            {r.order.reference !== '' && <> · {r.order.reference}</>}
                                        </dd>
                                    </div>
                                    <div><dt>Pharmacy</dt><dd>{r.order.pharmacy}</dd></div>
                                    <div><dt>Date</dt><dd>{r.order.serviceDate}</dd></div>
                                    <div><dt>State</dt><dd>{r.order.status}</dd></div>
                                </dl>
                            )}

                            {/* ─────────────────────────────────────────────
                                ANSWERING, WHICH IS ONLY OFFERED WHERE IT IS
                                BOTH ALLOWED AND TRUTHFUL.

                                Not on a handled card, because the question
                                has been dealt with. Not on an unplaceable
                                one: every sentence below asserts something
                                about a delivery and we do not know which one
                                they mean, so the honest action there is the
                                tel: link above. Not when the setting is off,
                                and not when texting is broken -- a button
                                that 409s teaches a dispatcher to distrust
                                the screen. */}
                            {!r.handled && r.order !== null && data.repliesEnabled
                                && data.texting === '' && r.kind !== 'stop' && (
                                pending !== null && pending.replyId === r.id ? (
                                    <div className="izy-reply-answer">
                                        <p className="izy-muted">
                                            This is exactly what they will receive:
                                        </p>
                                        {/* THE WHOLE SENTENCE, NOT THE LABEL.
                                            The button said "Still coming
                                            today"; what lands on the lock
                                            screen is longer, and the press
                                            that matters should be made
                                            against the real words. */}
                                        <blockquote className="izy-reply-body izy-reply-draft">
                                            {pending.canned.body}
                                        </blockquote>
                                        <p className="izy-chips">
                                            <button
                                                className="izy-btn"
                                                type="button"
                                                disabled={busy === r.id}
                                                onClick={() => { void send(r, pending.canned); }}
                                            >
                                                {busy === r.id ? 'Sending…' : 'Send this text'}
                                            </button>
                                            <button
                                                className="izy-btn secondary"
                                                type="button"
                                                disabled={busy === r.id}
                                                onClick={() => { setPending(null); }}
                                            >
                                                Cancel
                                            </button>
                                        </p>
                                    </div>
                                ) : (
                                    <p className="izy-chips">
                                        {data.canned.map((c) => (
                                            <button
                                                key={c.id}
                                                className="izy-btn secondary small"
                                                type="button"
                                                disabled={busy === r.id}
                                                onClick={() => { setPending({ replyId: r.id, canned: c }); }}
                                            >
                                                {c.label}
                                            </button>
                                        ))}
                                    </p>
                                )
                            )}

                            {/* WHY THE BUTTONS ARE NOT THERE, on the cards
                                where somebody would look for them. Silence
                                reads as a bug; a sentence reads as a
                                decision. */}
                            {/* SOMEBODY WHO JUST SAID STOP. The server refuses
                                this anyway -- the webhook writes the opt-out
                                before the reply row, and sendCannedReply reads
                                that table before it reads Twilio -- so this is
                                not the guard. It is that a button which can
                                only ever fail teaches a dispatcher to distrust
                                every other button on the page. */}
                            {!r.handled && r.kind === 'stop' && (
                                <p className="izy-muted">
                                    They have opted out of texts, so there is nothing to send. Ring them instead.
                                </p>
                            )}

                            {!r.handled && r.order !== null && r.kind !== 'stop' && !data.repliesEnabled && (
                                <p className="izy-muted">
                                    Answering by text is switched off for this project. Ring them instead.
                                </p>
                            )}
                            {!r.handled && r.order !== null && r.kind !== 'stop'
                                && data.repliesEnabled && data.texting !== '' && (
                                <p className="izy-muted">
                                    Cannot text right now: {data.texting} Ring them instead.
                                </p>
                            )}

                            <p className="izy-row-between">
                                <span className="izy-muted">
                                    {r.handled
                                        ? `Done by ${r.handledBy || 'somebody'}${r.handledAt ? ` · ${clock(r.handledAt)}` : ''}`
                                        : ''}
                                </span>
                                <button
                                    className={r.handled ? 'izy-btn secondary' : 'izy-btn'}
                                    type="button"
                                    disabled={busy === r.id}
                                    onClick={() => { void toggle(r); }}
                                >
                                    {/* REVERSIBLE, and the button says so rather
                                        than greying out: somebody presses Done on
                                        the wrong row and the alternative is a
                                        patient's message that looks dealt with
                                        for ever. */}
                                    {r.handled ? 'Not done after all' : 'Mark done'}
                                </button>
                            </p>
                        </article>
                    ))}

                    {/* THE PAGER, and it says the numbers rather than only
                        offering arrows. "51-100 of 127" is the difference
                        between working through a backlog and wondering
                        whether you already saw this one. Hidden entirely
                        when everything fits, because a pager on a single
                        page is furniture. */}
                    {data.total > data.limit && (
                        <p className="izy-row-between" role="status">
                            <span className="izy-muted">
                                {`${data.offset + 1}–${data.offset + data.returned} of ${data.total}`}
                            </span>
                            <span className="izy-row-actions">
                                <button
                                    className="izy-btn secondary"
                                    type="button"
                                    disabled={data.offset === 0}
                                    onClick={() => {
                                        setOffset(Math.max(0, data.offset - data.limit));
                                    }}
                                >
                                    Previous
                                </button>
                                <button
                                    className="izy-btn secondary"
                                    type="button"
                                    disabled={data.offset + data.returned >= data.total}
                                    onClick={() => { setOffset(data.offset + data.limit); }}
                                >
                                    Next
                                </button>
                            </span>
                        </p>
                    )}
                </>
            )}
        </div>
    );
}
