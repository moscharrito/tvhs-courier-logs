/* Finding the deliveries that happened once and were recorded twice.
 *
 *   node server/scripts/duplicate-deliveries.mjs --from 2026-11-01 --to 2026-11-19
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS.
 *
 * On 18 November a driver recorded a dry run at a door, went back when the
 * patient rang the pharmacy, and handed the medication over. The system
 * recorded THREE deliveries: the failed original and two complete
 * duplicates, same patient, same address, same courier, both marked
 * delivered.
 *
 *     #6786  [one patient, one address]  Failed
 *     #6939  [the same patient, the same address]  Delivered
 *     #6960  [the same patient, the same address]  Delivered
 *
 * The numbers are here because they are what somebody needs to find the rows;
 * the patient and the address are not, and this repository is public.
 *
 * `redeliver` created a new order on every call, and the partial unique
 * index meant to stop a second one excluded delivered rows from its
 * predicate -- so the instant the first reattempt completed, a second became
 * legal. Both are fixed. This is the other half of the job: the rows that
 * were already written while they were not.
 *
 * IT MATTERS BECAUSE IT IS MONEY IN BOTH DIRECTIONS. A duplicate is an
 * invoice line to University Health for a delivery that never happened, and
 * a driver-pay line for a trip nobody made. The bug has been reachable since
 * `redeliver` shipped on 4 November, so one known case is a floor and not a
 * total.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * READ-ONLY, AND IT STAYS THAT WAY.
 *
 * This prints. It does not cancel anything, and it must not: a delivered
 * order has a custody chain, a proof of delivery and possibly an invoice
 * line behind it, and deciding which of two identical rows is the real one
 * is a judgement about a medication handover. That belongs to a person with
 * the pharmacy on the phone, not to a script run at midnight.
 *
 * WHAT IT LOOKS FOR, and why that and not `reattempt_of_order_id`: keying
 * on it would only find duplicates made by this one bug. Same counter, same
 * service date, same recipient, same address, more than one delivered --
 * that catches a duplicate however it arose, including an operator entering
 * a list twice.
 *
 * The first version of this note gave a second reason, that the list API did
 * not expose the column. It does from 1 December 2026 -- see `present` in
 * modules/uh/orders.ts -- which is what the ORIGIN column below is built on.
 * The grouping did not change: finding duplicates by what they are rather
 * than by how they were made is the reason that survived, and it is the
 * better one.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * AND NOW: WHICH DOOR EACH ONE CAME IN THROUGH.
 *
 * Added 1 December 2026. This report could name the money and not the cause.
 * It found a duplicate, printed the ids, and said nothing about whether a
 * spreadsheet had been imported twice, a driver button pressed twice, or a
 * dispatcher had re-typed an order by hand -- so a reading of it could not
 * tell a bug that is fixed from one that is still open, and the fix proposed
 * off it was an argument about which door rather than a fact.
 *
 * Three columns answer it, because three of them are one answer:
 *
 *   `dailyListId`         set -> it came off a spreadsheet import
 *   `reattemptOfOrderId`  set -> it came off the driver-failed button
 *   neither                   -> somebody typed it into the manual form
 *
 * and `createdAt` says WHEN the row was written, which is the discriminator
 * that matters. It is not `receivedAt`: that is when the pharmacy handed the
 * medication over, a fact about the delivery, freely backdated on an import.
 * A duplicate written an hour after a driver recorded the original is
 * dispatch re-entering an order they had no way to edit. One written in the
 * same second as the original is a list taken in twice, or one form
 * submitted twice.
 *
 * THE VERDICT LINE IS A READING AND SAYS SO. It states the door and the
 * interval and stops there. Which of two medication handovers actually
 * happened is still not this script's to decide, for all the reasons under
 * READ-ONLY above.
 *
* WHAT IT CANNOT SEE: A DUPLICATE DATED TO ANOTHER DAY. The grouping is
 * per service date, so two deliveries to one door on one day are a
 * candidate and two on different days are two deliveries. That is right for
 * the bug this was written for -- the driver button is same-day by
 * construction, and the duplicates it made carried the original date -- and
 * it is a genuine blind spot for a reattempt dispatch dated forward and
 * then delivered alongside the original. Widening it to the whole period
 * would flag every repeat patient on the contract, which is most of them,
 * and a report nobody can read finds nothing.
 *
 * FALSE POSITIVES ARE POSSIBLE AND ARE THE POINT. Two genuine deliveries to
 * one address on one day happen: a care home, a family, a split consignment
 * a pharmacy sent as two lines. So this reports CANDIDATES, with everything
 * needed to tell them apart -- the times, the couriers, the references --
 * and says plainly that it is not the judge.
 */

