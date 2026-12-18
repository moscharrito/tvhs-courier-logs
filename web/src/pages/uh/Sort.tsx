/* Which van does this package go in.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE JOB, WHICH IS DONE STANDING UP WITH A PARCEL IN ONE HAND.
 *
 * Packages come off the pharmacy counter in a heap, each with our own
 * waybill taped to it. Somebody has to put each one in the right driver's
 * pile. Until the app clustered the day, that was done by reading the
 * address and remembering who covers that part of the city. Since
 * 21 November the rounds are built nearest-neighbour by the clusterer and
 * nobody can hold them in their head, so the sheet no longer tells you
 * whose it is.
 *
 * Point the camera at the patient's telephone number. Get back a name.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * EVERYTHING ABOUT THIS PAGE IS SHAPED BY WHERE IT IS USED.
 *
 * One hand, bad light, a phone held at arm's length over a trolley. So:
 * the viewfinder is as large as the screen allows and sits in the middle,
 * the answer is in type you can read without bringing the phone closer.
 * No menus, no settings, no history.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * AND FROM 25 NOVEMBER, NOTHING TO PRESS AT ALL.
 *
 * There was a Scan button. It was the only control on the page and it
 * still cost a hand: the sorter is holding a parcel against a sheet with
 * the phone balanced in the other hand, and the press is what makes the
 * picture move at the moment it needs to be still. Worse, a press is a
 * single shot -- a frame that happened to be blurred was a failure the
 * sorter had to notice and repeat.
 *
 * So the page reads continuously. Hold the panel in the box and the
 * answer arrives; a blurred frame is simply the one before the next one.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * AND FROM 26 NOVEMBER THE ANSWER CLEARS ITSELF.
 *
 * Reading used to stop on a result and start again on Clear, and the
 * reason was sound as far as it went: a page that kept scanning would
 * read the next sheet over the answer the sorter is still looking at.
 * But Clear was the Scan button wearing a different hat. It is pressed
 * once per parcel, with the hand that is holding the parcel, and what it
 * announces -- "this one is done, here comes another" -- is something the
 * camera can see for itself.
 *
 * SO THE LOOP NEVER STOPS, AND WHAT STOPS INSTEAD IS THE REPLACING. A
 * read may displace the answer on screen only if NOT ONE of the keys it
 * found was a key that answer came from. Present the same sheet again --
 * steady, tilted, half-read, read twice a second while the sorter reads
 * the name off it -- and every one of those reads overlaps, so nothing
 * moves and no request is sent. Put the next parcel in the box and the
 * keys are wholly different, which is the page seeing the hand-over the
 * Clear press used to have to announce.
 *
 * WHY OVERLAP AND NOT EQUALITY. A panel gives up a number and a doorstep;
 * the next read of the same panel may give up only one of them, because a
 * line went blurred. Equality would call that a new parcel, and the
 * answer would flicker between two readings of one sheet. One key in
 * common is enough to mean "still this one" -- and two parcels that
 * genuinely share a key share a patient, so the card already on screen is
 * already the right card for both.
 *
 * AND AN EMPTY READ CHANGES NOTHING. The sorter tilts the phone to read
 * the name and the box fills with bench. That is not a new parcel and it
 * is not a reason to take the answer away: an answer goes when another
 * answer replaces it, and otherwise it stays until the page is closed.
 *
 * WHAT IS GIVEN UP, SAID PLAINLY. The page can now be wrong about which
 * parcel is in the box -- catch a neighbouring sheet's panel for one
 * frame and the screen moves on to that delivery. It is self-correcting,
 * because the next read of the parcel in hand brings it back, and the
 * patient's name is on every card for exactly this reason. The old
 * design could not be wrong this way; it simply cost a press every time,
 * which is the trade that was asked for and taken.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IT COSTS, ALSO SAID PLAINLY. The camera and a megabyte of
 * WebAssembly work the whole time the page is open rather than for a
 * second per press, which is warm in the hand and real on a battery --
 * and from today the loop no longer stops dead on a result, so that is
 * the whole session rather than bursts of it. Reading drops to half rate
 * while an answer is up (see HOLD), which is the stretch where nobody is
 * waiting on it: the sorter is reading a name and walking a parcel to a
 * pile. It is the right trade for a bench phone on a charger doing one
 * job and the wrong one for a page left open all day, so the page wants
 * closing when the heap is sorted.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PICTURE NEVER LEAVES THE HANDSET.
 *
 * Reading is done in the browser. The frame is drawn to a canvas, read,
 * and dropped; what goes to the server is ten digits in the body of a
 * POST. No image is uploaded, which is the difference between this and
 * the obvious build -- send the photograph to a cloud reader -- because
 * the photograph is of a sheet carrying a patient's name, address and
 * medication, and the agreement signed on 20 November covers an address
 * lookup, not a document reader.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT REMEMBERS NOTHING. No scan history, no counts, no last result. Close
 * the page and it is as if nobody had looked. That is what was asked for
 * and it is also the right answer: a log of who asked about which patient,
 * accumulated at a counter all day, would be a second contact register
 * that somebody would then have to look after.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, why } from '../../lib/api';
import { cameraAdvice } from '../../lib/browser';
import { findPhones, findPlaces, findStreet } from '../../lib/phone-scan';
import { readDigits, readStreet, forgetStrip, scanSupported } from '../../lib/read-sheet';

interface Match {
    orderId: number;
    reference: string;
    patient: string;
    serviceDate: string;
    pharmacy: string;
    serviceType: string;
    status: string;
    handling: string[];
    driver: { username: string; name: string; run: string; stop: number | null } | null;
}

/**
 * A delivery we hold that the person asking is not carrying.
 *
 * Deliberately not a Match with fields missing: there is no patient, no
 * reference and no address in it, and a shared type would let one grow
 * back in by accident. See the second query in modules/uh/sort.ts for
 * why the line is drawn exactly here.
 */
