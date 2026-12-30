/* The Driver Terms of Service, in front of everything (30 December 2026).
 *
 * A courier signs in and, if the project has a published version they have
 * not accepted, this is the screen -- not a banner, not a tab, the screen.
 * They scroll the whole text, tick every box, type their name, and press
 * I ACCEPT. Until then nothing behind it can be reached, and the server
 * refuses Go on shift anyway (modules/uh/terms.ts), so this is the
 * courteous half of a rule the server keeps on its own.
 *
 * THE BOXES ARE DEAD UNTIL THE END OF THE TEXT HAS BEEN SEEN. Not because a
 * driver would otherwise skip it -- most will scroll anyway -- but because
 * the record says "the driver scrolled to the end", and the screen has to
 * make that true rather than assume it.
 *
 * DECLINE IS A REAL BUTTON. It records a refusal, tells dispatch, and
 * leaves the driver signed in but unable to go on shift, with the way back
 * one tap away. A screen with only an accept button is not an agreement.
 *
 * FAILS OPEN ON A NETWORK ERROR. If the read of /terms/mine fails, nothing
 * is shown: a courier mid-round on one bar must never be locked out of the
 * stop they are standing at by a dialog that could not load. The server
 * gate on going on shift still holds, and the bar's refusal re-asks this
 * component to look again (the izy:terms-required event).
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, why } from '../lib/api';
import { useAuth } from './auth';

export interface DriverTerms {
    id: number;
    version: string;
    title: string;
    body: string;
    boxes: string[];
    textHash: string;
    publishedAt: string;
}

export interface TermsAnswer {
    id: number;
    outcome: 'accepted' | 'declined';
    version: string;
    fullName: string;
    at: string;
    atLocal: string;
}

export interface TermsMine {
    terms: DriverTerms | null;
    status: 'accepted' | 'declined' | 'none';
    acceptance: TermsAnswer | null;
    required: boolean;
}

/* The same tiny convention the server's PDF reads (modules/uh/terms-copy.ts):
   a blank line ends a paragraph, "3. Custody" is a heading, "- " is a bullet. */
type Block = { kind: 'heading'; text: string } | { kind: 'bullets'; items: string[] } | { kind: 'text'; text: string };

export function termsBlocks(body: string): Block[] {
    const out: Block[] = [];
    let paragraph: string[] = [];
    let bullets: string[] = [];
    const flush = () => {
        if (paragraph.length > 0) out.push({ kind: 'text', text: paragraph.join(' ') });
        if (bullets.length > 0) out.push({ kind: 'bullets', items: bullets });
        paragraph = [];
        bullets = [];
    };
    for (const raw of body.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === '') { flush(); continue; }
        if (/^\d+\.\s+\S/.test(line)) { flush(); out.push({ kind: 'heading', text: line }); continue; }
        const bullet = /^[-•*]\s+(.*)$/.exec(line);
        if (bullet) {
            if (paragraph.length > 0) { out.push({ kind: 'text', text: paragraph.join(' ') }); paragraph = []; }
            bullets.push(bullet[1]!.trim());
            continue;
        }
        if (bullets.length > 0) { out.push({ kind: 'bullets', items: bullets }); bullets = []; }
        paragraph.push(line);
    }
    flush();
    return out;
}

export function TermsText({ body }: { body: string }) {
    return (
        <>
            {termsBlocks(body).map((b, i) => {
                if (b.kind === 'heading') return <h3 key={i}>{b.text}</h3>;
                if (b.kind === 'bullets') return <ul key={i}>{b.items.map((t, j) => <li key={j}>{t}</li>)}</ul>;
                return <p key={i}>{b.text}</p>;
            })}
        </>
    );
}

/** A box written in capitals is the one the law wants noticed. */
const loud = (label: string) => /[A-Z]/.test(label) && label === label.toUpperCase();

const AT_THE_END = 8; // px of slack: a phone's rounding must not keep the boxes dead