import readline from 'node:readline';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const BASE = flag('base', process.env['TAG_BASE'] ?? 'https://logs.izyglobalservices.com');
const PROJECT = flag('project', 'uh');
const USER = flag('user', process.env['TAG_USER'] ?? 'admin');
const FROM = flag('from');
const TO = flag('to');
/* The page size. Exists so the cursor loop can be exercised with a handful
   of deliveries instead of a thousand: the paging fault this script shipped
   with was invisible under a period that fitted in one page, which is every
   period anybody would test by hand. */
const PAGE = Math.min(1000, Math.max(1, Number(flag('page', '1000')) || 1000));

if (!FROM || !TO) {
    console.error('Give a period: --from YYYY-MM-DD --to YYYY-MM-DD');
    process.exit(2);
}

/* The password never comes from the command line: an argument is in the
   shell history and in the process list. Same rule as every other script
   here -- see podcheck.ps1, which sets this and nothing else. */
const PASS = process.env['SEED_ADMIN_PASS'] ?? await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question('Admin password: ', (a) => { rl.close(); resolve(a); });
});

let cookie = '';
async function call(path) {
    const res = await fetch(`${BASE}${path}`, {
        headers: { accept: 'application/json', ...(cookie ? { cookie } : {}) },
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json();
}

const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
});
if (!login.ok) {
    console.error(`Could not sign in: ${login.status}`);
    process.exit(1);
}
cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

const UH = `/api/projects/${PROJECT}/uh`;

/* ───────────────────────── EVERY DELIVERY IN THE PERIOD, A PAGE AT A TIME.
 *
 * BY CURSOR, AND THE FIRST VERSION OF THIS SENT `offset`, WHICH THE LIST
 * ENDPOINT DOES NOT TAKE.
 *
 * It was not rejected. An unknown query parameter is ignored, so every
 * request returned the SAME first five hundred rows, the loop never saw a
 * short page, and it ran to its own page cap appending the same orders
 * forty-one times. The report then counted each of them as forty other
 * deliveries to the same address on the same day and announced 17,840
 * duplicate delivery lines on a contract that had one.
 *
 * Which is the failure mode this whole script exists to avoid: a number
 * that is wrong in the alarming direction, produced confidently, about
 * money. modules/uh/orders.ts says why the endpoint is a cursor and not an
 * offset -- with OFFSET a delivery completed during the paging pushes an
 * order off the next page and nobody ever sees it -- and `nextCursor` is
 * what it hands back.
 *
 * THE LOOP IS GUARDED THREE WAYS NOW, because the thing that made the bad
 * number possible was a loop that could not tell it was not advancing:
 *
 *   it stops when the server says there is no next page, which is the
 *   real condition and the one the old code never had;
 *
 *   it refuses to accept the same cursor twice, so a server that stopped
 *   advancing could not be mistaken for one with more to give;
 *
 *   it still has a hard cap, and if it hits it, it SAYS SO instead of
 *   quietly reporting on a slice.
 */
const orders = [];
const seenCursors = new Set();
let cursor = null;
let pages = 0;
let truncated = false;
for (;;) {
    const q = new URLSearchParams({ from: FROM, to: TO, limit: String(PAGE) });
    if (cursor) q.set('cursor', cursor);
    const body = await call(`${UH}/orders?${q.toString()}`);
    orders.push(...(body.orders ?? []));

    const next = body.nextCursor ?? null;
    if (!next) break;
    if (seenCursors.has(next)) {
        console.error('The server returned a cursor it had already given. Stopping rather than');
        console.error('counting the same rows twice -- see the note above this loop.');
        truncated = true;
        break;
    }
    seenCursors.add(next);
    cursor = next;
    pages += 1;
    if (pages > 60) { truncated = true; break; }
}

/* Every id, once. A second line of defence against the bug above: if paging
   ever repeats itself again, this is where it stops being arithmetic. */