interface OtherRound {
    orderId: number;
    serviceDate: string;
    pharmacy: string;
    status: string;
    driver: { name: string; run: string; stop: number | null } | null;
}

/**
 * One thing off the sheet that a delivery can be found by.
 *
 * A telephone number, or a doorstep -- the house number and the ZIP,
 * printed two lines above the number and in the green box already.
 *
 * THE SECOND ONE EXISTS BECAUSE THE FIRST DOES NOT ALWAYS WORK, and
 * that is a fact about University Health's paper rather than about this
 * code: their spreadsheet sends one phone column, their label prints
 * the patient's contact block, and where those disagree the number a
 * sorter can see is one we were never sent. See the Lookup schema in
 * modules/uh/sort.ts for the measurements that chose the doorstep over
 * the patient's name, and read-sheet.ts for the whitelist it did not
 * have to widen.
 */
type LookupKey = { phone: string } | { house: string; zip: string };

const isPhone = (k: LookupKey): k is { phone: string } => 'phone' in k;

/**
 * One key, written so two of them can be compared.
 *
 * The prefix is not decoration. Without it a doorstep at no. 2105 in ZIP
 * 550147 and the telephone number 210-555-0147 are the same string, and
 * the page would decide a parcel was the previous one on the strength of
 * a coincidence.
 */
const sig = (k: LookupKey): string => (isPhone(k) ? `p:${k.phone}` : `d:${k.house}:${k.zip}`);

/**
 * Between one read and the next.
 *
 * A read is most of a second on a bench handset, so this is not the rate
 * -- it is the breathing room that keeps the main thread free enough for
 * the viewfinder to stay smooth while the worker chews. Long enough to
 * matter, short enough that a sorter holding a sheet steady never waits
 * for it on purpose.
 */
const GAP = 350;

/**
 * Between one read and the next, while an answer is on the screen.
 *
 * SLOWER ON PURPOSE, AND THIS IS THE ONLY THING PAYING FOR THE LOOP THAT
 * NO LONGER STOPS. Nobody is waiting during this stretch: the sorter is
 * reading a name off the screen, finding the pile and putting the parcel
 * in it, which is seconds. Halving the read rate across it halves the
 * handset's share of the work for a delay that cannot be noticed against
 * a parcel being carried across a bench.
 */
const HOLD = 700;

/**
 * How many of the numbers on a panel get looked up.
 *
 * The route takes one at a time, so this is round trips on warehouse
 * wifi with a sorter stood waiting. Two is the real case -- a mobile and
 * a landline -- and three is the headroom for a reader that found an
 * extra. Beyond that the read was bad and more requests will not save
 * it. findPhones ranks the labelled ones first, so the cap cuts the
 * least likely.
 */
const MOST_NUMBERS = 3;

/**
 * How many lookups one read may fire in total.
 *
 * Numbers and doorsteps together, because the cost being bought is
 * round trips on warehouse wifi with a sorter stood waiting and the
 * route does not care which kind each one is. Four is two numbers and
 * two addresses, which is the whole of a RECIPIENT panel; past that the
 * box is holding the sheet rather than the panel and more requests will
 * not rescue the read.
 */
const MOST_KEYS = 4;

const pause = (ms: number) => new Promise((r) => { setTimeout(r, ms); });

/** 210-555-0147 out of 2105550147, for reading back off a screen. */
const pretty = (d: string): string => (d.length === 10
    ? `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`
    : d);