export function TermsDialog({ code, terms, status, onAccepted, onStale }: {
    code: string;
    terms: DriverTerms;
    status: TermsMine['status'];
    onAccepted: () => void;
    /** The server says a newer version exists: read again. */
    onStale: () => void;
}) {
    const { signOut } = useAuth();
    const [reached, setReached] = useState(false);
    const [ticks, setTicks] = useState<boolean[]>(() => terms.boxes.map(() => false));
    const [name, setName] = useState('');
    const [busy, setBusy] = useState<'accept' | 'decline' | null>(null);
    const [err, setErr] = useState('');
    const [declined, setDeclined] = useState(status === 'declined');
    const [confirmingDecline, setConfirmingDecline] = useState(false);
    const box = useRef<HTMLDivElement>(null);

    const check = useCallback((el: HTMLElement) => {
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= AT_THE_END) setReached(true);
    }, []);

    /* A short text on a tall screen has no end to scroll to. */
    useEffect(() => {
        const el = box.current;
        if (el === null) return;
        const id = window.requestAnimationFrame(() => check(el));
        return () => window.cancelAnimationFrame(id);
    }, [check, terms.id]);

    const allTicked = ticks.length === terms.boxes.length && ticks.every(Boolean);
    const canAccept = reached && allTicked && name.trim().length >= 3 && busy === null;

    async function accept() {
        if (!canAccept) return;
        setBusy('accept');
        setErr('');
        try {
            await api(`/api/projects/${code}/uh/terms/accept`, {
                method: 'POST',
                json: { version: terms.version, fullName: name.trim(), boxes: ticks, textHash: terms.textHash },
            });
            onAccepted();
        } catch (e) {
            if (e instanceof ApiError && e.code === 'terms.stale') { onStale(); return; }
            setErr(why(e, 'That did not go through. Try again.'));
        } finally {
            setBusy(null);
        }
    }

    async function decline() {
        if (!confirmingDecline) { setConfirmingDecline(true); return; }
        setBusy('decline');
        setErr('');
        try {
            await api(`/api/projects/${code}/uh/terms/decline`, { method: 'POST', json: { version: terms.version } });
            setDeclined(true);
            setConfirmingDecline(false);
        } catch (e) {
            if (e instanceof ApiError && e.code === 'terms.stale') { onStale(); return; }
            setErr(why(e, 'That did not go through. Try again.'));
        } finally {
            setBusy(null);
        }
    }

    const frame = (children: ReactNode) => (
        <div className="izy-modal-back izy-terms-back" role="presentation">
            <div className="izy-modal izy-terms" role="dialog" aria-modal="true" aria-labelledby="izy-terms-title">
                {children}
            </div>
        </div>
    );

    if (declined) {
        return frame(
            <>
                <div className="izy-terms-head">
                    <h2 id="izy-terms-title">You declined the {terms.title}</h2>
                    <p>Version {terms.version}. Dispatch has been told.</p>
                </div>
                <p className="izy-alert warn" role="status">
                    You stay signed in, and you will still be paid for work already done, but you cannot go
                    on shift or be given a route until you accept the current terms.
                </p>
                <div className="izy-terms-actions">
                    <button type="button" className="izy-btn" onClick={() => { setDeclined(false); setConfirmingDecline(false); }}>
                        Read and accept instead
                    </button>
                    <button type="button" className="izy-btn secondary" onClick={() => { void signOut(); }}>Sign out</button>
                </div>
            </>,
        );
    }

    return frame(
        <>
            <div className="izy-terms-head">
                <h2 id="izy-terms-title">{terms.title}</h2>
                <p>Version {terms.version}. Read it to the end, tick each box, type your full legal name, then accept.</p>
            </div>
            <div
                ref={box}
                className="izy-terms-text"
                tabIndex={0}
                aria-label="The terms"
                onScroll={(e) => check(e.currentTarget)}
            >
                <TermsText body={terms.body} />
            </div>
            {!reached && <p className="izy-terms-hint" role="status">Scroll to the end of the terms to continue.</p>}

            <div className="izy-terms-boxes">
                {terms.boxes.map((label, i) => (
                    <label key={i} className={loud(label) ? 'loud' : ''}>
                        <input
                            type="checkbox"
                            checked={ticks[i] ?? false}
                            disabled={!reached || busy !== null}
                            onChange={(e) => setTicks((was) => was.map((t, j) => (j === i ? e.target.checked : t)))}
                        />
                        <span>{label}</span>
                    </label>
                ))}
            </div>

            <label className="izy-terms-name">
                Full legal name (typed by you)
                <input
                    type="text"
                    autoComplete="name"
                    value={name}
                    disabled={!reached || busy !== null}
                    onChange={(e) => setName(e.target.value)}
                />
            </label>

            {err !== '' && <div className="izy-alert error" role="alert">{err}</div>}
            {confirmingDecline && (
                <p className="izy-alert warn" role="status">
                    Declining tells dispatch, and you cannot go on shift until you accept. Press Decline again to confirm.
                </p>
            )}

            <div className="izy-terms-actions">
                <button type="button" className="izy-btn" disabled={!canAccept} onClick={() => { void accept(); }}>
                    {busy === 'accept' ? 'Recording…' : 'I ACCEPT'}
                </button>
                <button type="button" className="izy-btn secondary" disabled={busy !== null} onClick={() => { void decline(); }}>
                    {busy === 'decline' ? 'Recording…' : confirmingDecline ? 'Decline — confirm' : 'DECLINE'}
                </button>
            </div>
        </>,
    );
}