const byId = new Map();
for (const o of orders) byId.set(o.id, o);
const unique = [...byId.values()];
if (unique.length !== orders.length) {
    console.error(`The server returned ${orders.length} rows covering ${unique.length} deliveries.`);
    console.error('Paging repeated itself. Counting each delivery once; tell whoever owns this script.\n');
}

if (truncated) {
    console.log('NOTE: stopped before the end of the period. What follows covers only part of it.\n');
}

console.log(`${unique.length} deliveries between ${FROM} and ${TO}.\n`);

/* Same counter, same day, same person, same door. */
const key = (o) => [
    o.serviceDate ?? '',
    String(o.siteId ?? o.site?.id ?? ''),
    String(o.recipientName ?? '').trim().toUpperCase(),
    String(o.addressLine ?? '').trim().toUpperCase(),
].join(' | ');

const groups = new Map();
for (const o of unique) {
    const k = key(o);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(o);
}

/* ───────────────────────────────────────────── WHERE A ROW CAME FROM.
 *
 * The three columns, read in the one order they can be read in: a reattempt
 * carries a list id too when the order it reattempts came off a list, so
 * asking about the list first would call every reattempt an import. The
 * narrower fact wins.
 */
const DOORS = {
    reattempt: 'the driver-failed button',
    list: 'a spreadsheet import',
    hand: 'the manual order form',
};
const doorOf = (o) => {
    if (o.reattemptOfOrderId !== null && o.reattemptOfOrderId !== undefined) return 'reattempt';
    if (o.dailyListId !== null && o.dailyListId !== undefined) return 'list';
    return 'hand';
};
/* Said in the row, short enough to sit in a column. */
const originCell = (o) => {
    const d = doorOf(o);
    if (d === 'reattempt') return `reattempt of #${o.reattemptOfOrderId}`;
    if (d === 'list') return `list ${o.dailyListId}`;
    return 'by hand';
};

/* HH:MM, and the date as well when the row was written on a different day
   from the one it was delivered on -- which is itself worth seeing, because
   an order typed the morning after is somebody reconciling, not dispatching. */
const written = (o) => {
    const c = o.createdAt ?? '';
    /* SAID, NOT LEFT BLANK. An empty cell under a column headed `written`
       reads as midnight or as a formatting fault; these rows predate the
       column being populated and that is a fact about them. */
    if (c === '') return 'not recorded';
    return c.slice(0, 10) === (o.serviceDate ?? '') ? c.slice(11, 16) : `${c.slice(0, 10)} ${c.slice(11, 16)}`;
};

/* The gap between two timestamps, in words a person reads. Null when either
   end is missing, which is not the same as zero and must not print as it. */
const gap = (fromIso, toIso) => {
    if (!fromIso || !toIso) return null;
    const mins = Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60000);
    if (!Number.isFinite(mins)) return null;
    const a = Math.abs(mins);
    const said = a < 60 ? `${a}m` : `${Math.floor(a / 60)}h ${String(a % 60).padStart(2, '0')}m`;
    return { mins, said };
};

/* The first moment a DRIVER touched anything in this group. The question the
   whole report is read for is whether the duplicate was created before or
   after that, so it is computed per group rather than per row. */
const firstDriverTouch = (rows) => rows
    .flatMap((o) => [o.pickupAt, o.arrivedAt, o.deliveredAt])
    .filter((t) => typeof t === 'string' && t !== '')
    .sort()[0] ?? null;

const suspects = [...groups.entries()]
    .map(([k, rows]) => ({
        k,
        rows,
        /* Distinct ids, stated rather than assumed. One order listed twice is
           a paging fault; two orders is a duplicate delivery, and the whole
           report turns on the difference. */
        delivered: [...new Map(rows.filter((r) => r.status === 'delivered').map((r) => [r.id, r])).values()],
    }))
    .filter((g) => g.delivered.length > 1)
    .sort((a, b) => b.delivered.length - a.delivered.length);

if (suspects.length === 0) {
    console.log('No address was delivered to more than once on the same day in this period.');
    console.log('That is the clean answer. The bug was reachable from 4 November, so a clean');
    console.log('answer over a period that includes it means it was only ever hit the once.');
    process.exit(0);
}

