#!/usr/bin/env node
/* Correct the destination ZIP on one delivery, and everything the ZIP decides.
 *
 *   npm run fix:zip -w server -- --order 12345 --current-zip 00000
 *   npm run fix:zip -w server -- --order 12345 --current-zip 00000 --zip 78229
 *   ... --apply --i-mean-production
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY A SCRIPT AND NOT AN UPDATE.
 *
 * `orders.zip` is not a field. It is the key to three other columns that
 * were derived from it when the delivery was imported:
 *
 *   zone        the destination's band in University Health's published ZIP
 *               matrix. This is what the INVOICE bills.
 *   pay_miles   road miles from the dispatching pharmacy to that ZIP, out of
 *               site_zip_miles.
 *   pay_zone    the band those miles fall in. This is what the COURIER is
 *               paid.
 *
 * Changing the ZIP with a bare UPDATE leaves all three describing the old
 * one, and nothing anywhere would say so: the order page would show a
 * corrected address beside a zone belonging to a different county. So this
 * re-derives them from the same two functions the importer uses --
 * zipZoneMap and siteZipMileMap -- rather than a second copy of the rules.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT WILL NOT INVENT A ZIP.
 *
 * The fault this exists for is a ZIP that does not match its street, so the
 * one thing it must never do is supply another guess. With no --zip it
 * reads the ADDRESS LOOKUP's own answer for that address out of the
 * `geocodes` cache -- the provider's normalised label, which carries the
 * postal code it resolved to -- and proposes that. No address is sent
 * anywhere: the row is already in the cache or this prints nothing and
 * stops.
 *
 * With --zip it uses what it is given, and still prints the lookup's answer
 * beside it so a disagreement is visible before anybody types --apply.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THERE IS A SECOND KEY, as in deliver-order.mjs. An order id is five
 * digits and a typo in it is another patient's delivery, silently moved to
 * a different zone and a different pay band.
 *
 * BUT IT IS --current-zip, NOT THE REFERENCE, because the deliveries this
 * is for do not all have one: 393 orders on this contract carry no
 * external reference, and the first two this was written to correct are
 * among them. deliver-order.mjs can demand a reference because it acts on
 * a delivery somebody is holding a ticket for. This acts on a row somebody
 * is reading off a screen.
 *
 * So the key is the thing being replaced. --current-zip is checked against
 * the row before anything is written, which catches a mistyped id in the
 * way that matters: another order almost certainly has a different ZIP,
 * and one with the same wrong ZIP wants the same correction anyway. The
 * reference is still checked when the order has one and it is given.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT DOES NOT TOUCH.
 *
 * AN ISSUED INVOICE. Its lines are stored as sent and never reprice, which
 * is the whole design. Correcting this ZIP does not move a cent of anything
 * already billed, and the script says so when it finds the delivery on one.
 * A credit or a reissue is a conversation, not an UPDATE.
 *
 * out_of_area_miles. A delivery that is no longer out of area has no use
 * for a per-mile measurement, but the figure is evidence of what was
 * measured and when. It is cleared only with --clear-miles, and the line
 * says what it is clearing.
 */

import dotenv from 'dotenv';
import { loadConfig } from '../src/config.ts';
import { checkTarget } from './lib/target.mjs';
import { createDatabase } from '../src/db/client.ts';
import { zipZoneMap, siteZipMileMap, payKey } from '../src/modules/uh/zones.ts';
import { resolveZone } from '../src/modules/uh/pricing.ts';
import { payZoneForMiles, payZoneLabel } from '../src/modules/uh/driver-pay.ts';

dotenv.config();

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const arg = (name, fallback = '') => {
    const i = args.indexOf(`--${name}`);
    return i === -1 ? fallback : (args[i + 1] ?? fallback);
};

const projectCode = arg('project', 'uh');
const orderId = Number(arg('order', ''));
const reference = arg('reference', '').trim();
const currentZip = arg('current-zip', '').trim();
const wantZip = arg('zip', '').trim();
const apply = has('apply');
const clearMiles = has('clear-miles');

