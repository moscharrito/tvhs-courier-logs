/* This phone, your phones, and everywhere you are signed in.
 *
 * Ticket 5.4. The device enrolment built in ticket 2.3 was a complete, tested
 * API that nothing called: a courier had no way to reach a PIN, so they typed
 * a username and password at a pharmacy counter, and the device-bound second
 * factor that is the whole justification for accepting four digits on a
 * screen showing PHI did not exist in practice.
 *
 * Three sections, because they are three different things and the old page
 * called one of them by the other's name:
 *
 *   This phone   enrol it, or say it is already enrolled
 *   Your phones  enrolled devices, which is what "device" means everywhere
 *                else in this system
 *   Signed in    live sessions, which is a different list and a different
 *                revocation
 *
 * ────────────────────────────────────────────────────────────────────────────
 * THE FIRST TWO SECTIONS ARE FOR COURIERS AND NOBODY ELSE.
 *
 * University Health's pharmacy staff were being shown a form offering to
 * reduce their sign-in to four digits, on a workstation a dispensary shares.
 * The case for a four-digit PIN is in devices.ts and all of it rests on a
 * phone one person keeps; a shared desktop is not that phone, and the account
 * behind it reaches patient names, addresses and proof-of-delivery
 * photographs. It is the first thing a hospital security questionnaire asks
 * about.
 *
 * The server refuses it now, which is the part that matters and the part a
 * reviewer can test. This is the other half: not offering what cannot be
 * done. Hiding a form whose endpoint still worked would have been the
 * decoration, not the fix.
 *
 * WHAT IS LEFT IS STILL WORTH A PAGE. Changing your own password and seeing
 * where you are signed in are the two things any account needs, so for
 * everybody else this is an account page with those two things and a title
 * that says so.
 *
 * NO IP COLUMN unless an administrator is reading. The address is still
 * recorded, because an access review is read from it and University Health
 * will ask for one; the server simply stops handing it to the account it
 * belongs to. See the note on /api/me/sessions. A pharmacist does not
 * identify their own browser by its network address, and a column of them is
 * a field to be explained in a questionnaire for no gain.
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, fmtWhen, type SessionSummary, type EnrolledDevice, type DeviceIdentity } from '../lib/api';
import { useAuth } from '../app/auth';
import { Pager, usePaged } from '../app/Pager';
import { SecretInput } from '../app/SecretInput';
import { confirmSignOut } from '../lib/outbox';
import { useNavigate } from 'react-router-dom';
import { CardButton, CardLink, Context, Panel, Screen, ScreenHeader, Sheet } from '../app/Glass';
import { FlagIcon } from '../app/Icons';
import { isCourierOnly } from '../lib/pharmacy';
import { displayName, handleUnder } from '../lib/people';
import { TermsPanel } from '../app/TermsGate';

export function Devices() {
    const { user, projects, signOut } = useAuth();
    /* THE PIN IS A TVHS THING, AND ONLY A TVHS THING.
     *
     * It was gated on the platform role alone -- the same rule the server
     * enforces in MAY_USE_DEVICE_PIN -- which is every driver on every
     * contract, so all thirty-five University Health drivers were being
     * offered a four-digit sign-in nobody intends them to use.
     *
     * TVHS is where it earns its place: two vans, one driver each, a shared
     * phone living in the cab, and a PIN instead of typing a password at a
     * counter. University Health drivers each have their own account and
     * their own handset, and the right answer there is the password they
     * already have.
     *
     * So: a driver, AND on the contract the mechanism exists for. Somebody
     * on both keeps it, which is correct -- it is the same phone.
     *
     * This closes the offer, not the mechanism. The server still honours a
     * PIN already enrolled, so a phone set up before today keeps working
     * until it is signed out; what stops is any new UH enrolment. */
    const mayUsePin = user?.role === 'driver' && projects.some((p) => p.code === 'tvhs');
    /* The You tab of the phone app, for a courier; an account page for
       everybody else. Same split as Discrepancies and the driver record,
       and the same helper the shell uses to decide the rail. */
    const courier = isCourierOnly(projects);
    /* Only for somebody who drives: an administrator is enrolled in every
       project at boot and has no counter, and a lead manages one rather
       than driving from it. Reading it off the courier membership keeps
       this true however many projects the account is on. */
    /* The one contract they drive, or null. Same rule as myPost below: a
       project-scoped link needs exactly one answer, and two is not one. */
    const drivingCode = (() => {
        const driving = projects.filter((p) => p.role === 'courier');
        return driving.length === 1 ? driving[0]!.code : null;
    })();

    const myPost = (() => {
        const driving = projects.filter((p) => p.role === 'courier');
        if (driving.length !== 1) return null;
        const mine = driving[0]!;
        /* NOT UNTIL DISPATCH HAS GIVEN THEM WORK HERE.
         *
         * The roster was loaded before anybody drove: thirty-five accounts
         * with a home pharmacy on them, and this panel told every one of
         * them to drive to a counter. A name and a street address on the
         * screen somebody opens to check who they are signed in as is not
         * read as "where you will be based"; it is read as "be here". Some
         * of them were.
         *
         * So the roster entry is the ANSWER and an assigned delivery is the
         * PERMISSION TO GIVE IT. Admin or dispatch puts work on their name
         * and the counter appears; until then this screen says nothing
         * about it, which is the honest state -- their day has not been
         * arranged yet, and the person who can tell them when it will be is
         * not a panel.
         *
         * ABSENT IS TREATED AS NOT YET, which is the same rule as
         * `homeSite === undefined` below and for the same reason: a bundle
         * can outlive the server that answered it, and a panel that puts
         * somebody in a car park waits to be told rather than guessing. */
        if (mine.hasAssignedWork !== true) return null;
        /* THREE ANSWERS, NOT TWO, and collapsing them would be a lie.
             a site      -> this is your counter
             null        -> the server says you have none: a floater
             undefined   -> the server did not say, because this phone is
                            holding a bundle from across a deploy. Say
                            NOTHING. Printing "wherever the day needs you"
                            here would tell a driver who has a counter that
                            they have not got one, on the morning they are
                            supposed to drive to it. */
        if (mine.homeSite === undefined) return null;
        if (mine.homeSite === null) {
            return {
                where: 'Wherever the day needs you',
                address: null,
                note: `No fixed counter on ${mine.name}. Dispatch gives you the round.`,
            };
        }
        /* THE ADDRESS TAKES THE NOTE'S LINE RATHER THAN ADDING ONE.
           A counter's name is which pharmacy; the address is where to
           drive, and a driver standing in a car park at ten to twelve
           wants the second one. The line it replaces said "Your counter on
           UH Pharmacy Courier", which the top bar of this very screen
           already says -- so the panel gained the useful half and lost the
           restatement, and did not get taller on a screen where the space
           above the sheet is already spoken for.
           The FLOATER keeps its note, because there is no address to put
           there and "wherever the day needs you" on its own reads like a
           record that failed to load.
           Empty is treated as absent: a site recorded with no street would
           otherwise print a blank line where the address goes. */
        const street = mine.homeSite.fullAddress?.trim() ?? '';
        return {
            where: mine.homeSite.name,
            address: street === '' ? null : street,
            note: street === '' ? `Your counter on ${mine.name}` : null,
        };
    })();
    const navigate = useNavigate();
    const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
    const [devices, setDevices] = useState<EnrolledDevice[] | null>(null);
    const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
    const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

    const [password, setPassword] = useState('');
    const [pin, setPin] = useState('');
    const [pinAgain, setPinAgain] = useState('');
    const [label, setLabel] = useState('');
    const [busy, setBusy] = useState(false);

    const load = useCallback(async () => {
        try {
            /* The device calls are not made for an account that may not use a
               PIN. Asking and ignoring the answer would put two requests
               about a feature they do not have into their browser's network
               log, which is the sort of thing that gets screenshotted into a
               security questionnaire. */
            const [s, d, i] = await Promise.all([
                api<SessionSummary[]>('/api/me/sessions'),
                mayUsePin ? api<EnrolledDevice[]>('/api/devices') : Promise.resolve([]),
                mayUsePin
                    ? api<DeviceIdentity>('/api/login/device')
                    : Promise.resolve({ enrolled: false } as DeviceIdentity),
            ]);
            setSessions(s);
            setDevices(d);
            setIdentity(i);
        } catch (err) {
            setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Failed to load' });
        }
    }, [mayUsePin]);
    useEffect(() => { void load(); }, [load]);

    const revoke = async (url: string, label_: string, endsThisSession = false) => {
        setMsg(null);
        /* ASKED BEFORE THE DELETE, NOT BEFORE THE SIGN-OUT BELOW.
         *
         * Removing THIS phone ends this session, and the sign-out that
         * follows empties the offline queue. By then the DELETE has already
         * happened and the session is gone, so anything queued could no
         * longer be sent whatever the answer -- a question asked at that
         * point offers a choice that no longer exists. */
        if (endsThisSession && !(await confirmSignOut())) return;
        try {
            await api(url, { method: 'DELETE' });
            /* Signing THIS phone out removes its PIN and ends the session it
               is being done from, by design. Reloading the page afterwards
               asks the server who is signed in, gets a 401, and leaves a
               "Not authenticated" banner over a screen still showing the
               phone that was just removed. Somebody reading that cannot tell
               whether it worked. Ending the session properly puts them on the
               sign-in page, which is the honest answer and the one they were
               heading for anyway. */
            if (endsThisSession) {
                await signOut();
                return;
            }
            setMsg({ kind: 'ok', text: label_ });
            await load();
        } catch (err) {
            setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Request failed' });
        }
    };

    const enrol = (e: FormEvent) => {
        e.preventDefault();
        setMsg(null);
        if (pin !== pinAgain) {
            setMsg({ kind: 'error', text: 'The two PINs do not match.' });
            return;
        }
        setBusy(true);
        void (async () => {
            try {
                /* The password again, even though they are signed in: enrolling
                   a phone is what lets four digits stand in for it afterwards,
                   so an unlocked screen must not be enough to do it. */
                await api('/api/devices/enrol', {
                    method: 'POST',
                    json: { username: user?.username, password, pin, label: label.trim() },
                });
                setPassword(''); setPin(''); setPinAgain(''); setLabel('');
                setMsg({ kind: 'ok', text: 'This phone is set up. Next time, your PIN is enough.' });
                await load();
            } catch (err) {
                setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Could not set up this phone' });
            } finally {
                setBusy(false);
            }
        })();
    };

    const thisPhoneEnrolled = identity?.enrolled === true;
    /* Whether any row came back with an address on it. The server decides
       (see /api/me/sessions); this only renders what it was given. */
    const showIp = (sessions ?? []).some((s) => typeof s.ip === 'string' && s.ip !== '');

    const pagedDevices = usePaged(devices ?? []);
    const pagedSessions = usePaged(sessions ?? []);

    const page = (
        <>
            {msg && <div className={`izy-alert ${msg.kind}`} role={msg.kind === 'error' ? 'alert' : 'status'}>{msg.text}</div>}

            <ChangePassword />

            {mayUsePin && (<>
            <div className="izy-card">
                <h2>This phone</h2>
                {identity === null ? <div className="izy-muted">Loading...</div> : thisPhoneEnrolled ? (
                    <p>
                        Set up already. Next time you open the app it will ask for your PIN instead of
                        your password. To change the PIN, sign out this phone below and set it up again.
                    </p>
                ) : (
                    <>
                        <p>
                            Set this phone up once and a four-digit PIN signs you in afterwards. The PIN only
                            works on this phone: it is useless to anybody who does not have it.
                        </p>
                        <p className="izy-muted">
                            Only do this on a phone you keep. If you lose it, tell dispatch and they will cut
                            it off.
                        </p>
                        <form onSubmit={enrol}>
                            <SecretInput
                                label="Your password"
                                autoComplete="current-password"
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                                required
                            />
                            <SecretInput
                                label="Choose a PIN (4 to 6 digits)"
                                inputMode="numeric"
                                pattern="\d{4,6}"
                                autoComplete="new-password"
                                value={pin}
                                onChange={(e) => setPin(e.target.value)}
                                required
                            />
                            <SecretInput
                                label="PIN again"
                                inputMode="numeric"
                                pattern="\d{4,6}"
                                autoComplete="new-password"
                                value={pinAgain}
                                onChange={(e) => setPinAgain(e.target.value)}
                                required
                            />
                            <label className="izy-field">What to call this phone (optional)
                                <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ada's phone" />
                            </label>
                            <button className="izy-btn" type="submit" disabled={busy}>
                                {busy ? 'Setting up' : 'Set up this phone'}
                            </button>
                        </form>
                    </>
                )}
            </div>

            <div className="izy-card">
                <h2>Your phones</h2>
                <p className="izy-muted">
                    Phones set up to sign in with a PIN. Signing one out here removes the PIN and ends
                    whatever is signed in on it.
                </p>
                {devices === null ? <div className="izy-muted">Loading...</div> : devices.length === 0 ? (
                    <div className="izy-muted">No phones are set up yet.</div>
                ) : (
                    <>
                    <table className="izy-table">
                        <thead><tr><th>Phone</th><th>Set up</th><th>Last used</th><th></th></tr></thead>
                        <tbody>
                            {pagedDevices.rows.map((d) => (
                                <tr key={d.id}>
                                    <td>
                                        {d.label} {d.current && <span className="izy-pill">this phone</span>}
                                        {d.revokedAt && <span className="izy-pill">signed out</span>}
                                        <div className="izy-muted">{d.userAgent}</div>
                                    </td>
                                    <td>{fmtWhen(d.createdAt)}</td>
                                    <td>{fmtWhen(d.lastSeenAt)}</td>
                                    <td style={{ textAlign: 'right' }}>
                                        {!d.revokedAt && (
                                            <button
                                                className="izy-btn danger small"
                                                type="button"
                                                onClick={() => { void revoke(`/api/devices/${d.id}`, 'Phone signed out', d.current); }}
                                            >
                                                Sign out
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                        <Pager of={pagedDevices} noun="phones" />
                    </>
                )}
            </div>
            </>)}

            <div className="izy-card">
                <h2>Signed in</h2>
                <p className="izy-muted">
                    {mayUsePin
                        ? 'Every browser or phone where you are signed in right now. Not the same as the list above: a phone can be set up and not signed in, or signed in without being set up.'
                        : 'Every browser where you are signed in right now. Sign out any you do not recognize, then change your password.'}
                </p>
                {sessions === null ? <div className="izy-muted">Loading...</div> : (
                    <>
                    <table className="izy-table">
                        {/* The IP column only when the server sent one, which
                            it does for an administrator and not for the
                            account the row belongs to. Driven by the data
                            rather than by a second copy of the rule here, so
                            the two cannot disagree. */}
                        <thead><tr>
                            <th>Device</th>
                            {showIp && <th>IP</th>}
                            <th>Signed in</th><th>Last seen</th><th></th>
                        </tr></thead>
                        <tbody>
                            {pagedSessions.rows.map((s) => (
                                <tr key={s.id}>
                                    <td>{s.device} {s.current && <span className="izy-pill">this device</span>}</td>
                                    {showIp && <td><code>{s.ip}</code></td>}
                                    <td>{fmtWhen(s.created_at)}</td>
                                    <td>{fmtWhen(s.last_seen_at)}</td>
                                    <td style={{ textAlign: 'right' }}>
                                        {!s.current && (
                                            <button
                                                className="izy-btn danger small"
                                                type="button"
                                                onClick={() => { void revoke(`/api/me/sessions/${s.id}`, 'Device signed out'); }}
                                            >
                                                Sign out
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                        <Pager of={pagedSessions} noun="sessions" />
                    </>
                )}
                <div style={{ marginTop: 12 }}>
                    <button
                        className="izy-btn danger"
                        type="button"
                        disabled={!sessions || sessions.length < 2}
                        onClick={() => { void revoke('/api/me/sessions/others', 'All other devices signed out'); }}
                    >
                        Sign out all other devices
                    </button>
                </div>
            </div>
        </>
    );

    if (courier) {
        return (
            <Screen>
                <Context>
                    {/* "Your account", not "You". The tab is called You
                        because three tabs share a 375px bar; the app's own
                        Profile screen is headed "Your account" and this is
                        the same screen, so it says the same thing. A heading
                        that disagrees with the app is the kind of small
                        difference that makes two products out of one. */}
                    <ScreenHeader
                        title={mayUsePin ? 'Devices and sign-in' : 'Your account'}
                        subtitle={mayUsePin
                            ? 'This phone, your password, and anywhere else you are signed in'
                            : 'Your password, and anywhere else you are signed in'}
                    />
                    {/* WHOSE SESSION THIS IS, first and largest.
                        A phone gets handed between two drivers at a counter,
                        and "am I signed in as me" is the question this tab
                        exists to answer before any of the settings under it
                        matter. The app's Profile screen opens the same way. */}
                    <Panel>
                        <h2 className="izy-lede-kicker">Signed in as</h2>
                        <p className="izy-lede">{user === null ? '' : displayName(user)}</p>
                        {user !== null && handleUnder(user) !== null && (
                            <p className="izy-lede-note">{handleUnder(user)}</p>
                        )}
                    </Panel>
                    {/* WHERE THEY DRIVE FROM, on the screen that answers
                        "who am I signed in as".
                        University Health assigns each driver to one counter
                        and until now the only place that said which was the
                        dispatcher's roster. On 1 November thirty-five people
                        start at once and every one of them needs to know
                        where to be at noon; being told it by a supervisor
                        over the phone is how somebody ends up at the wrong
                        pharmacy. A floater has no home site, which is a real
                        assignment and not a gap, so it says so in words. */}
                    {myPost !== null && (
                        <Panel>
                            <h2 className="izy-lede-kicker">You drive from</h2>
                            <p className="izy-lede">{myPost.where}</p>
                            {myPost.address !== null && (
                                <p className="izy-lede-address">{myPost.address}</p>
                            )}
                            {myPost.note !== null && (
                                <p className="izy-lede-note">{myPost.note}</p>
                            )}
                        </Panel>
                    )}
                    {/* WHAT THEY AGREED TO, and the text to re-read. The
                        terms promise a copy "kept in your profile", and this
                        is the profile. Renders nothing on a contract with no
                        terms published. See app/TermsGate.tsx. */}
                    {drivingCode !== null && <TermsPanel code={drivingCode} />}
                </Context>
                <Sheet>
                    {/* SOMETHING DID NOT MATCH, moved off Today. It is about
                        what the courier saw rather than about a stop, and
                        Today is the stops.

                        Only for somebody who actually drives one contract.
                        The route is project-scoped and this page is not, so
                        with no courier membership -- or with two -- there is
                        no single code to send them to, and a link that
                        guesses is worse than one that is not offered. The
                        same rule as myPost above. */}
                    {drivingCode !== null && (
                        <CardLink
                            to={`/projects/${drivingCode}/discrepancies`}
                            title="Something did not match"
                            Icon={FlagIcon}
                            tone="quiet"
                            compact
                            detail="Wrong name, wrong count, nobody in"
                        />
                    )}
                    {page}
                    {/* The app's You tab ends with this and so does ours.
                        The top bar carries one too, but it is a small pill
                        in a corner and this is where somebody goes looking. */}
                    <CardButton
                        title="Sign out"
                        tone="calmDanger"
                        compact
                        detail="Ends this session on this phone"
                        onClick={() => {
                            void (async () => {
                                /* Signing out empties the offline queue, and
                                   this is the last point at which that can be
                                   stopped. See lib/outbox.ts. */
                                if (!(await confirmSignOut())) return;
                                await signOut();
                                navigate('/', { replace: true });
                            })();
                        }}
                    />
                </Sheet>
            </Screen>
        );
    }

    return (
        <>
            <h1>{mayUsePin ? 'Devices and sign-in' : 'Your account'}</h1>
            <p className="izy-sub">
                {mayUsePin
                    ? 'Set up this phone so a PIN signs you in, see which phones are set up, and sign out anywhere you do not recognize.'
                    : 'Change your password, and sign out anywhere you do not recognize.'}
            </p>
            {page}
        </>
    );
}

/* ───────────────────────────────────────────── changing your own password
 *
 * There was no way to. The only endpoint that could change a password was
 * the admin one, so every rotation went through Izy: an administrator set a
 * University Health user's credential and then told them what it was. For an
 * account that reaches patient data under a business associate agreement
 * that is the wrong shape; a credential should be known to the person using
 * it and to nobody else.
 *
 * Here rather than on a page of its own, because this page is already the
 * one about your own account and sign-in, and the thing most likely to make
 * somebody change a password is reading the list of sessions below it and
 * not recognising one.
 */
/**
 * Changing your own password.
 *
 * ONE MODE, VOLUNTARY. There was a second, `required`, for an account whose
 * password an administrator had chosen: the server refused everything until
 * it was replaced, Layout redirected here, and this card had to explain why
 * somebody had arrived somewhere they did not ask for. That rule is gone
 * (drizzle/0050) and with it the only way to reach this card without meaning
 * to, so the card no longer apologises for itself.
 *
 * A pharmacy that has forgotten its password does not come here at all --
 * they ring their own contract manager, who can set a new one from the
 * Pharmacy logins page (pages/PortalLogins.tsx).
 */
function ChangePassword() {
    const [current, setCurrent] = useState('');
    const [next, setNext] = useState('');
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setNote(null);
        try {
            const res = await api<{ revokedSessions: number }>('/api/me/password', {
                method: 'POST', json: { currentPassword: current, password: next },
            });
            setCurrent('');
            setNext('');
            /* Say what it did to the other devices. A change made because
               somebody thinks their password is known is only reassuring if
               the reader can see that the other sessions went. */
            setNote({
                kind: 'ok',
                text: res.revokedSessions === 0
                    ? 'Password changed. You were not signed in anywhere else.'
                    : `Password changed, and ${res.revokedSessions} other ${res.revokedSessions === 1 ? 'session was' : 'sessions were'} signed out.`,
            });
        } catch (err) {
            setNote({
                kind: 'error',
                text: err instanceof ApiError ? err.message : 'Could not change your password',
            });
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="izy-card">
            <h2>Your password</h2>
            <p className="izy-sub">
                Changing it signs you out everywhere else, which is usually the point. This browser stays
                signed in.
            </p>
            {note && (
                <div className={`izy-alert ${note.kind}`} role={note.kind === 'error' ? 'alert' : 'status'}>
                    {note.text}
                </div>
            )}
            <form className="izy-row" onSubmit={(e) => { void submit(e); }}>
                <SecretInput
                    label="Current password"
                    autoComplete="current-password"
                    value={current}
                    onChange={(e) => setCurrent(e.target.value)}
                    required
                />
                <SecretInput
                    label="New password"
                    autoComplete="new-password"
                    value={next}
                    onChange={(e) => setNext(e.target.value)}
                    required
                    minLength={8}
                />
                <button className="izy-btn" type="submit" disabled={busy || !current || !next}>
                    {busy ? 'Changing...' : 'Change password'}
                </button>
            </form>
        </div>
    );
}