console.log(`${suspects.length} address${suspects.length === 1 ? '' : 'es'} delivered to more than once on the same day.\n`);
console.log('NOT ALL OF THESE ARE DUPLICATES. A care home, a family, or a consignment the');
console.log('pharmacy sent as two lines all look like this and all are real. What a duplicate');
console.log('looks like: the same courier, minutes apart, with a failed one alongside.');
console.log('The last two columns say which door each row came in through and when it was');
console.log('written, and the arrow under each group is what that reads as.\n');

let billable = 0;
/* How many extra delivery lines came in through each door. The tally is the
   point of the three columns: one duplicate tells you nothing about where to
   spend a day, and forty through one door tells you exactly. */
const byDoor = { reattempt: 0, list: 0, hand: 0 };

for (const g of suspects) {
    const [serviceDate, , recipient] = g.k.split(' | ');
    console.log(`${recipient}  ${serviceDate}`);

    const ordered = g.rows.sort((a, b) => a.id - b.id);
    for (const o of ordered) {
        const when = o.deliveredAt ?? o.updatedAt ?? '';
        console.log(
            `   #${String(o.id).padEnd(6)} ${String(o.status).padEnd(10)}`
            + ` ${String(o.assignedToName ?? o.assignedTo ?? 'unassigned').padEnd(20)}`
            + ` ${String(when).slice(11, 16).padEnd(6)}`
            + ` ${String(o.externalRef ?? '').padEnd(14)}`
            /* ───── THE THREE COLUMNS. Origin is one cell because the three
               underlying fields are one answer; written is beside it because
               neither is worth much without the other. */
            + ` ${originCell(o).padEnd(22)} written ${written(o)}`,
        );
    }

    /* ───── WHAT THAT READS AS.
     *
     * Only for the rows beyond the first, and only the delivered ones: the
     * failed original in a reattempt group is not a duplicate of anything,
     * and counting it would turn every ordinary second attempt into a
     * finding. Sorted by id above, so the first delivered row is the one
     * the others are extra to. */
    const [, ...extras] = g.delivered.sort((a, b) => a.id - b.id);
    const touch = firstDriverTouch(ordered);
    for (const o of extras) {
        const door = doorOf(o);
        byDoor[door] += 1;
        const g2 = gap(touch, o.createdAt);
        const after = g2 === null
            ? 'and no row timestamp to place it against the driver\'s work'
            : g2.mins >= 0
                ? `${g2.said} AFTER a driver first touched this delivery`
                : `${g2.said} BEFORE a driver touched it`;
        console.log(`   -> #${o.id} came in through ${DOORS[door]}, ${after}.`);
    }

    /* Every delivery after the first at one door on one day is a line
       somebody has to decide about. */
    billable += g.delivered.length - 1;
    console.log('');
}

console.log(`${billable} delivery line${billable === 1 ? '' : 's'} beyond the first at each door.`);
console.log('Each one is billed to University Health and paid to a driver. Check them against');
console.log('the chain of custody before changing anything: a delivery that happened is not');
console.log('undone by a script, and two of these may well be real.\n');

/* ───────────────────────────────────── AND WHICH DOOR TO GO AND SHUT.
 *
 * Printed last because it is what somebody acts on, and separately from the
 * rows because a per-row reading is a judgement about one handover while
 * this is a count. The three doors are not equally protected and the
 * numbers are the only way to tell which gap is still being walked through:
 * the reattempt path was guarded on 19 November, the importer checks two
 * keys before it writes, and the manual form checks nothing at all. */
console.log('Where those lines came from:');
for (const [door, label] of Object.entries(DOORS)) {
    const n = byDoor[door];
    console.log(`   ${String(n).padStart(4)}  ${label}`);
}
console.log('');
console.log('THESE ARE CANDIDATES AND SO IS THIS TALLY. A care home delivered to twice in a');
console.log('day was typed by hand both times and counts on the manual line above exactly like');
console.log('a re-entry does, because this script cannot tell those apart and does not try.');
console.log('What it is for is the SHAPE: a count sitting on one door while the others stay');
console.log('near zero says where to look, and the arrows above say which rows to read first.');
if (byDoor.hand > 0) {
    console.log('');
    console.log('On that door in particular: the manual order form has no duplicate check, no');
    console.log('idempotency key and no unique index behind it, and it is the only way to amend');
    console.log('an order a driver has already worked, because there is no edit route. So an');
    console.log('arrow above reading "by hand, AFTER a driver first touched this delivery" is');
    console.log('the one to open first -- that is the gap, and the interval is the evidence.');
}