export function Sort({ projectCode }: { projectCode: string }) {
    const video = useRef<HTMLVideoElement | null>(null);
    const stream = useRef<MediaStream | null>(null);

    const [live, setLive] = useState(false);
    const [busy, setBusy] = useState<'' | 'camera' | 'looking'>('');
    const [err, setErr] = useState('');
    /** More than one number on the sheet survived. The sorter picks. */
    /** Every key the sheet gave up, written out, in the order asked. */
    const [asked, setAsked] = useState<string[]>([]);
    /** Whether any of them was a doorstep, which changes what we say
     *  when nothing comes back. */
    const [askedDoor, setAskedDoor] = useState(false);
    /**
     * The cards the street name ruled out, kept so they can be shown.
     *
     * NOT DISCARDED, AND THAT IS THE POINT. A doorstep that found three
     * deliveries and a street name that chose one of them is the machine
     * making a judgement on a camera read of a word. It is a good
     * judgement -- street-match.ts refuses the close ones and was
     * measured setting aside the wrong card zero times in 1,082 -- but
     * the sorter is the one holding the sheet, and a screen that silently
     * showed one card of three would give them no way to notice. They are
     * one press away and already downloaded.
     */
    const [aside, setAside] = useState<Match[]>([]);
    /** Today's answer only. The number's older deliveries wait here. */
    const [older, setOlder] = useState<Match[]>([]);
    /** And the same for the ones on somebody else's round, which are a
     *  different shape and were missed entirely the first time. */
    const [olderOthers, setOlderOthers] = useState<OtherRound[]>([]);
    const [matches, setMatches] = useState<Match[] | null>(null);
    /** Held, but on somebody else's round. Driver only -- no patient. */
    const [otherRounds, setOtherRounds] = useState<OtherRound[]>([]);
    /** The project's today, for marking cards that are not it. */
    const [today, setToday] = useState('');
    /** A read came back with no number in it. Guidance, never an error. */
    const [missed, setMissed] = useState(false);
    /**
     * The keys the answer currently on screen was found by.
     *
     * This is how the page knows a hand-over happened without being told.
     * Empty means nothing has been looked up yet.
     *
     * A REF AND NOT STATE, which is load-bearing: the reading loop is the
     * only thing that reads it, and as state it would be in the loop
     * effect's dependencies and restart the loop on every lookup --
     * cancelling the read in flight and firing a fresh one at a sheet
     * that has already been answered.
     */
    const shown = useRef<Set<string>>(new Set());

    /* THE CAMERA IS STOPPED WHEN THE PAGE GOES, and only then. There is
       no Stop button: this page is the camera, and a control whose whole
       effect is to make the one thing on the screen stop working is a
       control that only gets pressed by accident.

       The cleanup still matters. A track left running holds the hardware,
       and on Android the next app to want it gets nothing -- a sorter who
       leaves this page and then cannot take a photograph has been handed
       a worse problem than the one this solves. */
    const stop = useCallback(() => {
        stream.current?.getTracks().forEach((t) => t.stop());
        stream.current = null;
        setLive(false);
        /* AND THE FRAME GOES WITH THE CAMERA. The strip kept for the
           street tie-breaker is a photograph of a patient's address
           sitting in module memory, and the question it was kept for
           ends when the page does. It used to be let go of on Clear,
           which meant the sorter who simply walked away left it there --
           so this is a stronger promise than the button made, not a
           weaker one. */
        forgetStrip();
    }, []);
    useEffect(() => stop, [stop]);

    const start = useCallback(async () => {
        setErr('');
        setBusy('camera');
        try {
            /* The back camera, because the sheet is on the bench and not
               in front of the sorter's face. `ideal` rather than `exact`:
               a tablet or a laptop at the counter has one camera and
               `exact` would refuse rather than use it. */
            const got = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } },
                audio: false,
            });
            stream.current = got;
            if (video.current) {
                video.current.srcObject = got;
                await video.current.play().catch(() => { /* autoplay, not fatal */ });
            }
            setLive(true);
        } catch (e) {
            /* cameraAdvice knows the one that catches people out: on an
               iPhone the camera is Safari's and nobody else's. */
            const advice = cameraAdvice();
            setErr(`${why(e, 'The camera would not start.')}${advice ? ` ${advice}` : ''}`);
        } finally {
            setBusy('');
        }
    }, []);

    /* IT STARTS ITSELF. The page has one purpose and the first thing
       anybody did on it was press Start, so the press was ceremony. The
       browser still asks for permission the first time, which is the
       prompt that actually matters and is not ours to skip. */
    useEffect(() => { void start(); }, [start]);

    /**
     * Look up every number the sheet offered, and show what comes back.
     *
     * ─────────────────────────────────────────────────────────────────
     * IT USED TO ASK, AND ASKING WAS THE WRONG SHAPE OF SAFE.
     *
     * Two numbers on a panel put a screen in the way: "which one is the
     * patient's?", two buttons, a tap. The reasoning was that guessing
     * between them could put a package in the wrong van. It could -- but
     * a sorter who has just been handed the question cannot answer it
     * either. They are holding a parcel, not the patient's file; the
     * mobile and the landline on that panel look exactly alike to them,
     * so the tap was a coin toss wearing a confirmation's clothes.
     *
     * So nothing is chosen. Every candidate is looked up and every
     * delivery that comes back is shown, each on its own card with the
     * patient named on it. The sorter reads the name against the sheet
     * in their other hand, which is a check they can actually make.
     *
     * THE SAFETY PROPERTY IS UNCHANGED and this is the part worth being
     * precise about: the page still never picks. It went from picking
     * for them badly to not picking at all.
     *
     * ── DEDUPED BY ORDER. Both numbers usually belong to one patient,
     * so both lookups return the same delivery. Two identical cards
     * would read as two packages.
     *
     * ── ONE REQUEST EACH, IN PARALLEL, CAPPED. The route takes one
     * number; four candidates would be four round trips on warehouse
     * wifi with a sorter stood waiting. findPhones ranks the labelled
     * ones first, so the cap takes from the good end.
     */
    const look = useCallback(async (keys: LookupKey[]) => {
        const wanted = keys.slice(0, MOST_KEYS);
        /* WHAT THIS ANSWER IS ABOUT, written down before the first
           request goes out, so that the loop can recognise the same
           sheet coming round again while this one is still loading.

           EVERY key the sheet gave up, not only the ones that fitted
           under MOST_KEYS. The cap is about round trips on warehouse
           wifi; a number dropped for being the fourth is still perfectly
           good evidence that the sheet in the box is this sheet. */
        shown.current = new Set(keys.map(sig));
        setBusy('looking');
        setErr('');
        /* The green-box advice belongs to an empty screen. */
        setMissed(false);
        setMatches(null);
        setOtherRounds([]);
        setToday('');
        setAsked(wanted.map((k) => (isPhone(k) ? pretty(k.phone) : `no. ${k.house} · ${k.zip}`)));
        setAskedDoor(wanted.some((k) => !isPhone(k)));
        setAside([]);
        setOlder([]);
        setOlderOthers([]);
        try {
            /* A POST, and the number is in the BODY. A telephone number
               identifies a patient, and a patient's identifier in a URL
               reaches browser history, proxies and every log that keeps a
               request line. See modules/uh/search.ts on the server. */
            const got = await Promise.all(wanted.map((key) => api<{
                matches: Match[]; today?: string; otherRounds?: OtherRound[];
            }>(
                `/api/projects/${projectCode}/uh/sort/lookup`,
                { method: 'POST', json: key },
            )));
            /* ─────────────── AND THE STREET NAME, IF THERE IS A TIE.
             *
             * A house number and a ZIP find exactly one delivery 78.8%
             * of the time. This is the rest: the street is printed on
             * the same line of the label, read-sheet.ts still has the
             * pixels, and street-match.ts on the server either picks a
             * card outright or declines.
             *
             * ── A SECOND ROUND TRIP, AND ONLY HERE. Reading letters is
             * a second pass of the reader over the strip -- about a
             * second on a warehouse handset -- and the wrong design is
             * to pay it on every scan to save a request on one in
             * fifteen. So it is spent only once the server has said
             * the doorstep was not enough.
             *
             * ── THE SAME PIXELS, NOT A SECOND LOOK AT THE CAMERA. By
             * now the sorter has moved the handset. See lastStrip in
             * read-sheet.ts: a street off one sheet and a doorstep off
             * another would be undetectable and wrong.
             *
             * ── AND NOTHING HERE CAN FAIL LOUDLY. readStreet returns ''
             * for a reader that will not start, findStreet returns ''
             * when it cannot tell which line is the address, and both
             * leave `rounds` exactly as it was. The sorter gets the
             * cards the doorstep found, which is what they got before
             * this existed. */
            let rounds = got;
            let setAsideTo: Match[] = [];
            const tieAt = wanted.findIndex((k, i) => !isPhone(k)
                && (got[i]?.matches.length ?? 0) > 1);
            if (tieAt >= 0) {
                const door = wanted[tieAt] as { house: string; zip: string };
                const street = findStreet(await readStreet(), door.house);
                if (street !== '') {
                    const again = await api<{
                        matches: Match[]; today?: string; otherRounds?: OtherRound[];
                        narrowedBy?: string | null;
                    }>(
                        `/api/projects/${projectCode}/uh/sort/lookup`,
                        { method: 'POST', json: { ...door, street } },
                    );
                    if (again.narrowedBy === 'street') {
                        const kept = new Set(again.matches.map((m) => m.orderId));
                        /* HELD, NOT SHOWN YET: the day has not been chosen
                           at this point in the function, and these have to
                           be cut to it like everything else. Setting the
                           state here put the street tie-breaker's own cards
                           on the screen unnarrowed, so "Show all 3" could
                           hand back a date the rule had just excluded --
                           the one way left to get another day onto this
                           page. Filtered below, where the day exists. */
                        setAsideTo = (got[tieAt]?.matches ?? [])
                            .filter((m) => !kept.has(m.orderId));
                        rounds = got.map((g, i) => (i === tieAt ? again : g));
                    }
                }
            }

            const byOrder = new Map<number, Match>();
            for (const one of rounds) for (const m of one.matches) byOrder.set(m.orderId, m);
            /* ── AND THE ONES THAT ARE NOT THIS DRIVER'S, deduped the
               same way and for the same reason: a mobile and a landline
               are two lookups and usually one patient, so the same
               package comes back on both. Built here rather than after
               the narrowing because the narrowing needs it: see below. */
            const byOther = new Map<number, OtherRound>();
            for (const one of rounds) {
                for (const m of one.otherRounds ?? []) byOther.set(m.orderId, m);
            }
            /* NEWEST FIRST ACROSS BOTH NUMBERS. Each lookup comes back in
               date order, but a mobile and a landline are two lookups and
               merging them by order id would interleave the dates. The
               package in somebody's hand is the most likely to be recent,
               so that one goes at the top. */
            /* ──────────── TODAY'S, WHEN THERE IS A TODAY'S ────────────
             *
             * A number at the bench answers with every delivery that
             * number has ever had. A patient on a monthly repeat gives
             * back today's card and two from November, and the sorter
             * reads three dates to find the package in their hand.
             *
             * So today's are shown and the rest wait in `older`, one
             * press away, exactly as the street tie-breaker does.
             *
             * THIS IS NOT A DATE WINDOW, and it must not become one. The
             * window the server used to apply was removed on 25 November
             * because it answered "no such delivery" about deliveries we
             * were holding, and two hours went on hunting a bug that was
             * that rule working as designed. The guard is the fallback:
             * nothing dated today means the whole answer, unchanged.
             * Tomorrow's package, or yesterday's that never went out,
             * comes back exactly as it did before. What no longer comes
             * back on top of it is November.
             *
             * It is done here and not in the server on purpose. The
             * server still answers with everything it holds, so no scope,
             * no audit line and no other caller changes shape -- this is
             * a sorting bench deciding what to put in front of somebody,
             * not a rule about what exists. */
            const dated = rounds.find((g) => typeof g.today === 'string')?.today ?? '';
            const all = [...byOrder.values()]
                .sort((a, b) => b.serviceDate.localeCompare(a.serviceDate));
            /* ── ONE DATE'S WORTH, AND TODAY'S WHEN THERE IS A TODAY'S ──
             *
             * First try was today-or-everything, and everything is what a
             * bench actually got: scanning a repeat patient on 15 December
             * returned 12-14, 11-17 and 11-04, none of them today, so the
             * fallback handed back all three -- which is the pile this was
             * asked to stop.
             *
             * "No card dated today" is not a reason to show November. The
             * package in somebody's hand is overwhelmingly the newest one,
             * so when today has nothing the newest date present takes its
             * place and the rest go behind the button with the others.
             *
             * `all` is sorted newest-first directly above, so all[0] is
             * that date.
             *
             * THE 25 NOVEMBER GUARD IS UNCHANGED and is now structural
             * rather than conditional: a date is only ever chosen from
             * dates that are actually in the answer, so a non-empty answer
             * cannot narrow to an empty one. That is the rule the removed
             * server-side window broke, and nothing here can break it --
             * there is no date in this code that did not arrive in a card.
             *
             * NO `today` IS NOT NARROWING AGAINST ''. An older server, or
             * a project without a timezone, sends nothing; `serviceDate
             * !== ''` is true of every card, which on the first attempt
             * put the whole answer in `older` and grew a button on a page
             * whose contract is that it has none. */
            /* ── AND THE OTHER LIST, WHICH IS THE ONE THE BENCH SAW ────
             *
             * This narrowed `matches` alone twice, and both times the
             * screen reported from the bench was unchanged -- because
             * every card on it said "not your round". A courier scanning
             * the heap is scoped to their own work, so a package held for
             * one of the other thirty-four drivers comes back on the thin
             * list instead, and the thin list draws when `matches` is
             * empty. Which, for that scan, it was. The narrowing was real
             * and was being applied to nothing.
             *
             * So the day is chosen across BOTH lists and both are cut to
             * it. The two render exclusively, but only one of them has to
             * be non-empty for a date to exist, and picking the day from
             * `matches` alone would leave the thin list unnarrowed in
             * exactly the case where it is the only thing on screen. */
            const others = [...byOther.values()]
                .sort((a, b) => b.serviceDate.localeCompare(a.serviceDate));
            const everyDate = [...all, ...others].map((m) => m.serviceDate);
            /* ── TODAY, AND ONLY TODAY. 17 December 2026.
             *
             * The newest-date fallback above is gone. A bench scanning on
             * the 17th was being handed a card dated the 14th -- correctly,
             * by the rule as written, because the number had nothing today
             * and the newest it had was the 14th. The rule was wrong about
             * what a sorting bench is for. The only question being asked at
             * that table is "does this package belong in today's piles",
             * and the answer for a 14th is no, however recent it is.
             *
             * THE 25 NOVEMBER GUARD IS NOT WEAKENED, and this is the part
             * worth being careful about, because it is the same shape as
             * the bug that cost two hours: a scanner that says "no such
             * delivery" about a delivery we are holding is indistinguishable
             * at the bench from a bad read.
             *
             * What that guard actually requires is that the ANSWER is never
             * narrowed to nothing in silence -- not that an old card is put
             * in front of somebody. So the narrowing stays here on the
             * screen, the server still answers with everything it holds, the
             * count of what is not shown is still printed, and the screen
             * says in as many words that the number HAS deliveries and none
             * of them is today. That is a different sentence from "we have
             * no delivery at all", and the two must never be confused again:
             * see the alert below, which used to fire for both.
             *
             * NO `today` IS STILL NOT NARROWING AGAINST ''. An older server,
             * or a project without a timezone, sends nothing; narrowing to
             * '' would empty a good answer. There the newest date stands in
             * exactly as before, because without a today there is no such
             * thing as "not today". */
            const day = dated !== ''
                ? dated
                : everyDate.reduce((a, b) => (b > a ? b : a), '');

            setMatches(all.filter((m) => m.serviceDate === day));
            setOlder(all.filter((m) => m.serviceDate !== day));
            setOtherRounds(others.filter((m) => m.serviceDate === day));
            setOlderOthers(others.filter((m) => m.serviceDate !== day));
            /* The tie-breaker's set-aside cards, cut to the same day. One
               that is not today's is not "behind a button": it is gone,
               and counted with the rest of the number's other dates. */
            setAside(setAsideTo.filter((m) => m.serviceDate === day));
            setToday(rounds.find((g) => typeof g.today === 'string')?.today ?? '');
        } catch (e) {
            setErr(why(e, 'That number could not be looked up.'));
        } finally {
            setBusy('');
        }
    }, [projectCode]);

    /* There is something on screen to act on. Reading does NOT stop for
       it -- see the loop below, which keeps reading and simply refuses to
       replace an answer with another reading of the sheet that produced
       it. This only chooses what the status line says. */
    const settled = matches !== null;

    /* ─────────────────────────── THE READING LOOP.
     *
     * One read at a time, never overlapping: the worker is single and a
     * second call would queue behind the first anyway, so firing on a
     * timer rather than awaiting would only build a backlog that keeps
     * answering with frames from ten seconds ago.
     *
     * `cancelled` rather than clearing a timer, because the await in the
     * middle can outlive the effect -- a sorter who navigates away mid
     * read must not come back to a setState on a dead component, and a
     * lookup must not fire for a page nobody is on.
     */
    useEffect(() => {
        if (!live || err !== '' || !scanSupported()) return undefined;
        let cancelled = false;

        const run = async () => {
            while (!cancelled) {
                const el = video.current;
                /* The camera is attached but has not painted yet. Waiting
                   is the whole remedy; it is not worth a word on screen. */
                if (!el || el.videoWidth === 0) {
                    await pause(GAP);
                    continue;
                }
                try {
                    const text = await readDigits(el);
                    if (cancelled) return;
                    /* BOTH KEYS OFF ONE READ, and both looked up
                       rather than the doorstep being held back for
                       when the number fails. Holding it back would
                       cost a second round trip on exactly the sheets
                       this was built for -- the ones where the number
                       on the label is not the number we were sent --
                       and those are not the rare case at this
                       contract. Duplicates collapse by order id. */
                    const keys: LookupKey[] = [
                        ...findPhones(text).slice(0, MOST_NUMBERS).map((c) => ({ phone: c.digits })),
                        ...findPlaces(text).map((d) => ({ house: d.house, zip: d.zip })),
                    ];
                    /* ── THE ONE DECISION THIS PAGE MAKES ON ITS OWN.
                       Anything the sheet gave up goes straight through,
                       however many there were -- see look() for why two
                       numbers are no longer a question put to the
                       sorter -- but only when it is a DIFFERENT sheet.

                       A read sharing even one key with the answer
                       already up is the same parcel still in the box,
                       and the right response is to do nothing at all:
                       no request, no flicker, and above all no clearing
                       of a name somebody is halfway through reading. */
                    if (keys.length > 0 && !keys.some((k) => shown.current.has(sig(k)))) {
                        await look(keys);
                    } else if (keys.length === 0 && shown.current.size === 0) {
                        /* Guidance only while the screen is otherwise
                           blank. "Fill the green box" is poor advice to
                           somebody who has what they came for and is
                           looking straight at it. */
                        setMissed(true);
                    }
                } catch (e) {
                    if (cancelled) return;
                    /* A READER THAT WILL NOT START DOES NOT GET TRIED
                       SIXTY TIMES A MINUTE. This is the blocked worker,
                       the missing core, the browser without WebAssembly:
                       none of them get better by being asked again, and
                       the loop would bury the handset. It is reported
                       once and the loop ends. */
                    setErr(why(e, 'The reader could not start.'));
                    return;
                }
                await pause(shown.current.size > 0 ? HOLD : GAP);
            }
        };

        void run();
        return () => { cancelled = true; };
    }, [live, err, look]);

    return (
        <div className="izy-sort">
            <header className="izy-sort-head">
                <h1>Sort a package</h1>
                <p className="izy-muted">
                    Hold the RECIPIENT panel in the green box. It reads by itself. Nothing is saved.
                </p>
            </header>

            {err !== '' && <div className="izy-alert error" role="alert">{err}</div>}

            {/* ── THE VIEWFINDER, which is most of the screen on purpose. */}
            <div className="izy-sort-view">
                <video
                    ref={video}
                    playsInline
                    muted
                    autoPlay
                    aria-label="Camera"
                    style={{ display: live ? 'block' : 'none' }}
                />
                {!live && (
                    <div className="izy-sort-off">
                        <p>Camera off</p>
                    </div>
                )}
                {/* The guide. A sorter who fills this with the RECIPIENT box
                    gives the reader a handful of characters instead of a
                    page of them, which is the difference between an answer
                    in under a second and a wrong one. It also keeps our own
                    number, printed large at the top of every sheet, out of
                    the frame entirely. */}
                {live && <div className="izy-sort-guide" aria-hidden="true" />}
            </div>

            {/* ── WHAT IT IS DOING, AND NOTHING TO PRESS.

                A page that reads by itself has to say so, or a sorter
                holding a sheet perfectly still in front of a silent
                screen concludes it is broken and goes looking for the
                button that is no longer there. This line is the whole
                of the feedback and it is never an alert: a read that
                found nothing is the ordinary state between two sheets,
                not a fault, and an error that flashes four times a
                second teaches people to ignore errors. */}
            <div className="izy-sort-do">
                {live ? (
                    <p className="izy-sort-state" role="status">
                        {busy === 'looking'
                            ? 'Looking that number up…'
                            : settled
                                ? 'Hold the next package in the box.'
                                : missed
                                    ? 'Fill the green box with the RECIPIENT panel, hold the sheet '
                                        + 'flat, and keep it still.'
                                    : 'Reading…'}
                    </p>
                ) : (
                    /* Only when there is no camera to read with -- a refused
                       permission, or another app holding it. Not a Start
                       button in the ordinary case: the page starts itself. */
                    <button
                        type="button"
                        className="izy-btn big"
                        disabled={busy !== ''}
                        onClick={() => { void start(); }}
                    >
                        {busy === 'camera' ? 'Starting…' : 'Try the camera again'}
                    </button>
                )}
            </div>

            {!scanSupported() && (
                <p className="izy-muted izy-sort-note">
                    This browser cannot run the reader. Open the page in Chrome on the bench phone.
                </p>
            )}

            {matches !== null && (
                <div className="izy-sort-out">
                    <div className="izy-sort-asked">
                        {/* EVERY NUMBER THAT WAS ASKED, not the one that
                            answered. A sorter checking a surprising
                            result needs to see what the camera took off
                            the sheet, and a panel with two numbers on it
                            is now two lookups behind one answer.

                            AND NOTHING TO PRESS BESIDE IT. There was a
                            Clear button here until 26 November; the next
                            parcel in the box is what clears this now. */}
                        <span className="izy-muted">Looked up</span>
                        {' '}{asked.join(' · ')}
                    </div>

                    {/* ONLY WHEN BOTH LISTS ARE EMPTY, and that condition is
                        the point of this release. It used to fire whenever
                        the caller's own scope found nothing, which for a
                        driver sorting a heap of other people's packages was
                        nearly every scan -- so the sentence that means "bad
                        read" was being shown about deliveries we hold and
                        could name the driver for. Now it means what it says:
                        nothing in the contract carries that number. */}
                    {matches.length === 0 && otherRounds.length === 0
                        && older.length + olderOthers.length > 0 && (
                        /* ── IT HAS DELIVERIES. NONE OF THEM IS TODAY.
                           
                           This is the sentence the bench needs and the one
                           the page could not say until 17 December 2026: it
                           either showed an old card as though it were the
                           answer, or -- once today became the only day shown
                           -- would have fallen through to "no delivery at
                           all", which is the 25 November failure wearing a
                           different hat. The number read fine. The package
                           is just not for today's piles. */
                        <p className="izy-alert warn" role="status">
                            Nothing for this number <strong>today</strong>
                            {today !== '' && <>{' '}({today})</>}.
                            {' '}
                            {older.length + olderOthers.length === 1
                                ? 'It has one delivery on another date.'
                                : `It has ${older.length + olderOthers.length} deliveries on other dates.`}
                            {' '}This package does not belong in today&rsquo;s piles &mdash;
                            set it aside and tell dispatch.
                        </p>
                    )}

                    {matches.length === 0 && otherRounds.length === 0
                        && older.length + olderOthers.length === 0 && (
                        <p className="izy-alert warn" role="status">
                            {askedDoor
                                /* The address was read too, so "check the
                                   digits" is no longer the whole advice:
                                   the panel was understood and nothing we
                                   hold matches any of it. */
                                ? <>We have no delivery at all on this account matching what the
                                    camera read. Check it against the sheet.</>
                                : <>We have no delivery at all with
                                    {' '}{asked.length === 1 ? 'that number' : 'either number'} on
                                    this account. Check the digits against the sheet.</>}
                        </p>
                    )}

                    {matches.map((m) => (
                        <Found key={m.orderId} m={m} />
                    ))}

                    {/* ── AND SAY SO WHEN THE STREET NAME DID THE CHOOSING.
                        A doorstep that found three deliveries and a street
                        name that picked one of them is the machine making a
                        judgement on a camera read of a word. It is a good
                        judgement and it was measured -- see street-match.ts
                        -- but the person holding the sheet is the one who
                        can check it, and a screen that quietly showed one
                        card of three would give them nothing to check
                        against. So it owns up, and the others are one press
                        away and already downloaded. */}
                    {aside.length > 0 && (
                        <p className="izy-sort-narrowed" role="status">
                            <span className="izy-muted">
                                {aside.length === 1
                                    ? 'One other delivery shares this house number and ZIP. '
                                    : `${aside.length} other deliveries share this house number and ZIP. `}
                                The street name on the sheet matched this one.
                            </span>
                            {' '}
                            <button
                                type="button"
                                className="izy-btn secondary small"
                                onClick={() => {
                                    /* Appended, not re-fetched: these came
                                       back with the first lookup and the
                                       sorter is stood waiting. */
                                    setMatches((was) => [...(was ?? []), ...aside]
                                        .sort((a, b) => b.serviceDate.localeCompare(a.serviceDate)));
                                    setAside([]);
                                }}
                            >
                                {aside.length === 1 ? 'Show it too' : `Show all ${aside.length + matches.length}`}
                            </button>
                        </p>
                    )}

                    {/* THE SAME BARGAIN AS THE TIE-BREAKER ABOVE: the
                        screen narrowed, so the screen says so, and the
                        rest are one press away and already downloaded.
                        A sorter who expected four cards and sees one is
                        entitled to know the other three still exist --
                        otherwise this reads as data that went missing. */}
                    {/* ── THE COUNT, AND NO WAY TO OPEN IT ──────────────
                        Asked for on 15 December 2026, once the narrowing
                        was working: the button went. A bench wants the
                        package in their hand, and a control that puts
                        November back on the screen is a control that
                        gets pressed by accident.

                        THE SENTENCE STAYS, and it is not decoration. A
                        sorter who expected four cards and sees one has
                        to be able to tell "narrowed" from "lost", and
                        this is the only thing on the screen that says
                        which. Saying how many exist costs a line and
                        answers the question before it is asked.

                        They are still reachable -- by date on History,
                        or by looking the delivery up -- just not from
                        here, where the only question is which package
                        is being held right now. */}
                    {older.length + olderOthers.length > 0 && (
                        <p className="izy-muted izy-small">
                            {older.length + olderOthers.length === 1
                                ? 'This number has one older delivery. '
                                : `This number has ${older.length + olderOthers.length} older deliveries. `}
                            {/* ONE READING ONLY, since 17 December 2026.
                                This said "Showing the most recent" when
                                nothing was dated today, which was true of
                                the screen and read at a bench as though the
                                most recent were the answer. Today is the
                                only thing shown now, so the line says that
                                and nothing else. */}
                            {matches.length + otherRounds.length > 0
                                ? 'Showing today\u2019s only.'
                                : 'None of them is today.'}
                        </p>
                    )}

                    {/* ONLY WHEN THEIR OWN ROUND HAD NOTHING. The server
                        does not send any in that case either, and this is
                        the belt to its braces: a sorter looking at the
                        delivery they are carrying must not also be looking
                        at somebody else's, because at a bench those read as
                        two packages for one patient. */}
                    {matches.length === 0 && otherRounds.map((m) => (
                        <OnAnotherRound key={m.orderId} m={m} />
                    ))}
                </div>
            )}
        </div>
    );
}