const say = (s = '') => console.log(s);
const line = (label, v) => say(`    ${String(label).padEnd(16)}${v ?? ''}`);
const fail = (msg) => { console.error(`  ${msg}`); process.exitCode = 1; };

if (!Number.isInteger(orderId) || orderId <= 0) {
    fail('Pass --order with the order id, e.g. --order 12345.');
} else if (!/^\d{5}$/.test(currentZip)) {
    fail('Pass --current-zip with the ZIP the order carries NOW, e.g. --current-zip 78229.\n'
        + '  It is checked against the row so a mistyped id cannot move somebody else\'s delivery.');
} else if (wantZip !== '' && !/^\d{5}$/.test(wantZip)) {
    fail(`--zip "${wantZip}" is not a five digit ZIP.`);
}
if (process.exitCode) process.exit(1);

const config = loadConfig();
const target = checkTarget({ databaseUrl: config.db.url, wantsProduction: has('i-mean-production') });
if (!target.ok) { console.error(target.message); process.exit(1); }
const isLocal = !target.live;

const database = createDatabase(config);
const client = database.client;
const rows = async (sql, a = []) => (await client.execute({ sql, args: a })).rows;

/* ── CLOSE THE CLIENT BEFORE LEAVING, which is not housekeeping.
 *
 * process.exit() with a libsql handle still open aborts the process on
 * Windows -- "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)" out
 * of libuv, and npm reports exit 3221226505. The first production dry run
 * of this printed its whole report correctly and then died that way.
 *
 * Cosmetic on a dry run, and NOT cosmetic on --apply: a crash immediately
 * after an UPDATE is indistinguishable, from the terminal, from a crash
 * that prevented it. Nobody should have to go and check whether the write
 * landed because the script could not end tidily. */
const done = (code = 0) => {
    try { client.close(); } catch { /* already gone; the exit code is what matters */ }
    process.exit(code);
};

say('');
say('  CORRECT A DELIVERY\'S ZIP');
say('  ------------------------');
say(`  Database        ${isLocal ? 'this laptop' : '** PRODUCTION **'}`);
say(`  Project         ${projectCode}`);
say(`  Mode            ${apply ? '** WRITING **' : 'dry run -- nothing is written'}`);
say('');

const project = (await rows('SELECT id, timezone FROM projects WHERE code = ?', [projectCode]))[0];
if (!project) { console.error(`  No project with code ${projectCode}.`); done(1); }
const pid = Number(project.id);

const order = (await rows(
    `SELECT o.id, o.external_ref, o.site_id, o.service_date, o.status,
            o.address_line, o.address_line2, o.city, o.state, o.zip,
            o.zone, o.pay_zone, o.pay_miles, o.pay_basis,
            o.out_of_area_miles, o.out_of_area_basis,
            s.code AS site_code, s.name AS site_name
       FROM orders o JOIN sites s ON s.id = o.site_id
      WHERE o.project_id = ? AND o.id = ?`,
    [pid, orderId],
))[0];

if (!order) { console.error(`  There is no order ${orderId} on project ${projectCode}.`); done(1); }

const onFile = String(order.external_ref ?? '');

if (String(order.zip ?? '') !== currentZip) {
    console.error(`  ZIP MISMATCH. Order ${orderId} carries "${order.zip || '(none)'}", not "${currentZip}".`);
    console.error('  Nothing was done. Check the id against the screen you read it from.');
    done(1);
}
/* Checked when there is one to check, and never skipped silently: an order
   that HAS a reference and was given a different one is a mistyped id, and
   the ZIP agreeing is not enough to let that through. */
if (reference !== '' && onFile.toUpperCase() !== reference.toUpperCase()) {
    console.error(`  REFERENCE MISMATCH. Order ${orderId} carries "${onFile || '(none)'}", not "${reference}".`);
    console.error('  Nothing was done. Check the id against the row in Dispatch.');
    done(1);
}

