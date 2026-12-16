/* The stop, on a courier's phone.
 *
 * One decision at a time. Arrive is its own tap because the arrival time is
 * what the deadline is measured against, and burying it inside the outcome
 * would lose it whenever a courier is quick. After that there are exactly
 * three ways a stop can end, and the screen offers only the ones the contract
 * allows for this package.
 *
 * Doorstep is hidden, not disabled-with-a-warning, when any package needs a
 * signature. A control a courier can see is a control a courier will try, and
 * arguing with a phone at somebody's front door is not a good use of the two
 * hours the delivery has.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../../lib/api';
import { clockFor, instantIn } from '../../lib/when';
import { useAuth, useProjectTimezone } from '../../app/auth';
import { Loading } from '../../app/Loading';
import { sendOrQueue, pendingActionsFor, subscribe, type QueuedPhoto } from '../../lib/outbox';
import { PHOTO_ACCEPT, photoProblem, photoType } from '../../lib/photos';
import { CardButton, CardLink, Chip, Context, Panel, Screen, ScreenHeader, Sheet } from '../../app/Glass';
import { NavigateIcon, PhoneIcon, PinIcon, RouteIcon } from '../../app/Icons';

interface Package {
    id: number; description: string; quantity: number;
    signatureRequired: boolean; outcome: string;
}

interface OrderDetail {
    id: number;
    recipientName: string;
    recipientPhone: string;
    address: string;
    city: string;
    zip: string;
    status: string;
    serviceType: string;
    dueAt: string | null;
    arrivedAt: string | null;
    deliveryNotes: string;
    signatureRequired: boolean;
    /** Ticket 7.13: this handover needs both parties to sign. */
    controlled?: boolean;
    /** The pharmacy stamped this one: no identification, no delivery. The
     *  server refuses it outright, so the screen has to offer the camera. */
    idRequired?: boolean;
    /* ── WHAT THE OUTCOME NO LONGER WAITED FOR (16 December 2026).
     *
     * Both are '' on a stop whose outcome was recorded by a tap and whose
     * paperwork has not been filled in yet. They are the whole basis of the
     * chase below: without reading them back, a driver who left the form
     * and came back would see a finished stop with nothing to say that
     * anything is missing. */
    receivedBy?: string;
    failureReason?: string;
    /* WHY NOBODY SIGNED, and the only thing that tells a doorstep drop from
       a handover nobody has named: both leave `receivedBy` empty. Without
       it the chase below nags for the name of a person who, on a stop left
       at the door, does not exist. */
    noSignatureReason?: string;
    packages: Package[];
}

/** Addendum 1's own list of what a dry run covers, in its own terms. */
const DRY_RUN_REASONS: Array<{ code: string; label: string }> = [
    { code: 'recipient_not_located', label: 'Could not find the recipient' },
    { code: 'incorrect_address', label: 'Address is wrong' },
    { code: 'no_access', label: 'Could not get access' },
    { code: 'incomplete_shipment', label: 'Shipment incomplete or wrong' },
    { code: 'refused', label: 'Recipient refused it' },
    { code: 'other', label: 'Something else' },
];

async function currentPosition(): Promise<{ lat: number; lng: number } | null> {
    if (!navigator.geolocation) return null;
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 8000);
        navigator.geolocation.getCurrentPosition(
            (pos) => { clearTimeout(timer); resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }); },
            () => { clearTimeout(timer); resolve(null); },
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 30_000 },
        );
    });
}

/** What the file service accepts. A phone that offers anything else is
 *  told so before the courier waits on an upload that cannot succeed. */
/* PHOTO_TYPES and MAX_PHOTO_BYTES moved to lib/photos.ts, along with the
   rule that decides a camera's content type rather than trusting it. */

/** What a queued entry is called when the courier reads the list back. */
const LABELS: Record<string, string> = {
    arrive: 'Arrival', deliver: 'Delivery', doorstep: 'Doorstep delivery', attempt: 'Attempt',
};

/** The three endings a stop can have.
 *
 *  An arrival is deliberately not one of them. It is the clock starting,
 *  and a stop that has arrived still needs its outcome recorded -- which
 *  is exactly the distinction that was missing when one flag covered both.
 */
const OUTCOMES = ['deliver', 'doorstep', 'attempt'];

/** How long the confirmation stays on screen before the driver is put back
 *  on their list. Long enough to read four words, short enough that nobody
 *  waits for it. */
const BACK_TO_LIST_MS = 1_500;

type Choice = null | 'deliver' | 'doorstep' | 'attempt';

