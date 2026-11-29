/* Splitting a counter's list between the drivers standing at it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS REPLACES, WHICH IS NOT A CONVENIENCE.
 *
 * Until now dispatch downloaded the day's list, pasted it into an external
 * chat assistant -- every patient name, address and telephone number on it
 * -- asked for clusters by zone and ZIP, downloaded one spreadsheet per
 * driver, and imported them back one at a time. The clustering was the
 * small part. The part that mattered is that a day of protected health
 * information left the building to get it, every day.
 *
 * It all happens here now, and nothing is sent anywhere.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT OPENS WHERE DOWNLOAD USED TO BE, on every imported row.
 *
 * Clustering needs ORDERS, and a list handed over is a file until somebody
 * imports it -- so the first cut put this on the import outcome, the one
 * moment when the pharmacy, the service date and the orders are all known.
 * That control lasted about thirty seconds: reload, or come back to a list
 * imported an hour ago, and there was no way in. It now sits on each row
 * of Recent imports, in place of the Download link rather than beside it,
 * because Download was the first move in the routine this replaces.
 *
 * It is NOT the "plan the wave" panel that was built on the board twice and
 * removed twice. That one proposed runs for nine counters at once and had
 * its own courier picker. This is one counter's list, the drivers mapped to
 * that counter who are on shift, and the same POST the dispatcher's own
 * click makes.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * NOTHING IS WRITTEN UNTIL "ASSIGN".
 *
 * Pressing Cluster asks the server for a split and draws it. No run exists,
 * no order moves, and closing the dialog costs nothing. That matters
 * because the split is a judgement: a dispatcher who knows one driver is
 * slow today should be able to look, disagree, tick a different set and
 * look again, without undoing anything.
 */

import { useCallback, useEffect, useState } from 'react';
import { api, why, ApiError } from '../../lib/api';
import { Loading } from '../../app/Loading';
import { DownloadIcon, ImageIcon } from '../../app/Icons';
import { roundImage, roundImageName, saveBlob, type RoundStop } from '../../lib/round-image';

interface Driver {
    username: string;
    name: string;
    homeSiteId: number | null;
    onShift: boolean;
}

interface Round {
    orderIds: number[];
    stops: number;
    /** 'nearest' = driving order from the pharmacy. 'due' = by deadline. */
    /* 'grouped' since 29 November 2026: nearest first, finishing each
       postcode before moving to the next closest one. 'nearest' is still
       produced by other callers. */
    ordering?: 'nearest' | 'due' | 'grouped';
    /** Minutes the round is likely to take, from the project's own median
     *  stop time. Null when there is too little history to measure one. */
    estimatedMinutes?: number | null;
    /** Straight-line miles for the whole round. Null in deadline order. */
    driveMiles?: number | null;
    zips: string[];
    siteIds: number[];
    earliestDueAt: string | null;
    spreadMiles: number | null;
    stretched: boolean;
    courier: { username: string; name: string; why: 'home' | 'floater' | 'cover' } | null;
}

interface Split {
    serviceDate: string;
    site: { id: number; code: string; name: string };
    rounds: Round[];
    urgent: number[];
    notes: string[];
    /** The median minutes per stop the hours column is built from. */
    minutesPerStop?: number | null;
    /** What the Hours column was actually built from. 'measured' prices
     *  the round's own miles; 'per-stop' is stops x median and cannot see
     *  how spread a round is. */
    hoursBasis?: 'measured' | 'per-stop' | 'none';
    /** Which engine produced this split: 'road' is Google seeing every
     *  doorstep, 'zip' groups by postcode. Drawn, unlike `notes`. */
    engine: 'zip' | 'road';
}

/** "6h 10m", or "45m" under the hour.
 *
 *  HOURS AND MINUTES RATHER THAN "6.2 h", because the question a
 *  dispatcher is answering is "can this person be back by five", and
 *  nobody converts a decimal in their head at half past six in the
 *  morning. Rounded to the minute: the estimate is a median over four
 *  weeks and a figure like "6h 11.4m" would claim a precision it has not
 *  got. */