say(`  ORDER ${orderId}`);
line('Reference', onFile || '(none -- this order carries no reference)');
line('Pharmacy', `${order.site_name} (${order.site_code})`);
line('Service', `${order.service_date} · ${order.status}`);
line('Street', [order.address_line, order.address_line2].filter(Boolean).join(', '));
line('City', `${order.city ?? ''} ${order.state ?? ''}`.trim());
line('ZIP on file', order.zip ?? '(none)');
line('Zone', order.zone === null ? 'out of area (no zone)' : `zone ${order.zone}`);
line('Pay band', order.pay_zone === null ? 'none' : `${payZoneLabel(Number(order.pay_zone))} (${order.pay_miles} mi)`);
if (order.out_of_area_miles !== null) {
    line('OOA miles', `${order.out_of_area_miles} (${order.out_of_area_basis || 'basis not recorded'})`);
}
say('');

/* ── WHAT THE ADDRESS LOOKUP ITSELF SAID, which is not a guess ──────────── */

/* addressKey in core/geo/provider.ts lowercases the formatted address and
   squeezes punctuation. Rebuilt here rather than imported with the whole
   provider stack, because this script must not be able to CALL a provider:
   it reads a cache row or it reads nothing. */
const formatAddress = (a) => [a.line1, a.line2, a.city, a.state, a.postalCode]
    .map((p) => String(p ?? '').trim()).filter(Boolean).join(', ');
const keyFor = (a) => formatAddress(a).toLowerCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim();

const key = keyFor({
    line1: order.address_line, line2: order.address_line2,
    city: order.city, state: order.state, postalCode: order.zip,
});
const cached = (await rows(
    'SELECT formatted, quality, provider FROM geocodes WHERE address_key = ?', [key],
))[0];

/* The provider's label ends "..., San Antonio, TX, 78229, United States" or
   similar. The last five-digit group in it is the postal code it settled
   on; a house number is earlier in the string and a ZIP+4 would still start
   with the five that matter. */
const zipsIn = (s) => [...String(s).matchAll(/\b(\d{5})(?:-\d{4})?\b/g)].map((m) => m[1]);
const lookedUp = cached ? zipsIn(cached.formatted).pop() ?? null : null;

say('  WHAT THE ADDRESS LOOKUP SAID');
if (!cached) {
    say('    This address is not in the geocode cache, so there is no second');
    say('    opinion to offer. Nothing here will look it up: run the delivery');
    say('    address lookup for that service date first, or pass --zip.');
} else {
    line('Resolved to', cached.formatted);
    line('Quality', `${cached.quality} (${cached.provider})`);
    line('Its ZIP', lookedUp ?? 'none found in the label');
    if (lookedUp !== null && lookedUp === String(order.zip)) {
        say('    The lookup AGREES with the ZIP on file. If the zone still looks');
        say('    wrong, the problem is the zone list, not this order.');
    }
}
say('');

const newZip = wantZip !== '' ? wantZip : lookedUp;
if (newZip === null || newZip === undefined) {
    console.error('  No ZIP to set. Pass --zip, or run the address lookup for this service date.');
    done(1);
}
if (String(newZip) === String(order.zip ?? '')) {
    say(`  The ZIP is already ${newZip}. Nothing to change.`);
    done(0);
}
if (wantZip !== '' && lookedUp !== null && wantZip !== lookedUp) {
    say(`  NOTE: --zip ${wantZip} disagrees with the lookup's ${lookedUp}. Using what you passed.`);
    say('');
}

/* ── WHAT THE NEW ZIP DECIDES, from the importer's own functions ────────── */

const on = String(order.service_date);
const zoneMap = await zipZoneMap(client, pid, on);
const newZone = resolveZone(newZip, zoneMap);

const mileMap = await siteZipMileMap(client, pid, on);
const pay = mileMap.get(payKey(Number(order.site_id), newZip)) ?? null;
const newPayZone = pay === null ? null : payZoneForMiles(pay.miles);

say('  WHAT WOULD CHANGE');
line('ZIP', `${order.zip ?? '(none)'}  ->  ${newZip}`);
line('Zone', `${order.zone === null ? 'out of area' : `zone ${order.zone}`}`
    + `  ->  ${newZone === null ? 'out of area' : `zone ${newZone}`}`);
