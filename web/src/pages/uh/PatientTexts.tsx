/* What we have texted patients, and whether it arrived.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SCREEN THAT WAS MISSING.
 *
 * On 30 November 2026 somebody opened Patient replies to look for the
 * three hundred and seventy texts that had gone out that morning, and found
 * an empty page. The page was right -- it holds what patients send US --
 * but there was nowhere else to look, because nothing in the app had ever
 * displayed an outbound message. The only trace dispatch ever saw was a
 * count on the clustering dialog, which vanishes when the dialog closes.
 *
 * So this is the other direction, deliberately a separate screen rather
 * than a tab on that one: replies is a short list of things needing a human
 * and would stop being that the moment four hundred outbound rows joined it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT OPENS ON TODAY, because "did this morning's texts go" is the question
 * that brings anybody here. Any other day is one control away.
 *
 * THE TOTALS COME FROM THE SERVER'S OWN COUNT, not from the rows below
 * them. On a busy day the list is capped, and a summary added up in the
 * browser would under-report exactly when it mattered.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DISPATCH ONLY. The server refuses a pharmacy outright -- see the header
 * of modules/uh/patient-texts.ts -- and this page is behind the same roles,
 * so a counter never reaches it. It is the page's bulk of phone numbers
 * that decides that, not the message, which names no pharmacy and no drug.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { Loading } from '../../app/Loading';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { clockFor, todayIn } from '../../lib/when';

type Outcome = 'failed' | 'delivered' | 'sent' | 'waiting';

interface TextOrder {
    id: number;
    reference: string;
    patient: string;
    serviceDate: string;
    status: string;
    pharmacy: string;
}

interface SentText {
    id: number;
    phone: string;
    kind: string;
    body: string;
    queuedAt: string;
    sentAt: string | null;
    deliveredAt: string | null;
    outcome: Outcome;
    providerStatus: string;
    problem: string;
    order: TextOrder;
}

interface Texts {
    day: string;
    timezone: string;
    texts: SentText[];
    summary: {
        total: number;
        delivered: number;
        sent: number;
        waiting: number;
        failed: number;
        people: number;
    };
    byKind: Array<{ kind: string; count: number; sample: string }>;
    onlyProblems: boolean;
    truncated: boolean;
}

/** 2105559876 as a person would read it back. */
const pretty = (d: string): string => (/^\d{10}$/.test(d)
    ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`
    : d);

/** The stage names as the schema stores them, in words. */
const STAGE: Record<string, string> = {
    delivery_today: 'Coming today',
    picked_up: 'Picked up',
    arrived: 'Driver arrived',
    delivered: 'Delivered',
    attempted: 'Could not deliver',
    returned: 'Returned',
};
const stageName = (kind: string): string => STAGE[kind] ?? kind;

/**
 * THE FOUR WORDS, AND WHY 'sent' IS NOT GREEN.
 *
 * Twilio accepting a message is not the carrier delivering it, and the gap
 * between those two is where a wrong number sits. Marking "sent" as success
 * would paint the whole column green on a day when nothing had actually
 * reached a handset yet, which is the opposite of what this page is for.
 * Only 'delivered' -- a receipt from the carrier -- gets the plain pill.
 */
const PILL: Record<Outcome, string> = {
    delivered: 'izy-pill',
    sent: 'izy-pill warn',
    waiting: 'izy-pill warn',
    failed: 'izy-pill off',
};
const SAID: Record<Outcome, string> = {
    delivered: 'delivered',
    sent: 'sent, no receipt',
    waiting: 'waiting',
    failed: 'failed',
};

export function PatientTexts() {
    const { code = '' } = useParams();
    const { projects } = useAuth();
    const project = projects.find((p) => p.code === code);
    const timezone = useProjectTimezone(code);

    const [data, setData] = useState<Texts | null>(null);
    /* EMPTY UNTIL SOMEBODY PICKS ONE, rather than seeded with today.
       `timezone` comes from the membership, which is not loaded on the
       first render: a useState initialiser would capture the device zone
       and keep it, so a dispatcher in another zone than the project would
       silently be shown the wrong day and nothing would ever correct it. */
    const [picked, setPicked] = useState<string>('');
    const day = picked === '' ? todayIn(timezone) : picked;
    const [problemsOnly, setProblemsOnly] = useState(false);
    const [openBody, setOpenBody] = useState<number | null>(null);
    const [msg, setMsg] = useState<string | null>(null);

    /* DECIDED BEFORE THE FETCH, the same as the replies page: the server
       refuses a pharmacy, so asking anyway is a 403 on every visit from a
       counter -- noise in the audit log for an answer we already have. */
    const mayRead = project?.role === 'admin' || project?.role === 'lead';

    const load = useCallback(async () => {
        if (!mayRead) return;
        setMsg(null);
        try {
            const query = new URLSearchParams({ day });
            if (problemsOnly) query.set('only', 'problems');
            setData(await api<Texts>(`/api/projects/${code}/uh/patient-texts?${query.toString()}`));
        } catch (err) {
            setMsg(err instanceof ApiError ? err.message : 'Could not load the texts.');
        }
    }, [code, day, problemsOnly, mayRead]);
    useEffect(() => { void load(); }, [load]);

    if (!project) return <Loading />;
    const clock = clockFor(timezone);

    /* A COURIER IS NOT REDIRECTED, they are told. Same bargain as replies:
       a redirect would duplicate the server's rule in the router and
       answer a reasonable question with a blank screen. */
    if (!mayRead) {
        return (
            <div className="izy-card">
                <h1>Patient texts</h1>
                <p className="izy-muted">
                    Only dispatch reads these. The list carries every patient number we
                    texted that day, so it is not shown at a pharmacy counter.
                </p>
            </div>
        );
    }

    const s = data?.summary;

    return (
        <div>
            <header className="izy-row-between">
                <h1>Patient texts</h1>
                <Link className="izy-btn secondary" to={`/projects/${code}/board`}>Back to the board</Link>
            </header>

            <p className="izy-muted">
                {/* SAID OUT LOUD, AND SINCE 1 DECEMBER 2026 LOAD-BEARING.
                    The project home used to carry a Patient replies button
                    beside the one that reaches this page; it now carries
                    only this page. So this sentence is the only thing in
                    the application that tells a dispatcher the replies
                    screen exists, and the link in it is the only way to
                    arrive there without typing a URL. Delete either and the
                    inbound side is orphaned. */}
                What we sent patients, and what the carrier did with it.
                For what they sent back, see{' '}
                <Link to={`/projects/${code}/patient-replies`}>patient replies</Link>.
            </p>

            <p className="izy-rownote">
                <label className="izy-daypick">
                    <span className="izy-visually-hidden">Show the texts for a day</span>
                    <input
                        type="date"
                        value={day}
                        max={todayIn(timezone)}
                        onChange={(e) => { if (e.target.value !== '') setPicked(e.target.value); }}
                    />
                </label>
                <button
                    className={problemsOnly ? 'izy-btn' : 'izy-btn secondary'}
                    type="button"
                    onClick={() => { setProblemsOnly(!problemsOnly); }}
                >
                    {problemsOnly ? 'Show all of them' : 'Only the ones with a problem'}
                </button>
            </p>

            {msg !== null && <div className="izy-alert error" role="alert">{msg}</div>}

            {data === null || s === undefined ? <Loading /> : (
                <>
                    <div className="izy-stats">
                        <div><b>{s.total}</b><span>texts</span></div>
                        <div><b>{s.delivered}</b><span>delivered</span></div>
                        <div className={s.sent > 0 ? 'izy-stat-warn' : undefined}>
                            <b>{s.sent}</b><span>sent, no receipt</span>
                        </div>
                        <div className={s.waiting > 0 ? 'izy-stat-warn' : undefined}>
                            <b>{s.waiting}</b><span>waiting</span>
                        </div>
                        <div className={s.failed > 0 ? 'izy-stat-bad' : undefined}>
                            <b>{s.failed}</b><span>failed</span>
                        </div>
                        {/* Counted, not listed, which is also how the
                            command-line audit reports it. One patient with
                            two deliveries gets two texts, and a day's text
                            count is not a day's people count. */}
                        <div><b>{s.people}</b><span>people</span></div>
                    </div>

                    {s.total === 0 ? (
                        <p className="izy-muted">
                            {problemsOnly
                                ? 'Nothing went wrong on this day.'
                                : 'No patient was texted on this day.'}
                        </p>
                    ) : (
                        <>
                            {data.byKind.length > 0 && !problemsOnly && (
                                <section className="izy-section">
                                    <h2 className="izy-section-title">What was sent, by stage</h2>
                                    {data.byKind.map((k) => (
                                        <p key={k.kind} className="izy-field-note">
                                            <b>{stageName(k.kind)}</b> · {k.count}
                                            {k.sample !== '' && (
                                                /* THE WORDS, ONCE. A patient
                                                   reads this on a lock screen
                                                   and somebody here should be
                                                   able to see what that says
                                                   without opening a row. */
                                                <><br /><q className="izy-muted">{k.sample}</q></>
                                            )}
                                        </p>
                                    ))}
                                </section>
                            )}

                            {data.truncated && (
                                <p className="izy-alert warn" role="status">
                                    More rows than this page shows. The counts above are for the
                                    whole day and are not cut short.
                                </p>
                            )}

                            <table className="izy-table">
                                <thead>
                                    <tr>
                                        <th scope="col">Time</th>
                                        <th scope="col">Patient</th>
                                        <th scope="col">Number</th>
                                        <th scope="col">Stage</th>
                                        <th scope="col">What happened</th>
                                        <th scope="col">Delivery</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {data.texts.map((t) => (
                                        <tr key={t.id}>
                                            <td>{clock(t.sentAt ?? t.queuedAt)}</td>
                                            <td>{t.order.patient}</td>
                                            <td>
                                                {/* Ringing back is the commonest
                                                    thing done from a row here, the
                                                    same as on the replies page. */}
                                                <a href={`tel:${t.phone}`}>{pretty(t.phone)}</a>
                                            </td>
                                            <td>{stageName(t.kind)}</td>
                                            <td>
                                                <span className={PILL[t.outcome]}>{SAID[t.outcome]}</span>
                                                {t.problem !== '' && (
                                                    /* THE CARRIER'S REASON, which is
                                                       the half that decides the fix.
                                                       A landline, a disconnected
                                                       number and a carrier block all
                                                       read as "failed" and want three
                                                       different things done. */
                                                    <><br /><span className="izy-muted">{t.problem}</span></>
                                                )}
                                            </td>
                                            <td>
                                                <Link to={`/projects/${code}/orders/${t.order.id}`}>
                                                    #{t.order.id}
                                                </Link>
                                                {t.order.pharmacy !== '' && (
                                                    <><br /><span className="izy-muted">{t.order.pharmacy}</span></>
                                                )}
                                                <br />
                                                <button
                                                    className="izy-linkish"
                                                    type="button"
                                                    onClick={() => { setOpenBody(openBody === t.id ? null : t.id); }}
                                                >
                                                    {openBody === t.id ? 'Hide the message' : 'The message'}
                                                </button>
                                                {openBody === t.id && (
                                                    /* PER ROW, NOT PER STAGE, because
                                                       these carry the driver's name
                                                       and number: two patients at the
                                                       same stage were told different
                                                       things, and "what was this
                                                       person told" is asked about one
                                                       person at a time. */
                                                    <blockquote className="izy-reply-body">{t.body}</blockquote>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </>
                    )}
                </>
            )}
        </div>
    );
}