/**
 * A package we hold that this person is not carrying.
 *
 * THE WHOLE CARD IS THE DRIVER'S NAME, because that is the only thing
 * the sorter cannot read off the sheet in their other hand. There is no
 * patient on it and no reference, on purpose and not for want of room:
 * see the second query in modules/uh/sort.ts.
 *
 * It says so in words as well as by being a different card. A sorter who
 * takes this for their own work puts a package on their own trolley, and
 * "not yours" is a cheaper thing to print than that is to unwind.
 */
function OnAnotherRound({ m }: { m: OtherRound }) {
    return (
        <article className="izy-sort-card is-elsewhere">
            <p className="izy-sort-when izy-sort-date">
                <span className="izy-pill">not your round</span>
                {' '}<span className="izy-pill ok">{m.serviceDate}</span>
            </p>
            {m.driver ? (
                <strong className="izy-sort-driver">{m.driver.name}</strong>
            ) : (
                <strong className="izy-sort-driver none">Not assigned yet</strong>
            )}
            {m.driver && m.driver.stop !== null && (
                <span className="izy-muted">{m.driver.run} · stop {m.driver.stop}</span>
            )}
            {!m.driver && (
                <span className="izy-muted">
                    Nobody is carrying this one. Leave it out of the piles and tell dispatch.
                </span>
            )}
            {/* The counter, so a sorter working two of them knows which
                trolley. Not the patient: that is on the sheet. */}
            {m.pharmacy !== '' && <span className="izy-muted">{m.pharmacy}</span>}
        </article>
    );
}

