#!/usr/bin/env node
/* Why the out-of-area total on an invoice is the number it is.
 *
 *   node server/scripts/out-of-area-audit.mjs --invoice IZY-UH-0000-00-0000 \
 *       --base https://logs.izyglobalservices.com
 *   node server/scripts/out-of-area-audit.mjs --from 2026-11-15 --to 2026-11-28 \
 *       --base https://logs.izyglobalservices.com
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS FOR.
 *
 * The invoice summary prints one row -- "Out of area delivery, 2, $3.96" --
 * and that row is a SUM. It cannot say whether the figure is small because
 * the journeys were short, because the miles were never measured, or
 * because the rate on the schedule is not the rate in the BAFO. Those are
 * three different problems with three different fixes, and the summary
 * looks identical for all of them.
 *
 * So this takes the row apart: every out-of-area line, the miles against
 * it, the rate in force on its service date, and the multiplication redone
 * here against what the server stored. A line that does not multiply out is
 * named. A line billing zero miles is named separately, because that is not
 * a cheap delivery, it is an unmeasured one.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * AND IT SAYS WHAT THE MILES ARE A MEASUREMENT OF.
 *
 * Addendum 1 bills "one-way loaded miles", which is a road distance.
 * mileage.ts measures a straight line -- pharmacy to the position recorded
 * at the door, or to the located address -- which runs a fifth to a third
 * short in a city laid out like San Antonio. That gap is deliberate and it
 * is in Izy's disfavour, never University Health's, but it is not nothing
 * and a reader checking a disputed total has to be told. So the road-miles
 * equivalent is printed beside the straight line, clearly labelled as an
 * estimate and not as anything billed.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * READ ONLY, AND STRUCTURALLY SO. Every call but the login is a GET, except
 * the mileage DRY RUN, which is a POST that writes no row -- the same one
 * out-of-area-miles.mjs sends. Nothing here can change a figure, so there
 * is no --apply and no production guard: the worst a wrong --base can do is
 * answer about the wrong server, and it prints which one it asked.
 */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
    const joined = args.find((a) => a.startsWith(`--${name}=`));
    if (joined) return joined.slice(name.length + 3);
    const at = args.indexOf(`--${name}`);
    if (at === -1) return fallback;
    const next = args[at + 1];
    return next === undefined || next.startsWith('--') ? fallback : next;
};

const base = (value('base', process.env['SEED_BASE'] ?? 'http://127.0.0.1:3000')).replace(/\/+$/, '');
const project = value('project', 'uh');
const user = value('user', 'admin');
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(base);
const wanted = value('invoice').trim();
const from = value('from').trim();
const to = value('to').trim();

/* ── A SHORT OUT-OF-AREA JOURNEY IS A CONTRADICTION, AND IT IS REPORTED
 *
 * The contracted area is 72 ZIPs. It covers Bexar County and reaches
 * Boerne, Floresville and Bulverde -- twenty-five to thirty miles out in
 * every direction, and every pharmacy sits inside it. So a destination
 * that is on NONE of those 72 ZIPs, and yet measures a mile or two from
 * the counter that dispatched it, is not a short out-of-area run. It is
 * one of two data faults:
 *
 *   the ZIP on the order is wrong     a San Antonio street with a ZIP
 *                                     from somewhere else, mistyped on
 *                                     the list we were sent.
 *   the ZIP is right and missing      a real local ZIP that is not in
 *                                     zone_zips. 78234 was exactly this
 *                                     until migration 0063 added it.
 *
 * Both bill a perfectly ordinary zone 1 delivery -- $12.50 -- at the
 * per-mile rate against one or two miles, which is under two dollars. It
 * is the quietest possible way to lose money: the line looks priced, the
 * arithmetic is right, and only the premise is wrong.
 *
 * REPORTED, NOT CHANGED. This script bills nothing and withholds nothing.
 * The threshold is a reading aid and is printed with the figure so it can
 * be argued with; --suspicious-under sets it. */
const suspiciousUnder = Number(value('suspicious-under', '15'));

/* The straight line understates the road by a fifth to a third (mileage.ts).
   The middle of that is what the estimate below uses, and it is an estimate:
   nothing on an invoice is priced from it. */
const ROAD_FACTOR = 1.25;

