#!/usr/bin/env node
/* What the undelivered line on an invoice is actually made of.
 *
 *   node server/scripts/dry-runs.mjs --from 2026-11-15 --to 2026-11-28 \
 *       --base https://logs.izyglobalservices.com
 *
 * ─────────────────────────────────────────────────────────────────────────
 * READ ONLY. Every request here is a GET. It bills nothing, changes nothing
 * and writes nothing, whatever it is pointed at.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY IT EXISTS.
 *
 * Addendum No. 1 prices a failed delivery per ITEM, not per delivery, and
 * the fee replaces the zone charge rather than adding to it. So one row on
 * the invoice reads "100 deliveries ... $2,007.00" and the multiplier is
 * neither 100 nor the zone rate -- it is 223 failed items at $9.00. The row
 * is correct and it cannot be checked by multiplying anything in it.
 *
 * On the November 2026 invoice the per-zone split came out like this:
 *
 *     zone 1    75 deliveries   129 items    1.7 each
 *     zone 2    18 deliveries    41 items    2.3 each
 *     zone 3     4 deliveries     4 items    1.0 each
 *     zone 4     3 deliveries    49 items   16.3 each
 *
 * Three deliveries carrying forty-nine items between them may be an
 * ordinary bulk order to a clinic. It may equally be a quantity keyed with
 * an extra digit, or a whole consignment marked failed when one parcel was
 * -- and at $9.00 an item nobody notices the difference in a total.
 *
 * WHAT IT PRINTS, AND WHAT IT WILL NOT. Order ids, dates, zones, package
 * quantities and outcomes. Never a recipient, never an address, never a
 * package description: a drug name against an order id is a clinical fact
 * about a person, and this is a billing question.
 */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const base = (value('base', 'http://localhost:3000')).replace(/\/+$/, '');
const project = value('project', 'uh');
const from = value('from');
const to = value('to');
/** A delivery with more failed items than this is listed individually. */
const loud = Number(value('over', '4'));
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base);

const say = (s = '') => console.log(s);
const pad = (s, n) => String(s).padEnd(n);
const money = (c) => `$${(c / 100).toFixed(2)}`;
const finish = (code) => { process.exitCode = code; };