/**
 * One delivery that matched, as the bench reads it.
 *
 * ONLY TODAY'S REACH THIS, since 17 December 2026. It was a mark and
 * not a filter for three weeks -- every match shown, the old ones
 * wearing the date -- because the server's date window had been removed
 * for saying "no such delivery" about deliveries we hold, and a mark
 * cannot make that mistake. The mark was not enough. A bench on the
 * 17th was handed a card dated the 14th, correctly marked, and the
 * complaint was not that it was unlabelled but that it was there at all.
 *
 * The narrowing that replaced it is on the screen and not in the server,
 * and the count of what is not shown is printed beside it, so the thing
 * the 25 November guard exists to prevent still cannot happen: a number
 * with deliveries is never answered as a number with none.
 */
function Found({ m }: { m: Match }) {
    return (
        <article className="izy-sort-card">
            {/* THE DATE, ON EVERY CARD, ALWAYS. It was printed only on
                cards that were not today's, beside a "not today" pill --
                which means the date was absent from exactly the cards a
                sorter acts on, and present only as part of a warning. A
                bench asked for it on the card they are putting in the
                pile, and they were right to: "this card has no date on
                it" is a thing you have to know the rule to read, and the
                sorter who does not know the rule reads nothing at all.
                Now it is a plain statement on every card.

                The pill is gone with it, and could not be reached anyway:
                nothing but today's date reaches this component. */}
            <p className="izy-sort-when izy-sort-date">
                <span className="izy-pill ok">{m.serviceDate}</span>
            </p>
            {/* THE ANSWER, IN THE BIGGEST TYPE ON THE PAGE. It
                is read at arm's length over a trolley. */}
            {m.driver ? (
                <strong className="izy-sort-driver">{m.driver.name}</strong>
            ) : (
                <strong className="izy-sort-driver none">Not assigned yet</strong>
            )}
            {m.driver && m.driver.stop !== null && (
                <span className="izy-muted">
                    {m.driver.run} · stop {m.driver.stop}
                </span>
            )}
            {/* Unconditional since 17 December 2026. This was suppressed on
                a card that was not today's, which was right while old cards
                were shown: "tell dispatch" about an unassigned delivery from
                September is a job nobody has. Only today's reach this now,
                and an unassigned delivery today is exactly what dispatch
                needs to hear about. */}
            {!m.driver && (
                <span className="izy-muted">
                    Nobody is carrying this one. Leave it out of the piles and tell dispatch.
                </span>
            )}
            {/* Enough to be sure it is the package in hand.
                The patient is named because a four-digit
                match is not unique and the sheet in the
                sorter's other hand has the name on it. No
                address: that is on the sheet too, and a
                screen in a warehouse is read over more
                shoulders than a sheet is. */}
            <dl className="izy-sort-facts">
                <div><dt>Patient</dt><dd>{m.patient}</dd></div>
                <div><dt>Pharmacy</dt><dd>{m.pharmacy}</dd></div>
                {/* The date was here, fourth of five rows in a definition
                    list, and it is why a bench could say the date was not
                    shown while it was on the card the whole time. It now
                    leads the card instead. Printing it in both places is
                    not twice as clear: it invites the reading that the two
                    are different dates. */}
                {m.reference !== '' && <div><dt>Ref</dt><dd>{m.reference}</dd></div>}
                <div><dt>State</dt><dd>{m.status}</dd></div>
            </dl>
            {m.handling.length > 0 && (
                <p className="izy-sort-flags">
                    {m.handling.map((f) => <span key={f} className="izy-pill warn">{f}</span>)}
                </p>
            )}
        </article>
    );
}