export function Stop() {
    const { code = '', orderId = '' } = useParams();
    const navigate = useNavigate();
    const locationKey = useLocation().key;
    const base = `/api/projects/${code}/uh/orders/${orderId}`;
    /* The deadline this stop is measured against is a wall-clock time in the
       project's zone, so it is shown in that zone and not the phone's. */
    const zone = useProjectTimezone(code);
    const clock = clockFor(zone);

    /* ── FILING SOMETHING THAT HAPPENED DAYS AGO ──────────────────────────
     *
     * Dispatch and site managers record stops on a courier's behalf -- a
     * phone that died, a backlog nobody had time to enter. Without this the
     * server stamps the moment the form was submitted, so Monday's round
     * reads as completed on Thursday: every one of those stops is then
     * hours late on a report University Health are sent, and the daily
     * figures for both days are wrong.
     *
     * STAFF ONLY, AND NOT BECAUSE A COURIER CANNOT BE TRUSTED. A courier is
     * at the door when they press the button, so the time is already right
     * and a box asking them to confirm it is a box to get wrong in the rain.
     * It also must never become a way to make a late delivery look on time,
     * and the people who can reach it are the ones whose own work it is not.
     *
     * Empty means now, which is what nearly every use of this screen wants.
     * The server refuses a future time whatever is typed here. */
    const { projects } = useAuth();
    const projectRole = projects.find((p) => p.code === code)?.role ?? '';
    const canBackdate = projectRole === 'admin' || projectRole === 'lead';
    const [happenedAt, setHappenedAt] = useState('');
    const backdated = canBackdate && happenedAt !== '' ? instantIn(zone, happenedAt) : null;

    const [order, setOrder] = useState<OrderDetail | null>(null);
    const [filesAvailable, setFilesAvailable] = useState<boolean | null>(null);
    /* Amending a stop that already has an outcome: which photograph is
       being replaced, and the file picked for it. Null when the driver has
       not asked to replace anything, which is nearly always. */
    const [amend, setAmend] = useState<'courier_form' | 'patient_id' | 'stamped_receipt' | 'exception' | null>(null);
    const [amendPhoto, setAmendPhoto] = useState<File | null>(null);
    /* WHO TOOK IT, when this photograph is the delivery rather than a
       correction. Empty on every other amendment, and the field is not
       shown for them. See theHandover below. */
    const [amendName, setAmendName] = useState('');
    /* ADDENDUM 2 CLAUSE 4. University Health forbid leaving a package
       anywhere unattended, and a delivery is not complete until a person has
       received it. The server refuses the doorstep endpoint outright; without
       this the screen would still offer the button, and a courier would
       photograph a porch, type a reason, submit, and be told no. Null while
       it loads, and the button stays hidden until the answer arrives: better
       a control that appears a moment late than one that cannot work. */
    const [handoverOnly, setHandoverOnly] = useState<boolean | null>(null);
    /* THE DRIVER IS BACK AT THE DOOR, on a stop they already wrote off.
     *
     * Until 19 November tapping "Handed over" built a SECOND delivery and
     * sent them to it, and the stop they were standing on stayed failed for
     * ever. On 18 November that produced three orders for one package --
     * the failed original and two complete duplicates -- because the button
     * was tapped twice and the server's guard against the second one had a
     * hole in it.
     *
     * The same package went to the same door twice and arrived the second
     * time, so there is one delivery and this is the screen for it. The
     * order is still `failed` while they fill the form in -- it is not a
     * delivery until it is proved -- which means `closed` below has to know
     * the difference between a stop that is finished and a stop somebody
     * has come back to. */
    const [reopened, setReopened] = useState(false);
    const [params, setParams] = useSearchParams();
    const [choice, setChoice] = useState<Choice>(null);
    /* ── THE OUTCOME IS RECORDED AND THE FORM IS STILL UP (16 Dec 2026).
     *
     * "Handed over" and "Could not deliver" record the stop on the tap,
     * because that is the moment the driver knows what happened and the
     * moment they wanted it written down. The name, the reason and the
     * photographs follow on the same screen, through /proof.
     *
     * A SEPARATE FLAG FROM `choice`, and not a fourth Choice, because the
     * two answer different questions: `choice` is which form is open, this
     * is whether that form is still deciding the outcome or merely filling
     * it in. `closed` and both submit handlers read it, and folding it into
     * `choice` would have each of them testing a string for a meaning it
     * does not carry. */
    const [collecting, setCollecting] = useState<null | 'deliver' | 'attempt'>(null);
    const [signedName, setSignedName] = useState('');
    /* The courier's own mark, on a controlled drug (7.13). This form is the
       one dispatch uses when a phone has died, so whoever is signed in here
       is the person attesting; the server takes the printed name from their
       session rather than from this page. */
    const [noSignatureReason, setNoSignatureReason] = useState('');
    const [photo, setPhoto] = useState<File | null>(null);
    const photoInput = useRef<HTMLInputElement>(null);
    /* THE SIGNATURE MOVED ONTO PAPER, and then off the screen entirely.
       The pharmacy's own form is signed at the door and photographed, and
       that photograph is now the only proof a delivery can carry: no pad,
       no generated mark, no typed reason in place of one.
       Identification is its own photograph and only where the form was
       stamped. Both ride in the outbox with the delivery, so a courier with
       no signal records the handover and the evidence together. */
    const [formPhoto, setFormPhoto] = useState<File | null>(null);
    const [idPhoto, setIdPhoto] = useState<File | null>(null);
    /* The stamped receipt that travels with a controlled item. Its own
       photograph, not a second use of the form slot: see FILE_KINDS. */
    const [receiptPhoto, setReceiptPhoto] = useState<File | null>(null);
    /* ───────── THE PICTURE ON A STOP THAT COULD NOT BE COMPLETED
     *
     * "Handed over" has had a photograph slot since the signature came off
     * glass. "Could not deliver" had none, and that is the whole of what
     * drivers were reporting when they said there was nowhere to upload:
     * not a missing screen somewhere else, a missing field on the form in
     * front of them.
     *
     * Its own state, like every other photograph on this screen, for the
     * reason stated under `reasons` below: two forms sharing one box means
     * picking a file on one silently fills the other. */
    const [attemptPhoto, setAttemptPhoto] = useState<File | null>(null);
    /* Its own, not the doorstep branch's: two forms sharing one box means
       typing in one silently fills the other. */
    const [reasons, setReasons] = useState<Record<number, { code: string; note: string }>>({});
    const [busy, setBusy] = useState(false);
    /* TWO QUESTIONS, NOT ONE. See the note on pendingActionsFor in
       lib/outbox.ts: these were a single `queuedHere` flag, and an arrival
       waiting in the queue therefore took the outcome form off the screen
       as well as the arrival button. */
    const [arrivalQueued, setArrivalQueued] = useState(false);
    const [outcomeQueued, setOutcomeQueued] = useState(false);
    /* Set when an OUTCOME has been recorded from this screen, which is the
       moment the driver is finished here and wants their list back. */
    const [finished, setFinished] = useState(false);
    const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string; details?: string[] } | null>(null);

    const load = useCallback(async () => {
        try { setOrder(await api<OrderDetail>(base)); } catch (err) {
            setMsg({ kind: 'error', text: err instanceof ApiError ? err.message : 'Cannot reach dispatch.' });
        }
    }, [base]);
    useEffect(() => { void load(); }, [load]);

    /* ?handover=1 OPENS STRAIGHT ON THE HANDOVER FORM.
     *
     * One caller: a driver who got back to a door and tapped Handed over
     * on the stop they came from. Making them tap it again on the
     * delivery that tap created is a step that asks nothing.
     *
     * AN EFFECT, NOT A useState INITIALISER, which is where this was
     * first written and did nothing. Both stops are the same route, so
     * React Router keeps the component mounted across the navigation and
     * an initialiser never runs a second time: the URL said handover=1
     * and the screen showed the menu anyway.
     *
     * THE PARAMETER IS DROPPED ONCE IT HAS BEEN USED, with replace so it
     * leaves no history entry. Otherwise Back out of the form reads the
     * flag again and puts them right back in it, which is a screen with
     * no way out of itself. */
    useEffect(() => {
        if (params.get('handover') !== '1') return;
        setChoice('deliver');
        /* And on a stop that is still failed, open it: the flag arrives by
           URL from a driver who tapped Handed over, which is now the same
           stop rather than a new one. */
        setReopened(true);
        setParams(new URLSearchParams(), { replace: true });
    }, [params, setParams]);
    /* EACH OF THESE THREE GUARDS AGAINST RESOLVING AFTER UNMOUNT, and that
       is a fix rather than a precaution: the first one was setting state into
       a torn-down React and taking the whole web suite's exit code with it.
       An unhandled rejection reading "window is not defined" out of
       dispatchSetState, intermittent, and attributed to this file while
       nothing in this file looked wrong -- a courier leaving a stop before
       the outbox lookup resolves is the same race in the field, where it is
       a console error nobody sees.

       The idiom is the `live` flag used in app/src/App.tsx. Not AbortSignal:
       pendingFor reads IndexedDB and does not take one, so the cheap thing
       that covers all three is to stop writing rather than to stop asking. */
    /* A stop whose outcome is queued must not offer the outcome again: the
       courier would record it twice and see two entries waiting. An arrival
       is a different matter -- it hides the arrival button and NOTHING
       else, because a stop that has arrived still has to be recorded.
     *
     * SUBSCRIBED, not read once on mount. The queue empties while this
     * screen is open, and a refusal takes an entry out of it; asking only
     * at mount left the button hidden on a stop whose arrival had in fact
     * been rejected, with nothing to tell the driver why. */
    useEffect(() => {
        let live = true;
        let had = false;
        const refresh = () => {
            void pendingActionsFor(Number(orderId)).then((actions) => {
                if (!live) return;
                setArrivalQueued(actions.includes('arrive'));
                setOutcomeQueued(actions.some((a) => OUTCOMES.includes(a)));
                /* The queue for this stop has just emptied, so dispatch now
                   knows what only this phone knew. Re-read the stop, or the
                   arrival button reappears on a stop that has arrived --
                   `arrivedAt` is still null in the copy loaded before the
                   queue drained, and the driver taps it a second time. */
                if (had && actions.length === 0) void load();
                had = actions.length > 0;
            });
        };
        refresh();
        const off = subscribe(refresh);
        return () => { live = false; off(); };
    }, [orderId, load]);

    /* BACK TO THE LIST, BECAUSE THE WORK HERE IS DONE.
     *
     * A driver who records an outcome is finished with this stop and wants
     * the next one. Leaving them on a page whose every control has just
     * disappeared is what "I got stuck" meant. navigate(-1) rather than a
     * link to the run: it returns them to the list they were reading, on
     * the day they had chosen, at the place they had scrolled to.
     *
     * `location.key` is 'default' only on a first entry with no history
     * behind it -- a refresh, or a link opened cold -- and there is nothing
     * to go back TO in that case, so the run is the fallback. */
    useEffect(() => {
        if (!finished) return undefined;
        const timer = setTimeout(() => {
            if (locationKey === 'default') navigate(`/projects/${code}/my-run`);
            else navigate(-1);
        }, BACK_TO_LIST_MS);
        return () => { clearTimeout(timer); };
    }, [finished, navigate, code, locationKey]);
    useEffect(() => {
        let live = true;
        api<{ available: boolean }>(`/api/projects/${code}/uh/files/status/check`)
            .then((s) => { if (live) setFilesAvailable(s.available); })
            .catch(() => { if (live) setFilesAvailable(false); });
        return () => { live = false; };
    }, [code]);
    useEffect(() => {
        let live = true;
        /* Fails closed. If this cannot be read, assume the stricter contract:
           refusing a doorstep that was allowed is a phone call, and recording
           one that was forbidden is a breach. */
        api<{ settings: { delivery?: { personalHandoverOnly?: boolean } } }>(`/api/projects/${code}/settings`)
            .then((r) => { if (live) setHandoverOnly(r.settings.delivery?.personalHandoverOnly !== false); })
            .catch(() => { if (live) setHandoverOnly(true); });
        return () => { live = false; };
    }, [code]);

    if (order === null) {
        return msg
            ? (<><h1>Stop</h1><div className="izy-alert error" role="alert">{msg.text}</div></>)
            : <div className="izy-card"><Loading label="Loading the stop" /></div>;
    }

    const needsSignature = order.signatureRequired || order.packages.some((p) => p.signatureRequired);
    /* A reopened stop is not closed, even though it is still failed: the
       driver is standing at the door with the form in front of them. It
       closes again by itself the moment the delivery lands, because then
       the status is `delivered` and this is false on its own. */
    /* `collecting` joins `reopened` here for the same reason: the status
       says the stop is finished and the driver is still working on it. */
    const closed = ['delivered', 'failed', 'cancelled'].includes(order.status)
        && !(reopened && order.status === 'failed')
        && collecting === null;
    /* ── WHAT IS STILL MISSING, AND THE WHOLE OF THE CHASE.
     *
     * The gates that used to hold the status back were removed on 15 and 16
     * December; this is what replaced them. A stop recorded by a tap and
     * left bare says so, every time the driver opens it, until it is
     * filled in -- and on a dry run it says why it matters, because a dry
     * run with no reason is a billed line that appears under no heading in
     * University Health's own failure report. */
    /* A DOORSTEP DROP IS NOT AN UNNAMED HANDOVER, and conflating them was a
       live defect for the few hours between the two changes: /doorstep
       writes `received_by = ''` deliberately -- nobody took it -- so the
       first version of this chase nagged every doorstep delivery ever
       recorded for the name of a person who does not exist. The reason is
       what tells them apart, and every doorstep row written before today
       has one, because it was compulsory until today. */
    const explained = (order.noSignatureReason ?? '') !== '';
    const missing = order.status === 'delivered' && (order.receivedBy ?? '') === '' && !explained
        ? 'Nobody is recorded as having taken this. Add the name.'
        : order.status === 'failed' && (order.failureReason ?? '') === ''
            ? 'No reason is recorded for this dry run. It is billed either way, so add one.'
            : '';
    /* Cancelled is not amendable: it was called off before anybody had the
       package, so there is no photograph of a handover to improve and no
       door to have gone back to. The server refuses both routes for it. */
    const amendable = order.status === 'delivered' || order.status === 'failed';

    /**
     * Record what happened.
     *
     * Through the outbox, never straight at fetch. A courier standing in a
     * stairwell has still made the delivery, and being told to "check your
     * signal and try again" would mean doing it again later from memory, or
     * not at all.
     */
    /* Returns whether it went. The tap-then-collect handlers below need to
       know: opening the form after a refused delivery would put a driver in
       front of a name field for a handover that was never recorded. */
    async function post(
        path: string, body: Record<string, unknown>, ok: string,
        photo?: File, photos?: QueuedPhoto[],
        /* `stay` keeps the form on screen and, more importantly, keeps
           `finished` off: `finished` starts the 1.5-second timer that
           navigates back to the run, which on a tap-recorded outcome would
           take the driver away from the form before they could fill it. */
        opts?: { stay?: boolean },
    ): Promise<boolean> {
        setBusy(true);
        setMsg(null);
        const position = await currentPosition();
        try {
            const result = await sendOrQueue({
                url: `${base}/${path}`,
                /* `at` last, so an explicit time always wins over anything a
                   caller happened to put in the body. Absent when the box is
                   empty, which leaves the server stamping now exactly as it
                   did before this existed. */
                body: { ...body, ...(position ?? {}), ...(backdated ? { at: backdated.toISOString() } : {}) },
                label: `${LABELS[path] ?? path} for ${order!.recipientName}`,
                orderId: order!.id,
                ...(photo ? { photo: { blob: photo, contentType: photoType(photo) ?? "image/jpeg", kind: 'doorstep', bodyKey: 'fileId' } } : {}),
                ...(photos?.length ? { photos } : {}),
            });
            if (result.sent) {
                setMsg({ kind: 'ok', text: ok });
            } else {
                /* Truthful either way. A doorstep delivery always goes
                   through the queue, because the photo has to reach the bucket
                   before the event does, so "waiting for signal" would be a
                   lie when the phone has five bars. */
                /* WORDED AS DONE WHEN IT IS GOING THROUGH, AND HONESTLY
                   WHEN IT IS NOT.
                 *
                 * "Saved on this phone and sending now" was accurate and
                 * read as a warning: two clauses, one of them about the
                 * phone, in a yellow box. Drivers took it to mean dispatch
                 * had not got it and recorded the stop again. With a signal
                 * the queue sends it in well under a second and there is
                 * genuinely nothing left for the driver to do, so it says
                 * so. Changed 16 November on instruction.
                 *
                 * No signal is a different fact and still gets said: the
                 * driver needs to know it is riding on this phone until
                 * they are back in the open. */
                setMsg({
                    kind: navigator.onLine === false ? 'warn' : 'ok',
                    text: navigator.onLine === false
                        ? 'Saved on this phone. It will be sent as soon as you have signal.'
                        : 'Order status sent to dispatch.',
                });
            }
            if (path === 'arrive') setArrivalQueued(true);
            const stay = opts?.stay === true;
            if (OUTCOMES.includes(path)) {
                setOutcomeQueued(true);
                if (!stay) setFinished(true);
            }
            if (!stay) {
                setChoice(null);
                setSignedName('');
                setPhoto(null);
                setAttemptPhoto(null);
                setNoSignatureReason('');
            }
            await load();
            return true;
        } catch (err) {
            /* ANY error with something to say, not only an ApiError. The file
               service's refusals are plain Errors carrying the server's own
               words -- putPhoto goes to some trouble to keep them -- and this
               line dropped every one of them on the floor in favour of "That
               did not save. Try again.", which is the sentence a driver
               reported on 3 November after a photograph would not upload.
               Same mistake as the one putPhoto's own comment describes, one
               layer up. */
            const said = err instanceof Error ? err.message.trim() : '';
            setMsg(err instanceof ApiError
                ? { kind: 'error', text: err.message, details: err.details }
                : { kind: 'error', text: said === '' ? 'That did not save. Try again.' : said });
            return false;
        } finally {
            setBusy(false);
        }
    }

    /* ── THE TAP IS THE RECORD.
     *
     * Asked for on 16 December, after a driver tapped "Handed over", filled
     * nothing in, and found the stop still saying it had not been
     * delivered. The outcome goes down first and bare -- no name, no
     * reason, no photograph -- and the form that used to decide it now
     * fills it in.
     *
     * THE DRY RUN SENDS EVERY PACKAGE WITH A BLANK CODE rather than an
     * empty list: the server needs to know which items the door failed for,
     * and that is all of them until somebody says otherwise. The blank is
     * stored as a blank. See the reasonCode schema in stop.ts, and the
     * price of leaving it blank on `attempted` in lifecycle.ts. */
    /* ── NOT "LEFT AT THE DOOR", and that is deliberate rather than
     * unfinished. Its photograph and its reason are the entire evidence
     * that outcome has -- there is no person, no name and no signature --
     * so they still travel with it. Addendum 2 clause 4 forbids leaving a
     * package unattended anyway, the server refuses the route outright on
     * this contract and the button is not shown, so no driver is held up
     * by the difference. See the Doorstep schema in stop.ts. */
    const recordThenCollect = async (what: 'deliver' | 'attempt') => {
        const body = what === 'deliver'
            ? {}
            : { packages: order!.packages.map((pkg) => ({ packageId: pkg.id, reasonCode: '', note: '' })) };
        const ok = what === 'deliver'
            ? 'Recorded as delivered. Now say who took it.'
            : 'Recorded as not delivered. Now say why.';
        if (await post(what, body, ok, undefined, undefined, { stay: true })) {
            setChoice(what);
            setCollecting(what);
        }
    };

    /* The second half of the same tap: what the form collects afterwards.
       Sets `finished` itself, which /proof cannot do on its own -- it is
       not an outcome and OUTCOMES is what starts that timer. */
    const sendProof = async (body: Record<string, unknown>, photos: QueuedPhoto[]) => {
        /* THE SAME CLOSING SENTENCE THE OUTCOME USED TO GIVE. The driver's
           question at this point is "can I walk away", and it has had the
           same answer on this screen since November. A new wording for the
           same moment is a thing to read twice. */
        if (await post('proof', body, 'Successful. Proceed to your next stop.', undefined, photos)) {
            setCollecting(null);
            setFinished(true);
        }
    };

    const deliver = (e: FormEvent) => {
        e.preventDefault();
        /* NOTHING IS CHECKED HERE ANY MORE. This refused an ID Required
           delivery with no identification photograph, matching a server
           refusal that is also gone as of 15 December. The reasoning it
           carried was sound and is the reason the change was worth writing
           down: a courier who only learns at the door that they needed a
           photograph has already handed the packages over. That argument
           now runs the other way -- the packages are over the threshold
           either way, and the only question left is whether the record says
           so. */
        /* ─────────────────────────────────────────────────────────────────
         * THE PHOTOGRAPHS GO THROUGH THE QUEUE, NOT AHEAD OF IT.
         *
         * They used to be uploaded here, before the delivery was sent, and a
         * failure recorded nothing. Once the photograph became compulsory on
         * every delivery that made a courier with no signal unable to record
         * one at all -- in a system whose whole offline promise is "keep
         * working, nothing is lost", and whose own install sheet says so.
         *
         * The outbox already knew how to put a picture in the bucket and
         * drop the file id into the body before sending; it just had to be
         * handed both of them. Offline, the delivery and its evidence wait
         * together and go up in order when the signal returns. ────────── */
        const photos: QueuedPhoto[] = [];
        if (formPhoto !== null) {
            photos.push({ blob: formPhoto, contentType: photoType(formPhoto) ?? "image/jpeg", kind: 'courier_form', bodyKey: 'courierFormFileId' });
        }
        if (idPhoto !== null) {
            photos.push({ blob: idPhoto, contentType: photoType(idPhoto) ?? "image/jpeg", kind: 'patient_id', bodyKey: 'patientIdFileId' });
        }
        if (receiptPhoto !== null) {
            photos.push({ blob: receiptPhoto, contentType: photoType(receiptPhoto) ?? "image/jpeg", kind: 'stamped_receipt', bodyKey: 'stampedReceiptFileId' });
        }
        /* WHAT TO DO NEXT, not what just happened. "Delivered and
           recorded" describes our filing; the driver is standing at a
           door wanting to know whether they can walk away. */
        /* ── THE OUTCOME IS ALREADY DOWN, so this sends what followed it.
         *
         * The same fields, the same photographs, the same trip through the
         * outbox -- a different endpoint, because recording the handover a
         * second time would put two deliveries on the custody chain for one
         * doorstep. /proof fills blanks and moves no status. */
        if (collecting === 'deliver') {
            const name = signedName.trim();
            if (name === '' && photos.length === 0) {
                setMsg({ kind: 'warn', text: 'Type who took it, or add the photo, before saving.' });
                return;
            }
            void sendProof(name === '' ? {} : { signedName: name }, photos);
            return;
        }
        void post('deliver', { signedName: signedName.trim() }, 'Successful. Proceed to your next stop.', undefined, photos);
    };

    const doorstep = (e: FormEvent) => {
        e.preventDefault();
        if (!photo) return;
        /* The photo travels with the event rather than being uploaded first.
           The queue puts it in the bucket and only then sends the delivery, so
           a doorstep drop is never claimed without the photo behind it, on a
           signal or off one. */
        void post('doorstep', { noSignatureReason: noSignatureReason.trim() }, 'Successful. Proceed to your next stop.', photo);
    };

    const attempt = (e: FormEvent) => {
        e.preventDefault();
        const packages = order.packages
            .filter((p) => reasons[p.id]?.code)
            .map((p) => ({ packageId: p.id, reasonCode: reasons[p.id]!.code, note: reasons[p.id]!.note ?? '' }));
        /* THROUGH THE QUEUE WITH THE ATTEMPT, not uploaded ahead of it --
           the same argument as the delivery above, and it bites harder
           here. A dry run happens at a door nobody answered, which is
           disproportionately a basement, a gated yard, a building with no
           signal. Uploading first would mean the one stop most likely to
           need the picture is the one least able to send it, and a failure
           would record nothing at all. Offline, the attempt and its
           photograph wait together and go up in order. */
        const photos: QueuedPhoto[] = [];
        if (attemptPhoto !== null) {
            photos.push({
                blob: attemptPhoto,
                contentType: photoType(attemptPhoto) ?? 'image/jpeg',
                kind: 'exception',
                bodyKey: 'exceptionFileId',
            });
        }
        /* Same as the handover above. `packages` is already filtered to the
           items a reason was chosen for, which is exactly what /proof wants:
           it fills blanks and refuses to overwrite a code already given. */
        if (collecting === 'attempt') {
            if (packages.length === 0 && photos.length === 0) {
                setMsg({ kind: 'warn', text: 'Choose a reason, or add the photo, before saving.' });
                return;
            }
            void sendProof(packages.length === 0 ? {} : { packages }, photos);
            return;
        }
        void post('attempt', { packages }, 'Successful. Proceed to your next stop.', undefined, photos);
    };

    /* ─────────────── A STOP THAT ALREADY HAS AN OUTCOME (4 November)
     *
     * Until now this screen said "Finished" and offered a link back to the
     * round, and the run list did not even link to a finished stop. Two
     * things happen on the road often enough that the gate cost more than
     * it protected.
     *
     * THE PHOTOGRAPH WAS NO GOOD. The handover happened and the record of
     * it is right; the form came out blurred or a thumb covered the
     * signature. A better one is appended -- the proof of delivery takes
     * the newest of each kind -- and nothing about the outcome moves.
     *
     * THE DOOR OPENED AFTER ALL. A dry run at 15:40, the patient rings the
     * pharmacy back, the driver is there again at 16:25. The only way
     * through that was a phone call to somebody holding the admin role, so
     * the delivery that really happened went unrecorded or got recorded as
     * a fiction on another stop.
     *
     * THE SERVER HAS HAD BOTH SINCE 4 NOVEMBER and the Expo app has had
     * the buttons. Nobody was reaching them: the drivers are on the web.
     */
    /* ── THIS UPLOAD IS THE DELIVERY ────────────────────────────────────
     *
     * Asked for on 11 December 2026. The server gained this the same day:
     * a signed form arriving on a stop the courier wrote off records the
     * handover, so the stop stops saying "not delivered" over a picture of
     * a signature. 82 failed stops between 1 November and 10 December
     * carried such a form and stayed failed.
     *
     * THE SCREEN IS THE HALF THAT MATTERS. The transition from failed to
     * delivered has existed since 19 November and the Expo app has had the
     * buttons since 4 November -- and the drivers are on the web, so
     * neither reached anybody. A server route nothing calls is the same
     * shape of nothing. This asks for the name right where the photograph
     * is chosen, which is the only moment the courier is still at the door
     * and knows it.
     *
     * A NAME IS WHAT MAKES IT A DELIVERY. Scope 1.2.8 wants the receiving
     * personnel's printed name, so without one the upload stays what it
     * was: a photograph filed against a stop that is still failed. The
     * field is optional for exactly that reason -- a courier correcting a
     * blurred picture on a stop that really did fail must not be made to
     * type a name for a handover that never happened. */
    const theHandover = order.status === 'failed' && amend === 'courier_form';
    const recording = theHandover && amendName.trim() !== '';

    const sendEvidence = (e: FormEvent) => {
        e.preventDefault();
        if (amend === null || amendPhoto === null) return;
        void post(
            'evidence',
            { kind: amend, ...(recording ? { signedName: amendName.trim() } : {}) },
            /* NOT "proceed to your next stop": this one is an old
               delivery being tidied up, and there is no next stop on a
               day that finished last week. */
            /* NOT WORDED FOR THE HANDOVER CASE, because this string is
               unreachable here: an upload carries a photograph, and
               outbox.ts queues every post that does (the picture must
               reach the bucket before the event), so `sent` is never true
               and the queued confirmation is shown instead. The driver
               learns the outcome from the button they pressed and from the
               heading, which becomes "Delivered" when the order reloads. */
            'Successful. The photo is on the delivery.',
            undefined,
            [{
                blob: amendPhoto,
                contentType: photoType(amendPhoto) ?? 'image/jpeg',
                kind: amend,
                bodyKey: 'fileId',
            }],
        ).then(() => { setAmend(null); setAmendPhoto(null); });
    };

    /* NOT THROUGH post(), which queues. A queued reopen is a reopen the
       driver cannot see the answer to, and the answers that matter are the
       refusals -- these packages went back to the pharmacy, dispatch already
       sent this out again -- which a driver should read standing there
       rather than three streets later. The photograph amendment above does
       queue, because appending a picture twice is harmless and losing it to
       a basement is not. */
    const redeliver = async () => {
        setBusy(true);
        setMsg(null);
        try {
            const made = await api<{ id: number }>(`${base}/redeliver`, { method: 'POST', json: {} });
            if (made.id === order.id) {
                /* THE ORDINARY CASE SINCE 19 NOVEMBER: the same delivery,
                   handed back. No navigation -- they are already on it --
                   so the form simply appears under their thumb. */
                setReopened(true);
                /* AND THE DELIVERY GOES DOWN ON THIS TAP TOO (16 December).
                   The driver tapped "Handed over" on a stop they wrote off;
                   that is the same statement as tapping it on a live one and
                   it records the same way. `redeliver` moves no status, so
                   this is what turns the trip back into a delivery. */
                await recordThenCollect('deliver');
            } else {
                /* A server still on the old build, which answers with an
                   order it created. Kept so a deploy in progress does not
                   strand a driver mid-round on a screen that does nothing:
                   the app in their hand updates when they reload it, and
                   the one in the van may not have. */
                navigate(`/projects/${code}/orders/${made.id}/stop?handover=1`);
            }
        } catch (err) {
            setMsg({
                kind: 'error',
                text: err instanceof ApiError
                    ? err.message
                    : 'Could not reach dispatch. Nothing was recorded. Try again when you have signal.',
            });
        } finally {
            setBusy(false);
        }
    };

    const attemptReady = order.packages.length > 0
        && order.packages.every((p) => reasons[p.id]?.code)
        && order.packages.every((p) => reasons[p.id]?.code !== 'other' || (reasons[p.id]?.note ?? '').trim() !== '');

    return (
        <Screen>
            {/* WHO AND WHERE, AND IT STAYS ON SCREEN.
                The app puts the name and the address at the top of this
                screen and the work underneath, and the reason shows up the
                moment somebody uses it: a courier filling in the printed
                name is standing at the door reading it off the person in
                front of them, and the address is what they check they are at
                the right one. In the sheet shape the region does not scroll
                away while the form is being filled in, which the old stack
                of cards did. */}
            <Context>
                <ScreenHeader
                    title="Stop"
                    subtitle={<><Link to={`/projects/${code}/my-run`}>Today</Link> · order {order.id} · {order.serviceType}</>}
                />
                {/* `izy-stop-head`, scoped the way the next-stop panel is.
                    This region does not scroll away, so every pixel it takes
                    is a pixel the form below never gets on a phone -- and
                    what it has to do is confirm the driver is at the right
                    door, which is a name, a street and the handling chips.
                    .izy-lede itself is left alone: it is shared with the
                    earnings panel, where the size is right. */}
                <Panel role="group" aria-label="This delivery" className="izy-stop-head">
                    {/* THE CALL SITS ON THE NAME'S LINE, far right.
                        It was a card of its own below the fold-line of this
                        region, which is two problems: it took a full row of
                        the sheet away from the three endings a driver came
                        here to choose between, and it was separated from
                        the one thing that says who would answer. Ringing
                        somebody is a thing you do to a person, so it reads
                        better beside their name than under it.

                        THE NUMBER IS NOT PRINTED. The button is the whole
                        of it: this panel does not scroll away, so a line
                        that only repeats what the control beside it already
                        carries is a line the form below never gets.

                        It is still reachable without dialling. The button's
                        accessible name is "Call <who> on <number>", so a
                        screen reader announces it and it is on the control
                        for anybody who wants to check what they are about
                        to ring. If drivers turn out to need it in print --
                        reading it back to dispatch, or checking it against
                        the person at the door, which is the third of the
                        three identifiers University Health asks for -- it
                        goes under the address as plain text, never as a
                        second link: one action, one control. */}
                    <div className="izy-stop-head-top">
                        <p className="izy-lede">{order.recipientName}</p>
                        {order.recipientPhone && (
                            <a
                                className="izy-call"
                                href={`tel:${order.recipientPhone}`}
                                aria-label={`Call ${order.recipientName} on ${order.recipientPhone}`}
                            >
                                <PhoneIcon />
                                <span>Call</span>
                            </a>
                        )}
                    </div>
                    <p className="izy-lede-note">{order.address}, {order.city} {order.zip}</p>
                    <div className="izy-chips">
                        <Chip label={`due ${clock(order.dueAt)}`} />
                        {order.arrivedAt && <Chip label={`arrived ${clock(order.arrivedAt)}`} tone="good" />}
                        {/* HOW THE PHARMACY SENT IT, before the knock rather
                            than beside the signature box. A courier reads
                            this or they read nothing, and it changes what
                            they do: whether to go back to the van for the
                            cooler, and whether the person opening the door
                            is allowed to take this at all. */}
                        {needsSignature && <Chip label="signature required" tone="warn" />}
                        {order.idRequired === true && <Chip label="ID required" tone="warn" />}
                        {order.controlled === true && <Chip label="controlled" tone="bad" />}
                    </div>
                    {order.deliveryNotes && <p className="izy-lede-note">{order.deliveryNotes}</p>}
                </Panel>
            </Context>

            <Sheet>
            {/* ── WHEN IT ACTUALLY HAPPENED ────────────────────────────────
                Above everything, because it changes what every button below
                it records. Staff only: see canBackdate.

                It reads as a correction rather than a setting -- empty is
                "now" and that is the normal case -- so the label says what
                it is for rather than naming a field. A dispatcher filing
                Monday's round on Thursday has to be told, once, that the
                time is the thing the screen will otherwise get wrong. */}
            {canBackdate && (
                <div className="izy-card">
                    <h2>When did this happen?</h2>
                    <p className="izy-lede-note">
                        Leave this empty for now. Fill it in when you are recording something that
                        already happened, so the delivery is not stamped with today — the report
                        University Health see is built from these times.
                    </p>
                    <label className="izy-field">Time at the door, {zone.replace('_', ' ')}
                        <input
                            type="datetime-local"
                            value={happenedAt}
                            /* The server refuses a future time outright; this
                               stops somebody reaching one by accident, in the
                               project's zone rather than the laptop's.
                               'sv-SE' formats as YYYY-MM-DD HH:mm:ss, which is
                               what datetime-local wants once the space is a T. */
                            max={new Date().toLocaleString('sv-SE', { timeZone: zone }).replace(' ', 'T').slice(0, 16)}
                            onChange={(e) => setHappenedAt(e.target.value)}
                        />
                    </label>
                    {happenedAt !== '' && (
                        <p className="izy-lede-note">
                            {backdated === null
                                ? 'That is not a complete date and time, so now will be recorded.'
                                : `Recording as ${clock(backdated.toISOString())}. This applies to every button below.`}
                        </p>
                    )}
                </div>
            )}
            {msg && (
                <div className={`izy-alert ${msg.kind}`} role={msg.kind === 'error' ? 'alert' : 'status'}>
                    {msg.text}
                    {msg.details && msg.details.length > 0 && <ul>{msg.details.map((d) => <li key={d}>{d}</li>)}</ul>}
                </div>
            )}

            {(finished || outcomeQueued) && !closed && (
                <div className="izy-card">
                    {/* WORDED AS DONE, ON PURPOSE, AND IT IS NOT THE WHOLE
                        TRUTH. This card shows when the record is in the
                        outbox and has not reached dispatch, and it used to
                        say so: "saved on this phone and has not reached
                        dispatch yet". Drivers read that as a failure and
                        recorded the stop a second time, which is the one
                        thing this card exists to prevent. Changed 3 November
                        on instruction. The outbox sends it by itself, so for
                        the driver there is genuinely nothing left to do --
                        but if anybody is ever chasing a delivery dispatch
                        cannot see, this screen is why the driver will say
                        they sent it.

                        THE SENTENCE UNDER THE HEADING IS GONE. The alert
                        directly above already says the stop went to
                        dispatch, and saying it twice in two wordings on one
                        screen is what made this page feel like a problem
                        rather than a receipt. The driver is on their way
                        back to the list a second and a half from now; this
                        is a receipt and a way out, nothing more. */}
                    <h2>Recorded</h2>
                    <CardLink
                        to={`/projects/${code}/my-run`}
                        title="Back to your list"
                        Icon={RouteIcon}
                        tone="primary"
                        compact
                    />
                </div>
            )}

            {closed ? (
                /* ─── A STOP THAT IS ALREADY RECORDED, PLAINLY.
                 *
                 * It opened as a wall of prose: a sentence under the
                 * heading explaining the record, a sentence under every
                 * button explaining the button, and the words "second
                 * attempt" twice. A driver at a door reads none of it,
                 * and a screen that has to be read before it can be used
                 * is slower than one that cannot. What it is, and what
                 * can be done about it. The explanations are gone, not
                 * the controls.
                 *
                 * "HANDED OVER" RATHER THAN "I DELIVERED IT AFTER ALL",
                 * and nothing on screen says reattempt. Underneath it is
                 * still a second delivery -- the first attempt keeps its
                 * outcome, its place in the completion rate and its
                 * invoice line, which is the whole argument of
                 * reattempt.ts -- but that is a fact about our records,
                 * not about the driver's afternoon. They handed it over;
                 * the button says so, and ?handover=1 lands them on the
                 * form rather than on a menu asking what they just said
                 * they were doing. */
                <div className="izy-card">
                    <h2>
                        {order.status === 'delivered' ? 'Delivered'
                            : order.status === 'failed' ? 'Not delivered' : 'Cancelled'}
                    </h2>
                    {/* ── AND WHAT IT IS STILL SHORT OF.
                        A warning rather than an error: nothing is wrong with
                        the stop, something is missing from it, and those read
                        differently to somebody glancing at a phone. It sits
                        above the amendment controls because it is the reason
                        most drivers will be back on this screen at all. */}
                    {missing !== '' && (
                        <>
                            <div className="izy-alert warn" role="status">{missing}</div>
                            <CardButton
                                title={order.status === 'delivered' ? 'Add the name' : 'Give the reason'}
                                tone="primary"
                                compact
                                disabled={busy}
                                onClick={() => {
                                    const what = order.status === 'delivered' ? 'deliver' : 'attempt';
                                    setChoice(what);
                                    setCollecting(what);
                                }}
                            />
                        </>
                    )}

                    {amendable && amend === null && (
                        <>
                            {order.status === 'failed' && (
                                <CardButton
                                    title="Handed over"
                                    tone="primary"
                                    compact
                                    busy={busy}
                                    onClick={() => { void redeliver(); }}
                                />
                            )}
                            {filesAvailable === false ? (
                                <p className="izy-muted">Photo storage is off, so there is nowhere to put a new picture.</p>
                            ) : (
                                <>
                                    <CardButton
                                        title="Replace the signed form"
                                        tone="secondary"
                                        compact
                                        disabled={busy}
                                        onClick={() => { setAmend('courier_form'); setAmendPhoto(null); }}
                                    />
                                    {(order.idRequired === true || order.controlled === true) && (
                                        <CardButton
                                            title="Replace the ID photo"
                                            tone="secondary"
                                            compact
                                            disabled={busy}
                                            onClick={() => { setAmend('patient_id'); setAmendPhoto(null); }}
                                        />
                                    )}
                                    {/* ADDING ONE IS THE POINT, not only
                                        replacing one. A courier who was
                                        handed a stamped receipt at the door
                                        and could not photograph it there --
                                        or who recorded the delivery before
                                        the pharmacy stamped anything -- has
                                        no other way to attach it.

                                        THE LABEL MEANS BOTH HALVES, since 7
                                        December: with no receipt on the
                                        delivery this adds one, and with one
                                        already there the new photograph
                                        replaces it and the old picture is
                                        destroyed. The route appended either
                                        way until then, which is how a
                                        delivery came to hold two. */}
                                    {order.controlled === true && (
                                        <CardButton
                                            title="Add or replace the stamped receipt"
                                            tone="secondary"
                                            compact
                                            disabled={busy}
                                            onClick={() => { setAmend('stamped_receipt'); setAmendPhoto(null); }}
                                        />
                                    )}
                                    {/* ONLY ON A DRY RUN, and adding is the
                                        point as much as replacing. A driver
                                        who recorded the attempt without a
                                        picture -- in a hurry, or because the
                                        slot is optional and they skipped it
                                        -- had no second way in, which is the
                                        gap that made a return recorded
                                        without its sheet unrepairable. A
                                        second photograph replaces the first
                                        rather than joining it, same as the
                                        receipt above. The server refuses
                                        this kind on anything that was handed
                                        over. */}
                                    {order.status === 'failed' && (
                                        <CardButton
                                            title="Add or replace the photo"
                                            tone="secondary"
                                            compact
                                            disabled={busy}
                                            onClick={() => { setAmend('exception'); setAmendPhoto(null); }}
                                        />
                                    )}
                                </>
                            )}
                        </>
                    )}

                    {amendable && amend !== null && (
                        <form onSubmit={sendEvidence}>
                            <label className="izy-field">
                                {amend === 'courier_form'
                                    ? 'The signed form'
                                    : amend === 'stamped_receipt' ? 'The stamped receipt'
                                        : amend === 'exception' ? 'The signed sheet'
                                            : 'The identification'}
                                <input
                                    type="file"
                                    accept={PHOTO_ACCEPT}
                                    capture="environment"
                                    disabled={busy}
                                    onChange={(e) => {
                                        /* The same check the delivery form makes, and for the
                                           same reason: a camera often reports image/jpg or
                                           nothing at all, so lib/photos.ts decides the type
                                           rather than trusting the browser's guess. */
                                        const picked = e.target.files?.[0] ?? null;
                                        const problem = picked === null ? null : photoProblem(picked);
                                        if (problem !== null) {
                                            setMsg({ kind: 'error', text: problem });
                                            setAmendPhoto(null);
                                            return;
                                        }
                                        setMsg(null);
                                        setAmendPhoto(picked);
                                    }}
                                />
                            </label>
                            {theHandover && (
                                <label className="izy-field">
                                    Who received it
                                    <input
                                        type="text"
                                        inputMode="text"
                                        autoComplete="off"
                                        maxLength={160}
                                        placeholder="Leave empty if it still was not delivered"
                                        disabled={busy}
                                        value={amendName}
                                        onChange={(e) => setAmendName(e.target.value)}
                                    />
                                    {/* SAID PLAINLY, because the two outcomes are a
                                        delivery and not a delivery, and the courier is
                                        the only person who knows which. */}
                                    <small className="izy-muted">
                                        {recording
                                            ? 'This stop will be recorded as delivered.'
                                            : 'Name the person who took it and this stop '
                                                + 'becomes a delivery. Left empty, the photo '
                                                + 'is filed and the stop stays as it is.'}
                                    </small>
                                </label>
                            )}
                            <CardButton
                                submit
                                title={recording ? 'Record the delivery' : 'Add this photo'}
                                tone="primary"
                                compact
                                busy={busy}
                                disabled={amendPhoto === null}
                            />
                            <CardButton
                                title="Back"
                                tone="quiet"
                                compact
                                disabled={busy}
                                onClick={() => { setAmend(null); setAmendPhoto(null); setAmendName(''); }}
                            />
                        </form>
                    )}

                    <CardLink to={`/projects/${code}/my-run`} title="Back to today" Icon={RouteIcon} tone="quiet" compact />
                </div>
            ) : (
                <>
                    {order.arrivedAt === null && !arrivalQueued && !outcomeQueued && !finished && (
                        /* FIRST, AND ON ITS OWN. The deadline is measured
                           against this and it counts even when nobody answers
                           the door, so it is the primary card and nothing
                           shares the row with it.

                           `busy` is wired through rather than swapping the
                           label: fixing a position can take several seconds
                           on a phone with a poor view of the sky, and a
                           button that looks inert is a button a courier taps
                           twice. */
                        <CardButton
                            title="I have arrived"
                            Icon={PinIcon}
                            tone="primary"
                            /* COMPACT, AND STILL 56px. See Glass.tsx: compact
                               is about visual weight, never about being
                               harder to hit with a thumb in a van. Four
                               full-height slabs ran the sheet off the bottom
                               of a phone, so the choice a driver came here
                               to make needed a scroll to see all of. */
                            compact
                            busy={busy}
                            onClick={() => { void post('arrive', {}, 'Arrival recorded.'); }}
                        />
                    )}

                    {/* NOT GATED ON THE ARRIVAL ANY MORE, AND THAT IS THE
                        BUG FIX. An arrival sitting in the queue used to
                        take this card off the screen, so a driver who
                        tapped "I have arrived" twice was left on a stop
                        with no arrival button and no way to record what
                        happened at the door. Only an OUTCOME already
                        recorded hides it now -- which is the thing it was
                        always meant to prevent. */}
                    {choice === null && !outcomeQueued && !finished && (
                        <div className="izy-card">
                            <h2>How did it go?</h2>
                            {/* Cards rather than a row of three pills. These
                                are the three endings a delivery can have and
                                they are not interchangeable: one of them is
                                leaving medication on a step. A line of
                                explanation under each is what makes the
                                difference readable to somebody choosing with
                                one hand in the rain. */}
                            {/* SECONDARY, with "I have arrived" above it in
                                green. Both are on screen at once until the
                                arrival is recorded, and two primary slabs
                                competing is a screen that says nothing — the
                                app makes the same call for the same reason.
                                Arrival is the one with a deadline attached. */}
                            <CardButton
                                title="Handed over"
                                compact
                                tone="secondary"
                                busy={busy}
                                onClick={() => { void recordThenCollect('deliver'); }}
                            />
                            {/* Only when the medication allows it (Scope 1.2.3) AND the
                                contract does (Addendum 2 clause 4, which supersedes it
                                for University Health). */}
                            {!needsSignature && handoverOnly === false && (
                                <CardButton
                                    title="Left at the door"
                                    compact
                                    tone="quiet"
                                    disabled={busy}
                                    onClick={() => setChoice('doorstep')}
                                />
                            )}
                            <CardButton
                                title="Could not deliver"
                                compact
                                tone="calmDanger"
                                busy={busy}
                                onClick={() => { void recordThenCollect('attempt'); }}
                            />
                            {/* ONE LINE, NOT TWO SENTENCES. It explains an
                                absent button, which is worth saying -- a
                                courier looking for "Left at the door" should
                                learn why it is not there rather than hunt --
                                but the second sentence told them to use a
                                button they are already looking at. */}
                            {needsSignature && (
                                <p className="izy-muted">Needs a signature, so it cannot be left at the door.</p>
                            )}
                        </div>
                    )}

                    {choice === 'deliver' && (
                        <form className="izy-card" onSubmit={deliver}>
                            <h2>Handed over</h2>
                            <label className="izy-field">Printed name of the person receiving it
                                <input value={signedName} onChange={(e) => setSignedName(e.target.value)} required />
                            </label>
                            {/* THE PAPER IS THE PROOF, AND THE ONLY ONE.
                                A photograph of a signed form is weaker
                                evidence than the movement of a pen, and it
                                is what the client's own document gives us.
                                The trade was made knowingly; what is not
                                acceptable is a generated mark standing in
                                for either. See the Deliver schema in
                                stop.ts. */}
                            <label className="izy-field">Photo of the signed form
                                <input
                                    type="file"
                                    accept={PHOTO_ACCEPT}
                                    disabled={busy}
                                    /* This field took whatever it was handed and
                                       checked nothing -- the doorstep path below
                                       validated and this, the path EVERY ordinary
                                       delivery goes down, did not. A file too
                                       large or plainly not a photograph became a
                                       four-hundred after the upload instead of a
                                       sentence before it. */
                                    onChange={(e) => {
                                        const picked = e.target.files?.[0] ?? null;
                                        const problem = picked === null ? null : photoProblem(picked);
                                        if (problem !== null) { setMsg({ kind: 'error', text: problem }); setFormPhoto(null); return; }
                                        setMsg(null);
                                        setFormPhoto(picked);
                                    }}
                                />
                                {/* NO STANDING NOTE UNDER THIS FIELD.
                                    It carried a sentence explaining what the
                                    form is and that the delivery records
                                    either way. Removed 16 December at the
                                    user's instruction: a driver at a door
                                    knows what the pharmacy form is, and the
                                    sentence was three lines of grey under a
                                    field on a phone. What is left speaks only
                                    when it has something to say -- the name of
                                    the file that is about to go. */}
                                {formPhoto !== null && (
                                    <span className="izy-muted izy-field-note">{`Ready to send: ${formPhoto.name}`}</span>
                                )}
                            </label>

                            {/* ── THE CONTROLLED PAPERWORK ─────────────────────
                                Asked for by the drivers on 4 November: a
                                controlled item travels with an ID check and
                                a stamped receipt, and the screen gave them
                                one slot for the signed form and nowhere to
                                put either.

                                SHOWN ON `controlled`, NOT ON `idRequired`.
                                idRequired comes from a column in the
                                pharmacy's spreadsheet and is almost never
                                set, because the real signal is a stamp on
                                the paper in the courier's hand. `controlled`
                                IS on the record, so it is the flag that can
                                actually open the slots.

                                BOTH OPTIONAL. A delivery records on the
                                signed form alone. A courier who cannot get a
                                third photograph -- dark porch, dying phone,
                                a receipt nobody stamped -- must still be
                                able to say what they did, because an
                                unrecorded handover is worse evidence than a
                                missing picture of a receipt.

                                The ID slot below stays COMPULSORY where the
                                form is stamped ID Required. That rule is the
                                contract's and is not ours to relax; the two
                                blocks are separate so neither can quietly
                                turn into the other. */}
                            {order.controlled === true && order.idRequired !== true && (
                                <div className="izy-card izy-controlled-papers">
                                    <p className="izy-muted izy-field-note">
                                        This is a controlled drug. If you were handed identification or a
                                        stamped receipt, photograph them here. Both are optional &mdash; the
                                        delivery records without them.
                                    </p>
                                    <label className="izy-field">Photo of the identification (optional)
                                        <input
                                            type="file"
                                            accept={PHOTO_ACCEPT}
                                            disabled={busy}
                                            onChange={(e) => {
                                                const picked = e.target.files?.[0] ?? null;
                                                const problem = picked === null ? null : photoProblem(picked);
                                                if (problem !== null) { setMsg({ kind: 'error', text: problem }); setIdPhoto(null); return; }
                                                setMsg(null);
                                                setIdPhoto(picked);
                                            }}
                                        />
                                        <span className="izy-muted izy-field-note">
                                            {idPhoto === null
                                                ? 'Only if you were shown one.'
                                                : `Ready to send: ${idPhoto.name}`}
                                        </span>
                                    </label>
                                    <label className="izy-field">Photo of the stamped receipt (optional)
                                        <input
                                            type="file"
                                            accept={PHOTO_ACCEPT}
                                            disabled={busy}
                                            onChange={(e) => {
                                                const picked = e.target.files?.[0] ?? null;
                                                const problem = picked === null ? null : photoProblem(picked);
                                                if (problem !== null) { setMsg({ kind: 'error', text: problem }); setReceiptPhoto(null); return; }
                                                setMsg(null);
                                                setReceiptPhoto(picked);
                                            }}
                                        />
                                        <span className="izy-muted izy-field-note">
                                            {receiptPhoto === null
                                                ? 'Only if the receipt was stamped.'
                                                : `Ready to send: ${receiptPhoto.name}`}
                                        </span>
                                    </label>
                                </div>
                            )}

                            {order.idRequired === true && (
                                <div className="izy-card izy-id-required">
                                    <div className="izy-alert warn" role="status">
                                        This delivery is marked <b>ID Required</b>. The pharmacy stamped it
                                        because this medication may only go to someone who proved who they
                                        are. Photograph the identification if you can &mdash; it is what shows
                                        the check was made.
                                    </div>
                                    <label className="izy-field">Photo of the identification
                                        <input
                                            type="file"
                                            accept={PHOTO_ACCEPT}
                                            disabled={busy}
                                            onChange={(e) => {
                                                const picked = e.target.files?.[0] ?? null;
                                                const problem = picked === null ? null : photoProblem(picked);
                                                if (problem !== null) { setMsg({ kind: 'error', text: problem }); setIdPhoto(null); return; }
                                                setMsg(null);
                                                setIdPhoto(picked);
                                            }}
                                        />
                                        <span className="izy-muted izy-field-note">
                                            {idPhoto === null
                                                ? 'Asked for on this delivery. Take one now, or choose one you already have.'
                                                : `Ready to send: ${idPhoto.name}`}
                                        </span>
                                    </label>
                                    {/* A delivery can be both. The receipt
                                        belongs with the rest of the
                                        paperwork rather than in a second
                                        panel further down, and it stays
                                        optional even here: only the ID is
                                        compulsory on an ID Required stop. */}
                                    {order.controlled === true && (
                                        <label className="izy-field">Photo of the stamped receipt (optional)
                                            <input
                                                type="file"
                                                accept={PHOTO_ACCEPT}
                                                disabled={busy}
                                                onChange={(e) => {
                                                    const picked = e.target.files?.[0] ?? null;
                                                    const problem = picked === null ? null : photoProblem(picked);
                                                    if (problem !== null) { setMsg({ kind: 'error', text: problem }); setReceiptPhoto(null); return; }
                                                    setMsg(null);
                                                    setReceiptPhoto(picked);
                                                }}
                                            />
                                            <span className="izy-muted izy-field-note">
                                                {receiptPhoto === null
                                                    ? 'Only if the receipt was stamped.'
                                                    : `Ready to send: ${receiptPhoto.name}`}
                                            </span>
                                        </label>
                                    )}
                                </div>
                            )}

                            {/* NO SIGNATURE PAD, AND NO REASON BOX EITHER.
                                The pad went when the pharmacy's own form
                                became the thing that gets signed. The typed
                                reason that briefly stood in for the
                                photograph went after it, because `strokes`
                                was being sent empty behind it.

                                Neither came back on 15 December when the
                                photograph stopped being compulsory. There is
                                nothing to ask a courier to say: the delivery
                                records, the photograph follows when there is
                                one, and a typed sentence explaining its
                                absence would be filed where nobody reads it.
                                What replaced the gate is the grey line under
                                the button, which names the missing picture
                                without standing in its way. */}

                            {/* CONTROLLED DRUG: BOTH PARTIES SIGN.

                                §6 of the courier offer letter. This form is
                                for recording a handover dispatch did not
                                make, so the second mark is whoever is signed
                                in here attesting to it, and the printed name
                                comes from their session rather than from a
                                box on this page that could say anybody. */}
                            {/* CONTROLLED: THE PHOTOGRAPH IS NOT OPTIONAL.
                                Both signatures are on the paper, so the photo
                                of it is what documents the two-signature
                                handoff §6 promises. This is the one place the
                                "say why there is no form" escape does not
                                apply: an ordinary counter may genuinely have
                                no form, a controlled item does not move
                                without one. The pad that stood here asked the
                                courier to sign a second time for the same
                                handover. */}
                            {order.controlled === true && (
                                <div className="izy-alert warn" role="status">
                                    This is a controlled drug. The signed form carries both signatures,
                                    the person receiving it and yours, and the photograph is the only
                                    record of either. Take one if there is any way to.
                                </div>
                            )}

                            {/* ONE THING LEFT TO WITHHOLD THE BUTTON FOR, and
                                it is not a photograph. Scope 1.2.8 wants the
                                name of the receiving personnel and no
                                photograph reliably yields one, so the typed
                                name is the only field on this form that
                                cannot be reconstructed afterwards. A
                                photograph can: /evidence appends one to a
                                finished stop and the proof of delivery takes
                                the newest of each kind.

                                The photographs stay named in `detail` while
                                they are missing. A driver standing at a door
                                should be told the form is unphotographed --
                                they may be able to fix it in five seconds --
                                without being stopped from recording what
                                they just did. Telling and blocking are
                                different jobs and this button now only does
                                the first. */}
                            {/* TWO JOBS, ONE FORM. Before the tap recorded the
                                outcome this button WAS the delivery and could
                                not be pressed without a name. It is now the
                                paperwork following a delivery that is already
                                down, so it asks for anything at all and says
                                what is still missing rather than refusing. */}
                            <CardButton
                                submit
                                title={collecting === 'deliver' ? 'Save this' : 'Record the delivery'}
                                tone="primary"
                                busy={busy}
                                disabled={collecting === 'deliver'
                                    ? signedName.trim() === '' && formPhoto === null && idPhoto === null && receiptPhoto === null
                                    : signedName.trim() === ''}
                                detail={signedName.trim() === ''
                                    ? 'Add the printed name.'
                                    : [
                                        formPhoto === null ? 'No photo of the form.' : '',
                                        order.idRequired === true && idPhoto === null ? 'No photo of the identification.' : '',
                                    ].filter(Boolean).join(' ') || `Handed to ${signedName.trim()}`}
                            />
                            {/* ── NO WAY OUT OF THE FORM, AND NONE IS NEEDED.
                                It carried "Leave it for now" with a line saying
                                the delivery stayed recorded with nobody's name
                                on it. Removed 16 December on instruction: the
                                outcome is already down, so the button was not
                                an escape from anything -- it was a second,
                                softer way to finish that sat under the one the
                                driver came here to press. The tab bar is the
                                way off this screen if they have nothing to add,
                                and the stop then chases itself the next time it
                                is opened. See `missing` above.

                                STILL SHOWN WHEN THIS FORM IS DECIDING THE
                                OUTCOME, which is the one path that still does:
                                ?handover=1 against a server old enough to have
                                created a second order. There "Back" means the
                                delivery has not happened yet, and taking it
                                away would be a screen with no way out of
                                itself. */}
                            {collecting !== 'deliver' && (
                                <CardButton
                                    title="Back"
                                    tone="quiet"
                                    compact
                                    disabled={busy}
                                    onClick={() => setChoice(null)}
                                />
                            )}
                        </form>
                    )}

                    {choice === 'doorstep' && (
                        <form className="izy-card" onSubmit={(e) => { void doorstep(e); }}>
                            <h2>Left at the door</h2>
                            {filesAvailable === false ? (
                                <div className="izy-alert warn" role="status">
                                    A doorstep delivery needs a photo, and photo storage is not switched on yet,
                                    so this cannot be recorded. Hand it over, or record it as could not deliver.
                                </div>
                            ) : (
                                <p className="izy-muted">
                                    Photograph where you left it, then say why nobody signed. Both are the proof
                                    of delivery for this stop, so neither is optional.
                                </p>
                            )}
                            <label className="izy-field">Photo of where you left it
                                <input
                                    ref={photoInput}
                                    type="file"
                                    accept={PHOTO_ACCEPT}
                                    /* NO `capture` ATTRIBUTE, DELIBERATELY.
                                     *
                                     * It used to read capture="environment",
                                     * which does two things: it opens the
                                     * rear camera straight away, and it
                                     * REMOVES the choice -- no photo library,
                                     * no file. One tap, no way round it.
                                     *
                                     * Reported from a real handset on 30
                                     * October: the in-page camera opened to a
                                     * black frame and would not show or take
                                     * anything. That sheet is the browser's,
                                     * not ours, and when it misbehaves -- the
                                     * camera held by another app, a
                                     * permission that needs re-granting, iOS
                                     * being iOS -- a courier at a door has no
                                     * second option and the delivery cannot
                                     * be recorded at all.
                                     *
                                     * Without the attribute the phone offers
                                     * its own chooser: Take Photo, Photo
                                     * Library, Browse. The camera is still
                                     * one tap away and it is now the phone's
                                     * own camera app rather than an embedded
                                     * sheet, which is the more reliable path.
                                     *
                                     * WHAT IT COSTS, SAID PLAINLY: a
                                     * photograph chosen from the library is
                                     * not necessarily of this doorstep today.
                                     * `capture` was never proof of that
                                     * either -- it is a hint a determined
                                     * person can sidestep -- but it did make
                                     * the lazy path the honest one. What
                                     * stands behind the photograph now is the
                                     * custody record: who recorded it, when,
                                     * and where, written at the moment of the
                                     * handover and append-only afterwards. */
                                    disabled={busy || filesAvailable === false}
                                    onChange={(e) => {
                                        /* THE CHECK THAT REFUSED THE CAMERA.
                                         *
                                         * This read `PHOTO_TYPES.includes(picked.type)`, and
                                         * `picked.type` is the browser's guess. A file from the
                                         * photo library carries a good one; a file from a camera
                                         * often carries `image/jpg`, which is not a registered
                                         * type, or nothing at all. So the courier took a
                                         * photograph and was told it was not a photo.
                                         *
                                         * lib/photos.ts decides the type instead of trusting it,
                                         * and answers null only when nothing can. */
                                        const picked = e.target.files?.[0] ?? null;
                                        const problem = picked === null ? null : photoProblem(picked);
                                        if (problem !== null) {
                                            setMsg({ kind: 'error', text: problem });
                                            setPhoto(null);
                                            return;
                                        }
                                        setMsg(null);
                                        setPhoto(picked);
                                    }}
                                />
                            </label>
                            {photo && <p className="izy-muted">Photo ready, {Math.round(photo.size / 1024)} KB.</p>}
                            <label className="izy-field">Why nobody signed
                                <input value={noSignatureReason} onChange={(e) => setNoSignatureReason(e.target.value)}
                                    placeholder="Nobody answered, left inside the screen door" required minLength={3} />
                            </label>
                            <CardButton
                                submit
                                title="Record the delivery"
                                tone="primary"
                                busy={busy}
                                disabled={photo === null || noSignatureReason.trim().length < 3 || filesAvailable === false}
                                detail={[
                                    photo === null ? 'Photograph where you left it.' : '',
                                    noSignatureReason.trim().length < 3 ? 'Say why nobody signed.' : '',
                                ].filter(Boolean).join(' ') || 'Both the photo and the reason are the proof for this stop'}
                            />
                            <CardButton
                                title="Back"
                                tone="quiet"
                                compact
                                disabled={busy}
                                onClick={() => { setChoice(null); setPhoto(null); if (photoInput.current) photoInput.current.value = ''; }}
                            />
                        </form>
                    )}

                    {choice === 'attempt' && (
                        <form className="izy-card" onSubmit={attempt}>
                            <h2>Could not deliver</h2>
                            {order.packages.map((p) => (
                                <div key={p.id} className="izy-stop">
                                    <div><b>{p.description || 'Package'}</b> · {p.quantity} {p.quantity === 1 ? 'item' : 'items'}</div>
                                    <label className="izy-field">Choose your reason
                                        <select
                                            aria-label={`Reason for package ${p.id}`}
                                            value={reasons[p.id]?.code ?? ''}
                                            onChange={(e) => setReasons({ ...reasons, [p.id]: { code: e.target.value, note: reasons[p.id]?.note ?? '' } })}
                                        >
                                            <option value="">Choose a reason</option>
                                            {DRY_RUN_REASONS.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
                                        </select>
                                    </label>
                                    {reasons[p.id]?.code === 'other' && (
                                        <label className="izy-field">What happened
                                            <input
                                                aria-label={`Note for package ${p.id}`}
                                                value={reasons[p.id]?.note ?? ''}
                                                onChange={(e) => setReasons({ ...reasons, [p.id]: { code: 'other', note: e.target.value } })}
                                            />
                                        </label>
                                    )}
                                </div>
                            ))}
                            {/* ───────── THE SAME SLOT "HANDED OVER" HAS.
                                One field, in the place a driver already is,
                                with the same validation and the same trip
                                through the outbox. That is the whole change
                                drivers asked for.

                                STILL OPTIONAL, AND IT NO LONGER SAYS SO.
                                On a handover there is always a form to
                                photograph: the courier is holding it. Here
                                there is sometimes nothing -- a suite number
                                the building has never had, an address that
                                does not exist. Making it compulsory would
                                leave a driver in a car park choosing between
                                photographing a wall and not recording the
                                stop, and the stop is what matters.

                                So the button stays enabled with nothing
                                attached, and that is now the ONLY thing
                                saying the field can be skipped: the label
                                said "Photo (optional)" until 8 November,
                                when the sheet was cut back to two labels at
                                the operator's instruction. If drivers start
                                asking whether they have to take one, the
                                word to put back is in the label, not in a
                                paragraph under it.

                                HIDDEN WHEN THERE IS NOWHERE TO PUT IT,
                                rather than shown and then refused: the
                                doorstep form above makes the same call. */}
                            {filesAvailable !== false && (
                                <label className="izy-field">Upload signed sheet
                                    <input
                                        type="file"
                                        accept={PHOTO_ACCEPT}
                                        capture="environment"
                                        disabled={busy}
                                        onChange={(e) => {
                                            /* The same check the two forms above
                                               make, and for the same reason: a
                                               camera often reports image/jpg or
                                               nothing at all, so lib/photos.ts
                                               decides rather than trusting the
                                               browser -- and a file too large is
                                               a sentence now instead of a
                                               four-hundred after the upload. */
                                            const picked = e.target.files?.[0] ?? null;
                                            const problem = picked === null ? null : photoProblem(picked);
                                            if (problem !== null) {
                                                setMsg({ kind: 'error', text: problem });
                                                setAttemptPhoto(null);
                                                return;
                                            }
                                            setMsg(null);
                                            setAttemptPhoto(picked);
                                        }}
                                    />
                                    {/* ONLY THE CONFIRMATION. The sentence that used to
                                        sit here when nothing was attached explained what to
                                        photograph and why the contract wanted it; it was cut
                                        on 8 November with the rest of the prose on this
                                        sheet. What a driver cannot do without is being told
                                        the file was taken, because the input itself only
                                        shows a filename and an upload that silently dropped
                                        looks identical. */}
                                    {attemptPhoto !== null && (
                                        <span className="izy-muted izy-field-note">Attached. It goes up with the attempt.</span>
                                    )}
                                </label>
                            )}
                            {/* STILL WANTS A REASON FOR EVERY ITEM, and that is
                                the chase rather than a leftover gate: the dry
                                run is already recorded, so this refuses nothing
                                -- it only declines to call the paperwork done
                                while half of it is blank. The way past it is
                                the button below, which says what skipping
                                costs. */}
                            <CardButton
                                submit
                                title={collecting === 'attempt' ? 'Save the reason' : 'Record the attempt'}
                                tone="calmDanger"
                                busy={busy}
                                disabled={!attemptReady}
                                detail={attemptReady ? undefined : 'Choose a reason for every item first'}
                            />
                            {/* Gone for the same reason as the handover's, above.
                                Nothing reaches this form without the dry run
                                already being recorded, so the condition is
                                belt and braces rather than a live path. */}
                            {collecting !== 'attempt' && (
                                <CardButton
                                    title="Back"
                                    tone="quiet"
                                    compact
                                    disabled={busy}
                                    onClick={() => setChoice(null)}
                                />
                            )}
                        </form>
                    )}
                </>
            )}
            </Sheet>
        </Screen>
    );
}