const say = (s = '') => console.log(s);
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const finish = (code) => { process.exitCode = code; };

if (wanted === '' && !(/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to))) {
    say('');
    say('  Name an invoice, or the period one covers:');
    say('    node server/scripts/out-of-area-audit.mjs --invoice IZY-UH-0000-00-0000');
    say('    node server/scripts/out-of-area-audit.mjs --from 2026-11-15 --to 2026-11-28');
    say('');
    finish(1);
}
if (!isLocal && !/^https:/i.test(base)) {
    say('  Refusing to send an admin password over plain HTTP.');
    finish(1);
}

let cookie = '';
async function call(path, method = 'GET') {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            Accept: 'application/json',
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
        redirect: 'manual',
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
}

async function main() {
    if (process.exitCode) return;

    say('');
    say('  OUT-OF-AREA AUDIT');
    say('  -----------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say('  READ ONLY. Nothing below is changed by running this.');
    say('');

    const pass = await adminPassword({ user, base, isLocal, label: 'out-of-area-audit.mjs', askLocally: true });
    if (!pass) { say('  No password given. Nothing was read.'); return finish(1); }

    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
        redirect: 'manual',
    });
    if (!login.ok) { say(`  Could not sign in as ${user}: HTTP ${login.status}.`); return finish(1); }
    const set = login.headers.getSetCookie?.() ?? [];
    cookie = set.length > 0 ? set.map((c) => c.split(';')[0]).join('; ') : (login.headers.get('set-cookie') ?? '').split(';')[0];

    const api = `/api/projects/${project}/uh`;

    /* ── which invoice ───────────────────────────────────────────────────── */

    const list = await call(`${api}/invoices`);
    if (list.status !== 200) { say(`  Could not list invoices: HTTP ${list.status}`); return finish(1); }
    const invoices = (list.body ?? {}).invoices ?? [];

    const found = wanted !== ''
        ? invoices.find((i) => String(i.number) === wanted || String(i.id) === wanted)
        : invoices.find((i) => String(i.periodFrom) === from && String(i.periodTo) === to)
            ?? invoices.find((i) => String(i.periodFrom) <= from && String(i.periodTo) >= to);

    if (!found) {
        say(wanted !== ''
            ? `  No invoice "${wanted}" on project ${project}.`
            : `  No invoice covers ${from} to ${to}.`);
        say('  Invoices on file:');
        for (const i of invoices.slice(0, 20)) {
            say(`    ${pad(i.number, 22)}${pad(i.status, 9)}${i.periodFrom} to ${i.periodTo}`);
        }
        return finish(1);
    }

    const full = await call(`${api}/invoices/${found.id}`);
    if (full.status !== 200) { say(`  Could not read ${found.number}: HTTP ${full.status}`); return finish(1); }
    const lines = (full.body ?? {}).lines ?? [];

    say(`  INVOICE  ${found.number}   ${found.status}   ${found.periodFrom} to ${found.periodTo}`);
    say(`           ${lines.length.toLocaleString('en-US')} lines`);
    if (found.status === 'draft') {
        say('           A DRAFT, so these lines are recomputed on every read: this is');
        say('           what the period bills today, not what anybody has been sent.');
    } else {
        say('           ISSUED, so these lines are read back exactly as they were sent.');
        say('           Nothing re-prices them. A correction here is a credit or a reissue.');
    }
    say('');

    /* ── the rate in force, per service date ─────────────────────────────── */

    const rateOn = new Map();
    async function perMile(date) {
        if (rateOn.has(date)) return rateOn.get(date);
        const res = await call(`${api}/pricing?on=${date}`);
        const rate = res.status === 200 && res.body?.schedule
            ? Number(res.body.schedule.outOfAreaPerMile)
            : null;
        rateOn.set(date, rate);
        return rate;
    }

    /* ── the lines ───────────────────────────────────────────────────────── */

    const outs = lines.filter((l) => l.zone === null || l.zone === undefined);
    if (outs.length === 0) {
        say('  No out-of-area lines on this invoice. Nothing to audit.');
        return;
    }

    say(`  OUT-OF-AREA LINES  ${outs.length}`);
    say('');
    say(`    ${pad('ORDER', 9)}${pad('REFERENCE', 13)}${pad('DATE', 12)}${pad('PHARMACY', 20)}`
        + `${pad('ZIP', 7)}${lpad('MILES', 8)}${lpad('RATE', 8)}${lpad('MILEAGE', 10)}${lpad('LINE', 10)}`);

    const zeroMiles = [];
    const mismatched = [];
    const tooClose = [];
    let billedMiles = 0;
    let mileageCents = 0;
    let lineCents = 0;

    for (const l of outs) {
        const rate = await perMile(String(l.serviceDate));
        const miles = l.outOfAreaMiles === null || l.outOfAreaMiles === undefined ? null : Number(l.outOfAreaMiles);
        const ooa = Number(l.outOfAreaCents ?? 0);
        const amount = Number(l.amountCents ?? 0);

        billedMiles += miles ?? 0;
        mileageCents += ooa;
        lineCents += amount;

        say(`    ${pad(l.orderId, 9)}${pad(l.reference ?? '', 13)}${pad(l.serviceDate, 12)}`
            + `${pad(String(l.pharmacy ?? '').slice(0, 19), 20)}${pad(l.deliveryZip ?? '', 7)}`
            + `${lpad(miles === null ? '--' : miles.toFixed(2), 8)}`
            + `${lpad(rate === null ? '--' : `$${rate.toFixed(2)}`, 8)}`
            + `${lpad(money(ooa), 10)}${lpad(money(amount), 10)}`);

        if (miles === null || miles <= 0) {
            zeroMiles.push(l);
        } else if (miles < suspiciousUnder) {
            tooClose.push({ line: l, miles });
        }
        if (miles !== null && miles > 0 && rate !== null) {
            /* The same arithmetic pricing.ts does, redone here. If these two
               disagree the figure did not come from this rate and these
               miles, and that is worth knowing before anybody argues it. */
            const expect = Math.round(rate * 100 * miles);
            if (expect !== ooa) mismatched.push({ line: l, expect, got: ooa });
        }
    }

    say('');
    say(`    ${pad('', 61)}${lpad(billedMiles.toFixed(2), 8)}${pad('', 8)}${lpad(money(mileageCents), 10)}${lpad(money(lineCents), 10)}`);
    say('');

    const rates = [...new Set([...rateOn.values()].filter((r) => r !== null))];
    say('  THE RATE');
    if (rates.length === 0) {
        say('    No price schedule answered for these service dates. Nothing could be priced.');
    } else if (rates.length === 1) {
        say(`    $${rates[0].toFixed(2)} per one-way loaded mile, on every service date in this set.`);
        say('    The BAFO figure is $1.95. If the line above is not that, the SCHEDULE is');
        say('    what to change -- not this script and not the pricing code.');
    } else {
        say(`    More than one rate is in force across these dates: ${rates.map((r) => `$${r.toFixed(2)}`).join(', ')}.`);
        say('    That is legitimate across a price escalation and wrong inside one period.');
    }
    say('');

    /* ── the three ways this total goes wrong ────────────────────────────── */

    say('  ───────────────────── WHAT MAKES UP THE FIGURE ─────────────────────');
    say('');

    if (mismatched.length === 0) {
        say('  ARITHMETIC     Every line multiplies out: miles x rate = the mileage charge');
        say('                 stored against it. The amount is not a rounding fault.');
    } else {
        say(`  ARITHMETIC     ${mismatched.length} line(s) do NOT multiply out:`);
        for (const m of mismatched) {
            say(`                   order ${m.line.orderId}: expected ${money(m.expect)}, stored ${money(m.got)}`);
        }
    }
    say('');

    if (zeroMiles.length === 0) {
        say('  MEASUREMENT    Every out-of-area line carries a distance.');
    } else {
        say(`  MEASUREMENT    ${zeroMiles.length} of ${outs.length} line(s) bill NO miles at all, so they bill`);
        say('                 nothing for the delivery charge. That is not a cheap journey;');
        say('                 it is an unmeasured one, and the work was done and driven.');
        for (const l of zeroMiles) {
            say(`                   order ${l.orderId}  ${l.serviceDate}  ${l.pharmacy}  ${money(l.amountCents ?? 0)}`);
        }
    }
    say('');

    if (tooClose.length === 0) {
        say(`  PREMISE        Every line measures at least ${suspiciousUnder} miles from its pharmacy, which is`);
        say('                 consistent with a destination outside the contracted 72 ZIPs.');
    } else {
        say(`  PREMISE        ${tooClose.length} of ${outs.length} line(s) measure UNDER ${suspiciousUnder} miles from the pharmacy that`);
        say('                 dispatched them, while being on none of the 72 contracted ZIPs.');
        say('                 Those two things cannot both be true of a real destination: the');
        say('                 contracted area reaches Boerne and Floresville and every counter');
        say('                 sits inside it. Each of these is a wrong ZIP on the order, or a');
        say('                 real local ZIP missing from the zone list (as 78234 was).');
        say('');
        for (const t of tooClose) {
            say(`                   order ${pad(t.line.orderId, 8)} ${pad(t.line.serviceDate, 12)}`
                + `ZIP ${pad(t.line.deliveryZip || '(none)', 7)}`
                + `${lpad(t.miles.toFixed(2), 7)} mi   billed ${money(t.line.amountCents ?? 0)}`);
        }
        say('');
        say('                 CHECK THE ZIP ON EACH ONE against the street address. If the');
        say('                 street is in San Antonio and the ZIP is not, the import carried');
        say('                 a typo and the line should be a zone delivery, not mileage.');
    }
    say('');

    if (billedMiles > 0) {
        const road = billedMiles * ROAD_FACTOR;
        const rate = rates.length === 1 ? rates[0] : null;
        say('  BASIS          The miles above are a STRAIGHT LINE from the pharmacy. The');
        say('                 contract bills loaded road miles, which are longer -- a fifth');
        say('                 to a third longer in San Antonio (mileage.ts).');
        say(`                 Billed:   ${billedMiles.toFixed(2)} straight-line miles = ${money(mileageCents)}`);
        if (rate !== null) {
            say(`                 Estimate: ${road.toFixed(2)} road miles would be about `
                + `${money(Math.round(rate * 100 * road))}`);
            say(`                 Short by about ${money(Math.round(rate * 100 * road) - mileageCents)} on this invoice. An ESTIMATE.`);
        }
        say('                 This direction is deliberate: it can under-bill Izy and can');
        say('                 never over-bill University Health.');
        say('');
    }

    /* ── EVERY OUT-OF-AREA DELIVERY IN THE PERIOD, AGAINST THE ONES BILLED
     *
     * The lines above are what reached the invoice. They are not the same
     * set as the out-of-area work DONE in the period, and the invoice has
     * no way to say so: a delivery left off as unpriceable leaves no trace
     * on the document it is missing from.
     *
     * So the orders are counted independently and the two sets subtracted.
     * A delivery in this list and not on the invoice is work driven, a
     * courier paid, and nobody billed. */
    const inPeriod = [];
    {
        let cursor = '';
        for (let guard = 0; guard < 100; guard++) {
            const q = new URLSearchParams({
                from: found.periodFrom, to: found.periodTo, zone: 'out_of_area', limit: '200',
            });
            if (cursor !== '') q.set('cursor', cursor);
            const page = await call(`${api}/orders?${q.toString()}`);
            if (page.status !== 200) { say(`  Could not list orders: HTTP ${page.status}`); break; }
            const rows = (page.body ?? {}).orders ?? [];
            inPeriod.push(...rows);
            const next = (page.body ?? {}).nextCursor ?? '';
            if (!next || rows.length === 0) break;
            cursor = String(next);
        }
    }

    const billable = inPeriod.filter((o) => o.status === 'delivered' || o.status === 'failed');
    const onInvoice = new Set(outs.map((l) => Number(l.orderId)));
    const missing = billable.filter((o) => !onInvoice.has(Number(o.id)));

    say('  COVERAGE       Out-of-area deliveries in this period, against the invoice:');
    say(`                 ${billable.length} delivered or attempted, ${onInvoice.size} billed, `
        + `${missing.length} on NO line at all.`);
    if (missing.length > 0) {
        say('                 Those were left off as unpriceable when this invoice was');
        say('                 issued. The work was done and the courier was paid for it.');
        for (const o of missing.slice(0, 40)) {
            say(`                   order ${pad(o.id, 8)} ${pad(o.serviceDate, 12)}`
                + `ZIP ${pad(o.zip ?? '', 7)}${pad(o.status, 11)}`
                + (o.outOfAreaMiles === null || o.outOfAreaMiles === undefined
                    ? 'no mileage recorded' : `${Number(o.outOfAreaMiles).toFixed(2)} mi recorded`));
        }
        if (missing.length > 40) say(`                   ... and ${missing.length - 40} more`);
    }
    say('');

    /* ── and what the measurement would say if asked again ───────────────── */

    const dry = await call(
        `${api}/geocode/mileage?from=${found.periodFrom}&to=${found.periodTo}&dryRun=true`, 'POST',
    );
    if (dry.status === 200 && dry.body) {
        const r = dry.body;
        say('  STILL BLANK    What the measurement says about this period right now:');
        say(`                 ${r.considered} out-of-area deliveries carry no recorded mileage.`);
        const total = r.measured.reduce((n, m) => n + m.miles, 0);
        say(`                 ${r.measured.length} can be measured, ${total.toFixed(1)} miles between them.`);
        if (r.measured.length > 0) {
            /* ── THE SPREAD, BECAUSE THE TOTAL HIDES THE THING THAT MATTERS.
             *
             * mileage.ts records what a bare total did on 29 November: it
             * read "30 can be measured, 4336.9 miles", which is 145 miles a
             * delivery against a usual out-of-area run to Boerne of 26. A
             * geocoder that cannot pin a thin address down answers with the
             * middle of a county -- a plausible coordinate for a journey
             * nobody made -- and a total is exactly the shape of number that
             * gets believed because it is too big to picture. */
            const sorted = [...r.measured].map((m) => m.miles).sort((a, b) => a - b);
            const at = (f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
            const rate = rates.length === 1 ? rates[0] : 1.95;
            say(`                 shortest ${at(0).toFixed(1)} mi   median ${at(0.5).toFixed(1)} mi   `
                + `longest ${sorted[sorted.length - 1].toFixed(1)} mi`);
            say(`                 At $${rate.toFixed(2)} a mile that set is about `
                + `${money(Math.round(rate * 100 * total))} of unbilled work --`);
            say('                 IF every one of those distances is a real place. A median far');
            say('                 above a courier round says some are not. Check before billing.');
        }
        for (const u of r.unmeasured ?? []) {
            say(`                 ${u.orders} cannot: ${String(u.reason).slice(0, 90)}`);
        }
        /* The ones on THIS invoice, named, because "nine cannot be measured"
           is not actionable and "order 12345 cannot be measured" is. */
        const mine = new Set(outs.map((l) => Number(l.orderId)));
        for (const b of r.blocked ?? []) {
            if (mine.has(Number(b.orderId))) {
                say(`                   order ${b.orderId} (${b.serviceDate}): ${String(b.reason).slice(0, 80)}`);
            }
        }
    } else {
        say(`  STILL BLANK    Could not run the measurement dry run (HTTP ${dry.status}).`);
    }
    say('');

    say('  WHAT TO DO ABOUT IT');
    if (tooClose.length > 0) {
        say('    Short "out of area" lines: read the delivery address on each order above');
        say('    and compare it to its ZIP. A San Antonio street with a ZIP from another');
        say('    county is an import typo; a real local ZIP missing from the list is a');
        say('    zone_zips gap and wants a migration, the way 0063 added 78234.');
        say('    Neither is a journey, and neither should bill per mile.');
    }
    if (zeroMiles.length > 0) {
        say('    Unmeasured lines:  node server/scripts/out-of-area-miles.mjs \\');
        say(`                         --from ${found.periodFrom} --to ${found.periodTo} --base ${base}`);
        say('                       That says which end of each journey is missing, and with');
        say('                       --apply runs the delivery-address lookup that supplies it.');
    }
    if (found.status !== 'draft') {
        say('    This invoice is ISSUED. Nothing above re-prices it. Correcting a line');
        say('    already sent is a credit note or a reissue, and a conversation with');
        say('    University Health.');
    } else {
        say('    This invoice is a DRAFT, so anything cleared above is picked up the next');
        say('    time it is opened. Nothing needs re-running against the invoice itself.');
    }
    say('');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