line('Pay miles', `${order.pay_miles ?? 'none'}  ->  ${pay === null ? 'none' : pay.miles}`);
line('Pay band', `${order.pay_zone === null ? 'none' : payZoneLabel(Number(order.pay_zone))}`
    + `  ->  ${newPayZone === null ? 'none' : payZoneLabel(newPayZone)}`);
if (clearMiles) line('OOA miles', `${order.out_of_area_miles ?? 'none'}  ->  cleared`);
say('');

if (newZone === null) {
    say('  WARNING: the new ZIP is on no zone either, so this delivery stays out');
    say('  of area and keeps billing per mile. Check it against the ZIP matrix.');
    say('');
}
if (pay === null && newZone !== null) {
    say('  WARNING: site_zip_miles has no row for this pharmacy and this ZIP, so');
    say('  the courier\'s band cannot be re-derived and is left as it is. Run');
    say('  measure:zones to fill the gap, then run this again.');
    say('');
}

/* ── WHAT THIS DOES NOT MOVE ────────────────────────────────────────────── */

const billed = await rows(
    `SELECT i.number, i.status FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
      WHERE l.order_id = ? AND i.status != 'void'`,
    [orderId],
);
if (billed.length > 0) {
    say('  ALREADY ON AN INVOICE');
    for (const b of billed) say(`    ${b.number}  ${b.status}`);
    if (billed.some((b) => b.status !== 'draft')) {
        say('    ISSUED lines are stored as they were sent and never reprice, so this');
        say('    correction moves nothing already billed. Putting that right is a credit');
        say('    note or a reissue, and a conversation with University Health.');
    } else {
        say('    A DRAFT reprices on every read, so this correction reaches it next time');
        say('    it is opened. Nothing else to run.');
    }
    say('');
}

if (!apply) {
    say('  Nothing was written. Read the above, then run again with --apply.');
    done(0);
}

/* ── the write ──────────────────────────────────────────────────────────── */

const sets = ['zip = ?', 'zone = ?'];
const vals = [newZip, newZone];
/* Left alone when the pair has no measured distance: a null pay band on a
   delivery that had one is a courier's money disappearing because a
   reference table is incomplete. */
if (pay !== null) {
    sets.push('pay_miles = ?', 'pay_zone = ?', 'pay_basis = ?');
    vals.push(pay.miles, newPayZone, pay.basis);
}
if (clearMiles) {
    sets.push('out_of_area_miles = NULL', 'out_of_area_basis = ?');
    vals.push('');
}

await client.execute({
    sql: `UPDATE orders SET ${sets.join(', ')}, updated_at = ? WHERE project_id = ? AND id = ?`,
    args: [...vals, new Date().toISOString(), pid, orderId],
});

/* An audit row, because this changes what a delivery bills and what a
   courier is paid, and neither should be explicable only from a terminal
   that has since been closed. No address in it: the ZIPs alone. */
await client.execute({
    sql: `INSERT INTO audit_events (project_id, username, action, entity, entity_id, detail, at)
          VALUES (?, ?, 'order.zip.correct', 'order', ?, ?, ?)`,
    args: [
        pid, 'script:fix-order-zip', String(orderId),
        JSON.stringify({
            from: order.zip ?? null, to: newZip,
            zoneFrom: order.zone === null ? null : Number(order.zone),
            zoneTo: newZone,
            payZoneFrom: order.pay_zone === null ? null : Number(order.pay_zone),
            payZoneTo: newPayZone,
            source: wantZip !== '' ? 'given' : 'address lookup',
        }),
        new Date().toISOString(),
    ],
});

/* Read it back rather than trust the write: "did that apply?" has been
   answered wrongly from scrollback before. */
const after = (await rows('SELECT zip, zone, pay_zone, pay_miles FROM orders WHERE id = ?', [orderId]))[0];
say('  WRITTEN');
line('ZIP', after.zip);
line('Zone', after.zone === null ? 'out of area' : `zone ${after.zone}`);
line('Pay band', after.pay_zone === null ? 'none' : `${payZoneLabel(Number(after.pay_zone))} (${after.pay_miles} mi)`);
say('');
if (String(after.zip) !== String(newZip)) {
    console.error('  The row did not take the new ZIP. Check the database.');
    process.exitCode = 1;
}

client.close();