function hoursOf(minutes: number): string {
    const whole = Math.max(0, Math.round(minutes));
    const h = Math.floor(whole / 60);
    const m = whole % 60;
    if (h === 0) return `${m}m`;
    return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function ClusterDialog({ projectCode, site, serviceDate, onClose, onDone }: {
    projectCode: string;
    site: { id: number; code: string; name: string };
    serviceDate: string;
    onClose: () => void;
    /** Told when runs were created, so the screen behind can refresh. */
    onDone: (runs: number) => void;
}) {
    const [drivers, setDrivers] = useState<Driver[] | null>(null);
    /** Set when the drivers listed are mapped to no counter at all. */
    const [unmapped, setUnmapped] = useState(false);
    /** This counter's own drivers who have not started a shift. */
    const [resting, setResting] = useState(0);
    const [ticked, setTicked] = useState<string[]>([]);
    const [split, setSplit] = useState<Split | null>(null);
    const [busy, setBusy] = useState<'' | 'drivers' | 'cluster' | 'assign'>('drivers');
    const [err, setErr] = useState('');
    const [assigned, setAssigned] = useState(false);
    /* THE RUN IDS, BECAUSE A DRIVER'S SHEET IS A RUN'S SHEET.
       Keyed by driver, because that is what the row on screen knows.
       Before this the Excel link went to the runs REGISTER filtered to
       one courier and one day, which is a file of run metadata with a
       COUNT of stops in it -- the right filter on the wrong file, so it
       downloaded cleanly and told the dispatcher nothing. */
    const [runOf, setRunOf] = useState<Record<string, number>>({});
    /* WHOSE PICTURE IS BEING DRAWN. A username rather than a boolean,
       because the label has to change on the button that was pressed and
       not on all of them -- a dispatcher downloading four rounds in a row
       needs to see which one they are waiting for. */
    const [drawing, setDrawing] = useState('');

    /* WHO IS STANDING HERE, which is a shorter question than it was.
       The server answers with the drivers mapped to this counter who are
       on shift, and nobody else -- not the thirty-five names on the
       contract, not the people mapped elsewhere, not the ones who have
       not tapped Go on shift. The roster read is the planner's, so
       "whose pharmacy is this" is answered in one place rather than
       two. */
    useEffect(() => {
        let gone = false;
        (async () => {
            try {
                /* The same endpoint that does the splitting, asked without
                   any drivers: it answers with who could carry it. Reading
                   them from /runs/propose instead was the first attempt and
                   was wrong -- that roster is deliberately stripped to what
                   staffProposal takes and carries no shift state, so every
                   driver came back looking off shift. */
                const got = await api<{ drivers: Driver[]; unmapped?: boolean; restingHere?: number }>(
                    `/api/projects/${projectCode}/uh/runs/split`
                    + `?site=${encodeURIComponent(site.code)}&serviceDate=${serviceDate}`,
                );
                if (gone) return;
                const list = got.drivers ?? [];
                setDrivers(list);
                setUnmapped(got.unmapped === true);
                setResting(got.restingHere ?? 0);
                /* ALL OF THEM, TICKED. Everybody on this list is mapped
                   here and on shift, so the default answer is everybody
                   and the dispatcher unticks the exceptions. Untick is a
                   smaller job than tick when the usual day is "all of
                   them". */
                setTicked(list.map((d) => d.username));
            } catch (e) {
                if (!gone) setErr(why(e, 'Could not read the driver list.'));
            } finally {
                if (!gone) setBusy('');
            }
        })();
        return () => { gone = true; };
    }, [projectCode, site.code, serviceDate]);

    /* Escape closes, like every other dialog on this site. */
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [onClose]);

    const cluster = useCallback(async () => {
        setBusy('cluster');
        setErr('');
        setSplit(null);
        try {
            const got = await api<Split>(
                `/api/projects/${projectCode}/uh/runs/split`
                + `?site=${encodeURIComponent(site.code)}&serviceDate=${serviceDate}`
                + `&couriers=${encodeURIComponent(ticked.join(','))}`,
            );
            setSplit(got);
        } catch (e) {
            setErr(why(e, 'The list could not be clustered.'));
        } finally {
            setBusy('');
        }
    }, [projectCode, site.code, serviceDate, ticked]);

    const assign = useCallback(async () => {
        if (!split) return;
        setBusy('assign');
        setErr('');
        try {
            const out = await api<{
                runs: Array<{ id: number; courierUsername: string }>;
                rejected: unknown[];
            }>(
                `/api/projects/${projectCode}/uh/runs/split/apply`,
                {
                    method: 'POST',
                    json: {
                        serviceDate: split.serviceDate,
                        siteId: split.site.id,
                        rounds: split.rounds
                            .filter((r) => r.courier !== null)
                            .map((r) => ({ courierUsername: r.courier!.username, orderIds: r.orderIds })),
                    },
                },
            );
            setRunOf(Object.fromEntries(out.runs.map((r) => [r.courierUsername, r.id])));
            setAssigned(true);
            onDone(out.runs.length);
        } catch (e) {
            /* A stale split is the interesting failure: somebody took an
               order between clustering and accepting. The server refuses
               the whole thing rather than half-applying it, so the honest
               thing here is to say that and offer another go. */
            setErr(e instanceof ApiError && e.code === 'split.stale'
                ? `${e.message} Press Cluster again.`
                : why(e, 'The rounds could not be created.'));
        } finally {
            setBusy('');
        }
    }, [projectCode, split, onDone]);

    /* ─── THE SAME ROUND, AS A PICTURE.
     *
     * The Excel button beside this one is for the desk. This one is for
     * the handset: a .xlsx on an Android phone is a prompt to install
     * something, and a PNG opens in the message it arrived in.
     *
     * The stops come from the run's own endpoint rather than from `split`
     * above, because `split` carries order IDS and counts -- it never had
     * a name or an address in it, and reading them from the run is also
     * what puts the read in the audit log. Drawing happens in
     * lib/round-image; everything this function does is fetch, name the
     * file and report a failure in the dialog's own error strip rather
     * than in a console nobody has open.
     */
    const picture = useCallback(async (round: Round) => {
        const who = round.courier;
        if (!who) return;
        const runId = runOf[who.username];
        if (runId === undefined) return;

        setDrawing(who.username);
        setErr('');
        try {
            const run = await api<{ stops?: RoundStop[] }>(
                `/api/projects/${projectCode}/uh/runs/${runId}`,
            );
            const png = await roundImage(
                {
                    driver: who.name,
                    site: site.name,
                    serviceDate,
                    ...(round.ordering === undefined ? {} : { ordering: round.ordering }),
                },
                run.stops ?? [],
            );
            saveBlob(png, roundImageName(who.name, serviceDate));
        } catch (e) {
            setErr(why(e, `${who.name}’s round could not be drawn as a picture.`));
        } finally {
            setDrawing('');
        }
    }, [projectCode, runOf, site.name, serviceDate]);

    const flip = (username: string) => {
        setSplit(null);
        setTicked((was) => (was.includes(username)
            ? was.filter((u) => u !== username)
            : [...was, username]));
    };

    const here = drivers ?? [];

    return (
        <div className="izy-modal-back" role="presentation" onMouseDown={onClose}>
            <div
                className="izy-modal izy-cluster"
                role="dialog"
                aria-modal="true"
                aria-label={`Cluster the ${site.name} list`}
                onMouseDown={(e) => e.stopPropagation()}
            >
                <div className="izy-cluster-head">
                    <div>
                        <h2>Cluster this list between drivers</h2>
                        <p className="izy-muted">{site.name} · {serviceDate}</p>
                    </div>
                    <button type="button" className="izy-btn secondary small" onClick={onClose}>Close</button>
                </div>

                {err !== '' && <div className="izy-alert error" role="alert">{err}</div>}

                {busy === 'drivers' && <Loading label="Reading the driver list" />}

                {drivers !== null && (
                    <>
                        <div className="izy-cluster-who">
                            <h3>On shift at {site.name}</h3>
                            {/* NOBODY, AND WHY NOBODY. An empty box with no
                                sentence under it reads as a broken screen.
                                These two cases have different answers --
                                one is "wait for somebody to start their
                                shift", the other is "go and set the home
                                pharmacies" -- and a dispatcher who cannot
                                tell them apart will ring us about it. */}
                            {here.length === 0 && (
                                <p className="izy-alert warn" role="status">
                                    {resting > 0
                                        ? `Nobody mapped to ${site.name} has started a shift yet. `
                                          + `${resting} ${resting === 1 ? 'driver is' : 'drivers are'} `
                                          + 'mapped here and resting. Assign it from the board instead.'
                                        : `No driver is mapped to ${site.name} and on shift. `
                                          + 'Assign it from the board instead.'}
                                </p>
                            )}
                            {/* SHOWING SOMETHING ELSE, AND SAYING SO. A
                                contract whose drivers have no home
                                pharmacy yet would otherwise get an empty
                                dialog every morning. */}
                            {unmapped && here.length > 0 && (
                                <p className="izy-alert warn" role="status">
                                    None of these drivers has a home pharmacy set, so this is everyone
                                    on shift who is not based at another counter. Set their pharmacies
                                    and this list gets shorter.
                                </p>
                            )}
                            <ul className="izy-cluster-drivers">
                                {here.map((d) => (
                                    <li key={d.username}>
                                        <label>
                                            <input
                                                type="checkbox"
                                                checked={ticked.includes(d.username)}
                                                onChange={() => flip(d.username)}
                                            />
                                            <span>{d.name}</span>
                                        </label>
                                    </li>
                                ))}
                            </ul>
                            {/* The ones who are here but resting, as a count
                                and not as thirty tick boxes. It answers
                                "where is everybody" without reopening the
                                box this change was made to close. */}
                            {here.length > 0 && !unmapped && resting > 0 && (
                                <p className="izy-muted izy-cluster-note">
                                    {resting} more {resting === 1 ? 'driver is' : 'drivers are'} mapped
                                    to {site.name} but not on shift.
                                </p>
                            )}
                            <button
                                type="button"
                                className="izy-btn"
                                disabled={ticked.length === 0 || busy !== '' || assigned}
                                onClick={() => { void cluster(); }}
                            >
                                {busy === 'cluster' ? 'Clustering…' : `Cluster between ${ticked.length} `
                                    + `${ticked.length === 1 ? 'driver' : 'drivers'}`}
                            </button>
                            <p className="izy-muted izy-cluster-note">
                                Grouped by ZIP so each driver stays in one part of the city, then each
                                round is put in driving order — nearest stop first from the counter.
                                Nothing is assigned until you press Assign.
                            </p>
                        </div>

                        {split !== null && (
                            <div className="izy-cluster-out">
                                <h3>{split.rounds.length} {split.rounds.length === 1 ? 'round' : 'rounds'}</h3>

                                {/* ── ONE LINE, AND IT IS THE EXCEPTION THE NOTE
                                    BELOW EARNED RATHER THAN A HOLE IN IT.

                                    Everything that comment refuses to draw is a
                                    sentence restating a column of the table. This
                                    is not in the table and cannot be read off it:
                                    two splits arrived at completely differently
                                    look identical here, which is the server's own
                                    stated reason for tracking which engine ran.

                                    29 November 2026 is what it costs to leave out.
                                    Routing was configured, Cluster was pressed, the
                                    ZIP engine answered because the pharmacy had no
                                    map point, and there was no way to tell from this
                                    screen -- the dispatcher saw rounds and believed
                                    they were driving-distance rounds. The reason was
                                    known on the server the whole time.

                                    Still one line. The moment it becomes four it is
                                    the wall again. */}
                                {split.hoursBasis === 'per-stop' && (
                                    /* ── SAY WHEN THE HOURS CANNOT SEE THE MILES.
                                       The column is stops x median on this
                                       path, so a round of long legs reads
                                       short -- which is the one place an
                                       estimate must not be optimistic. A
                                       dispatcher told that plans around it;
                                       one who is not, does not. */
                                    <p className="izy-muted">
                                        Hours are stops x {split.minutesPerStop} min. Not enough recent
                                        deliveries with map points to price the driving separately,
                                        so a round with long legs will read short.
                                    </p>
                                )}
                                {split.engine === 'road' ? (
                                    <p className="izy-muted">Split by driving distance.</p>
                                ) : (
                                    <div className="izy-alert warn" role="status">
                                        <b>Split by ZIP, not by driving distance.</b>{' '}
                                        {split.notes.find((n) => n.startsWith('Split by ZIP'))
                                            ?.replace(/^Split by ZIP[^.:]*[.:]\s*/, '')
                                            ?? 'Rounds are grouped by postcode rather than by road.'}
                                    </div>
                                )}

                                {/* ── THE NOTES ARE NOT DRAWN, AND THAT IS THE POINT
                                    (21 November)

                                    The server sends five or six sentences with
                                    every split and they used to stack above the
                                    table as yellow banners. Read them against the
                                    table underneath and every one is a sentence
                                    restating a column:

                                      "Rounds run from 8 to 19 stops"   -> Stops
                                      "1 round is wider than 10 miles"  -> Width,
                                                                   and its Wide pill
                                      "1 run is offered to a driver
                                       from another pharmacy"          -> the
                                                           Another counter pill
                                      "3 rounds are in deadline order" -> Order
                                      "4 STAT deliveries are not in
                                       this split"                     -> the alert
                                                           below, word for word

                                    Six banners that say what the next six rows
                                    show is not six warnings, it is a wall, and a
                                    wall gets scrolled past -- including on the
                                    morning one of them matters. The table says it
                                    in the row it is about.

                                    `notes` is still on the response. The board's
                                    own planner renders it, and nothing here needs
                                    the server to stop producing it. */}
                                <div className="scroller">
                                    <table>
                                        <thead>
                                            <tr>
                                                <th>Driver</th><th>Stops</th><th>Order</th>
                                                {/* ── HOURS, AND IT IS MEASURED RATHER THAN
                                                    ASSUMED. The figure is the round's stop
                                                    count times this project's median gap
                                                    between completed stops over the last 28
                                                    days, which already contains the driving,
                                                    the parking and the doorstep. It is the
                                                    same median the client portal quotes
                                                    patients -- one answer to "how long does a
                                                    stop take", not two that agree today.

                                                    Asked for on 29 November 2026 after a
                                                    split put 35 stops on one driver: whether
                                                    that is a nine-hour day belongs in front
                                                    of the dispatcher BEFORE Assign. */}
                                                <th>Hours</th><th>ZIPs</th>
                                                {/* "Download" and not "Spreadsheet": there are two
                                                    files behind this column now, and only one of
                                                    them is a spreadsheet. */}
                                                <th>Width</th><th>{assigned ? 'Download' : ''}</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {split.rounds.map((r, i) => (
                                                <tr key={r.courier?.username ?? i}>
                                                    <td>
                                                        {r.courier?.name ?? <span className="izy-muted">nobody left</span>}
                                                        {r.courier?.why === 'cover' && (
                                                            <span className="izy-pill warn">Another counter</span>
                                                        )}
                                                    </td>
                                                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>{r.stops}</td>
                                                    {/* WHICH KIND OF ORDER, per round and not once for
                                                        the dialog: one round can be in driving order
                                                        while the one beside it falls back, because a
                                                        single address without coordinates sends its
                                                        whole round back to deadline order. A dispatcher
                                                        reading "driving order" at the top and getting a
                                                        zig-zag on one driver would stop believing it. */}
                                                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                                                        {r.ordering === 'grouped' || r.ordering === 'nearest' ? (
                                                            <>
                                                                {/* NAMED, because the two are opposite
                                                                    answers on a wide round and a driver
                                                                    handed one while dispatch pictured the
                                                                    other is the whole problem. */}
                                                                {r.ordering === 'grouped' ? 'Near first' : 'Driving'}
                                                                {typeof r.driveMiles === 'number' && (
                                                                    <span className="izy-muted"> · {r.driveMiles} mi</span>
                                                                )}
                                                            </>
                                                        ) : <span className="izy-muted">By deadline</span>}
                                                    </td>
                                                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                                                        {typeof r.estimatedMinutes === 'number'
                                                            ? hoursOf(r.estimatedMinutes)
                                                            : <span className="izy-muted">not known</span>}
                                                    </td>
                                                    <td className="izy-cluster-zips">{r.zips.join(', ')}</td>
                                                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>
                                                        {r.spreadMiles === null
                                                            ? <span className="izy-muted">not known</span>
                                                            : `${r.spreadMiles} mi`}
                                                        {r.stretched && <span className="izy-pill off">Wide</span>}
                                                    </td>
                                                    <td>
                                                        {/* The RUN's manifest -- the stops themselves, in
                                                            the order they are to be driven, named for the
                                                            driver. Only once the run exists, which is why
                                                            this column is empty until Assign.

                                                            TWO FILES, THE SAME STOPS. Excel is for the
                                                            desk: fifteen columns, and what somebody wants
                                                            when they want it on paper. Image is for the
                                                            handset -- a .xlsx reaching an Android phone is
                                                            a prompt to install something, while a PNG
                                                            opens in the message it arrived in and stays
                                                            readable where the signal does not. Both carry
                                                            patients, and the picture says so on itself. */}
                                                        {assigned && r.courier && runOf[r.courier.username] !== undefined && (
                                                            <div className="izy-cluster-files">
                                                                <a
                                                                    className="izy-btn secondary small"
                                                                    href={`/api/projects/${projectCode}/uh/runs/`
                                                                        + `${runOf[r.courier.username]}/manifest.xlsx`}
                                                                    title={`${r.courier.name}’s stops, in driving order`}
                                                                >
                                                                    <DownloadIcon size={15} />
                                                                    Excel
                                                                </a>
                                                                <button
                                                                    type="button"
                                                                    className="izy-btn secondary small"
                                                                    disabled={drawing !== ''}
                                                                    onClick={() => { void picture(r); }}
                                                                    title={`${r.courier.name}’s stops as a picture, `
                                                                        + 'to send to their phone'}
                                                                >
                                                                    <ImageIcon size={15} />
                                                                    {drawing === r.courier.username ? 'Drawing…' : 'Image'}
                                                                </button>
                                                            </div>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>

                                {split.urgent.length > 0 && (
                                    <p className="izy-alert warn" role="status">
                                        {split.urgent.length} STAT
                                        {split.urgent.length === 1 ? ' delivery is' : ' deliveries are'} not in
                                        these rounds. Give {split.urgent.length === 1 ? 'it its' : 'them their'} own
                                        short run from the board.
                                    </p>
                                )}

                                <div className="izy-cluster-do">
                                    {assigned ? (
                                        <>
                                            <span className="izy-pill">Assigned</span>
                                            <span className="izy-muted">
                                                Each driver has their round on their phone already. The downloads
                                                above are the same work twice over — Excel for the desk, Image to
                                                send to a driver who wants to see it without opening the app.
                                            </span>
                                        </>
                                    ) : (
                                        <>
                                            <button
                                                type="button"
                                                className="izy-btn"
                                                disabled={busy !== '' || split.rounds.every((r) => r.courier === null)}
                                                onClick={() => { void assign(); }}
                                            >
                                                {busy === 'assign' ? 'Assigning…' : 'Assign these rounds'}
                                            </button>
                                            <span className="izy-muted">
                                                This creates a run for each driver and puts the stops on it.
                                            </span>
                                        </>
                                    )}
                                </div>
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}