/**
 * Mounted once, in the shell. Looks at every contract the person drives on
 * and shows the dialog for the first one with terms waiting.
 */
export function TermsGate() {
    const { projects } = useAuth();
    const codes = projects.filter((p) => p.role === 'courier').map((p) => p.code);
    const key = codes.join(',');
    const [pending, setPending] = useState<{ code: string; terms: DriverTerms; status: TermsMine['status'] } | null>(null);

    const load = useCallback(async () => {
        for (const code of key === '' ? [] : key.split(',')) {
            try {
                const mine = await api<TermsMine>(`/api/projects/${code}/uh/terms/mine`);
                if (mine.required && mine.terms !== null) {
                    setPending({ code, terms: mine.terms, status: mine.status });
                    return;
                }
            } catch {
                /* Fail open. See the header. */
            }
        }
        setPending(null);
    }, [key]);

    useEffect(() => { void load(); }, [load]);
    useEffect(() => {
        const again = () => { void load(); };
        window.addEventListener('izy:terms-required', again);
        return () => { window.removeEventListener('izy:terms-required', again); };
    }, [load]);

    if (pending === null) return null;
    return (
        <TermsDialog
            key={pending.terms.id}
            code={pending.code}
            terms={pending.terms}
            status={pending.status}
            onAccepted={() => {
                setPending(null);
                /* The bar that was refused can try again now. */
                window.dispatchEvent(new CustomEvent('izy:terms-accepted'));
            }}
            onStale={() => { void load(); }}
        />
    );
}

/** The You tab's record of what was accepted, and the text to re-read. */
export function TermsPanel({ code }: { code: string }) {
    const [mine, setMine] = useState<TermsMine | null>(null);
    useEffect(() => {
        let gone = false;
        api<TermsMine>(`/api/projects/${code}/uh/terms/mine`)
            .then((m) => { if (!gone) setMine(m); })
            .catch(() => { /* nothing to show */ });
        return () => { gone = true; };
    }, [code]);
    if (mine === null || mine.terms === null) return null;
    const a = mine.acceptance;
    return (
        <div className="izy-pane">
            <h2 className="izy-lede-kicker">Driver terms</h2>
            <p className="izy-lede">
                {mine.status === 'accepted' && a !== null
                    ? `Version ${mine.terms.version}, accepted`
                    : `Version ${mine.terms.version}, not yet accepted`}
            </p>
            {mine.status === 'accepted' && a !== null && (
                <p className="izy-lede-note">Signed as {a.fullName} on {a.atLocal}. A copy was emailed to you.</p>
            )}
            <details className="izy-terms-details">
                <summary>Read the terms</summary>
                <div className="izy-terms-read"><TermsText body={mine.terms.body} /></div>
            </details>
        </div>
    );
}