async function main() {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        say('');
        say('  Name the period, as YYYY-MM-DD:');
        say('    node server/scripts/dry-runs.mjs --from 2026-11-15 --to 2026-11-28');
        say('');
        return finish(1);
    }

    say('');
    say('  WHAT THE UNDELIVERED LINE IS MADE OF');
    say('  ------------------------------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PERIOD   ${from} to ${to}`);
    say('  MODE     read only');
    say('');

    const user = value('user', 'admin');
    const pass = await adminPassword({ user, base, isLocal, label: 'dry-runs.mjs' });
    if (!pass) { say('  No password given. Nothing was read.'); return finish(1); }

    let cookie = '';
    async function get(path) {
        const res = await fetch(`${base}${path}`, {
            method: 'GET',
            headers: { Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        });
        const text = await res.text();
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = null; }
        return { status: res.status, body };
    }

    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
    });
    if (!login.ok) {
        say(`  Could not sign in as ${user}: HTTP ${login.status}. Nothing was read.`);
        return finish(1);
    }
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

    const api = `/api/projects/${project}/uh`;

    /* ── find the invoice covering the period ──────────────────────────── */

    const list = await get(`${api}/invoices`);
    /* The endpoint answers { invoices: [...] }, not a bare array. Reported
       as two separate failures, because the first version printed "could
       not list invoices (HTTP 200)" -- a status that says it worked beside
       a message saying it did not, which tells the reader nothing about
       which half to go and look at. */
    if (list.status !== 200) {
        say(`  Could not list invoices: HTTP ${list.status}.`);
        return finish(1);
    }
    const invoices = Array.isArray(list.body) ? list.body : (list.body?.invoices ?? null);
    if (!Array.isArray(invoices)) {
        say('  The invoice list came back in a shape this script does not know:');
        say(`    ${Object.keys(list.body ?? {}).join(', ') || '(empty)'}`);
        return finish(1);
    }
    const match = invoices.find((i) => i.periodFrom === from && i.periodTo === to);
    if (!match) {
        say(`  No invoice covers exactly ${from} to ${to}. The ones that exist:`);
        for (const i of invoices.slice(0, 12)) {
            say(`    ${pad(i.number, 22)} ${i.periodFrom} to ${i.periodTo}  [${i.status}]`);
        }
        say('');
        return finish(1);
    }
    say(`  INVOICE  ${match.number}  [${match.status}]`);
    say('');

    const detail = await get(`${api}/invoices/${match.id}`);
    if (detail.status !== 200 || !detail.body) {
        say(`  Could not read the invoice (HTTP ${detail.status}).`);
        return finish(1);
    }
    const lines = Array.isArray(detail.body.lines) ? detail.body.lines : [];
    const dry = lines.filter((l) => l.dryRun === true);

    if (dry.length === 0) {
        say('  Nothing undelivered in this period.');
        say('');
        return finish(0);
    }

    /* ── the split that the invoice shows as one number ────────────────── */

    const byZone = new Map();
    for (const l of dry) {
        const key = l.zone === null ? 'out of area' : `zone ${l.zone}`;
        const z = byZone.get(key) ?? { deliveries: 0, items: 0, cents: 0 };
        z.deliveries += 1;
        z.items += l.items;
        z.cents += l.dryRunCents;
        byZone.set(key, z);
    }

    const totalItems = dry.reduce((n, l) => n + l.items, 0);
    const totalCents = dry.reduce((n, l) => n + l.dryRunCents, 0);

    say('  BY ZONE');
    say(`    ${pad('', 14)}${'deliveries'.padStart(11)}${'items'.padStart(8)}${'each'.padStart(8)}${'amount'.padStart(12)}`);
    for (const [zone, z] of [...byZone.entries()].sort()) {
        const each = (z.items / z.deliveries).toFixed(1);
        say(`    ${pad(zone, 14)}${String(z.deliveries).padStart(11)}${String(z.items).padStart(8)}${each.padStart(8)}${money(z.cents).padStart(12)}`);
    }
    say(`    ${pad('total', 14)}${String(dry.length).padStart(11)}${String(totalItems).padStart(8)}${''.padStart(8)}${money(totalCents).padStart(12)}`);
    say('');
    /* The arithmetic the invoice row cannot show, because its own count is
       deliveries and its own amount is driven by items. */
    say(`    ${totalItems} items is what the ${money(totalCents)} is built from, not ${dry.length} deliveries.`);
    say('');

    /* ── the ones carrying an unusual number of items ──────────────────── */

    const heavy = dry.filter((l) => l.items > loud).sort((a, b) => b.items - a.items);
    if (heavy.length === 0) {
        say(`  Nothing carrying more than ${loud} failed items. No outliers to open.`);
        say('');
        return finish(0);
    }

    say(`  CARRYING MORE THAN ${loud} FAILED ITEMS`);
    say('');
    for (const l of heavy) {
        say(`    order ${pad(l.orderId, 9)} ${pad(l.serviceDate, 12)} ${pad(l.zone === null ? 'out of area' : `zone ${l.zone}`, 12)}`
            + `${String(l.items).padStart(4)} items${money(l.dryRunCents).padStart(11)}`);

        /* What the order itself says, so a quantity keyed with an extra
           digit and a consignment wrongly marked failed can be told apart.
           Counts and outcomes only -- never the description, which is a
           drug name against a person. */
        const o = await get(`${api}/orders/${l.orderId}`);
        if (o.status !== 200 || !o.body) {
            say(`        (could not open the order: HTTP ${o.status})`);
            continue;
        }
        const pkgs = Array.isArray(o.body.packages) ? o.body.packages : [];
        const failed = pkgs.filter((p) => p.outcome === 'failed');
        const qty = (ps) => ps.reduce((n, p) => n + Number(p.quantity ?? 0), 0);
        say(`        ${pkgs.length} package${pkgs.length === 1 ? '' : 's'} on the order, `
            + `${qty(pkgs)} items in total; ${failed.length} marked failed, ${qty(failed)} items`);
        const sizes = failed.map((p) => p.quantity).join(', ');
        if (sizes !== '') say(`        failed package quantities: ${sizes}`);
        if (failed.length === pkgs.length && pkgs.length > 1) {
            say('        every package on the order failed: a whole consignment, or a blanket mark');
        }

        /* ───────── AGAINST THE LIST IT CAME IN ON, which is the only check
         * here that can tell a real bulk order from a mis-keyed one.
         *
         * The package shape cannot. On this contract every order carries
         * exactly ONE package holding the whole quantity, so "42 items"
         * and "4 keyed as 42" are structurally identical rows -- which is
         * why the first version of this script examined package counts and
         * learned nothing from eleven orders in a row.
         *
         * What does separate them is the company a row keeps. A pharmacy
         * that sends bulk orders sends several; a slipped finger produces
         * one row many times its neighbours. So this reads the quantities
         * on the same uploaded list and says where this order sits among
         * them.
         *
         * IT TAKES ONE FIELD. The list endpoint answers with names, phones
         * and addresses, because that is what a list is. Nothing but
         * `quantity` is read out of it and nothing but counts is printed.
         * The server audits the read as list.read, which is right:
         * somebody did open a list of patients to answer this. */
        const listId = o.body.dailyListId ?? null;
        if (listId === null) {
            say('        not from an uploaded list, so there is nothing to compare it against');
            say('');
            continue;
        }
        const imp = await get(`${api}/imports/${listId}`);
        if (imp.status !== 200 || !Array.isArray(imp.body?.orders)) {
            say(`        (could not open its uploaded list: HTTP ${imp.status})`);
            say('');
            continue;
        }
        const quantities = imp.body.orders
            .map((r) => Number(r.quantity ?? 0))
            .filter((n) => n > 0)
            .sort((a, b) => a - b);
        if (quantities.length === 0) {
            say('        its list records no quantities to compare against');
            say('');
            continue;
        }
        const median = quantities[Math.ceil(quantities.length / 2) - 1];
        const largest = quantities[quantities.length - 1];
        const alsoBig = quantities.filter((n) => n > median * 3).length;
        say(`        its list: ${String(imp.body.sourceFilename || '(no filename)')}, `
            + `${quantities.length} orders, median ${median} items, largest ${largest}`);
        if (qty(failed) > median * 3 && alsoBig <= 1) {
            say('        ** the ONLY row on that list far above its median. A quantity worth checking. **');
        } else if (alsoBig > 1) {
            say(`        ${alsoBig} rows on that list sit well above the median, so large orders are normal here`);
        } else {
            say('        in line with the rest of its list');
        }
        say('');
    }

    say('  Where a quantity is wrong, correct it on the order and re-open the draft:');
    say('  the invoice reprices every time it is opened until it is issued.');
    say('');
    return finish(0);
}

await main();
