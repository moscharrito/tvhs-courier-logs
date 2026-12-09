#!/usr/bin/env node
/* Delete every delivery assigned to one driver in a date range.
 *
 *   node server/scripts/delete-driver-orders.mjs \
 *       --username someone@example.com --from 2026-12-01 --to 2026-12-31 \
 *       --base https://logs.izyglobalservices.com
 *   ... --apply --i-mean-production --reason "test work on a live board"
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY A SCRIPT, WHEN DISPATCH CAN DELETE ONE FROM THE SCREEN.
 *
 * Because the screen is right for one and wrong for forty. Deleting forty
 * deliveries by clicking forty confirmations is how the fortieth gets
 * clicked without being read, and the thing this is usually asked for -- a
 * month of somebody's test work on a live board -- is never one row.
 *
 * It is the SAME DELETE either way. Every order goes through
 * DELETE /uh/orders/:id, one call each, so each one writes its own audit
 * row naming the reference, the pharmacy, the date, the status and the
 * invoices it was on. A bulk statement against the database would be faster
 * and would leave one line in the log for forty deliveries.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT A DELETE ACTUALLY TAKES, which is why this counts first.
 *
 * modules/uh/order-delete.ts: the order, its messages, its custody events,
 * its patient messages, its delivery requests, its discrepancies, ITS
 * INVOICE LINES, its notifications, its run stop, its packages, its daily
 * list row, and its photographs out of the bucket. There is no undo and
 * nothing to restore from. What survives is the audit row.
 *
 * THE INVOICE LINE IS THE ONE PEOPLE DO NOT EXPECT. An order on an invoice
 * we have ISSUED still deletes, and when it goes its line goes with it --
 * leaving an invoice whose frozen total no longer matches the lines behind
 * it, which is a number we have already sent somebody. So this refuses to
 * apply when any order in the range is on an issued or paid invoice, and
 * --including-billed is the second decision that overrides it. The dry run
 * names the invoices either way.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT MATCHES ON THE USERNAME, EXACTLY, AND CHECKS ITS OWN WORK.
 *
 * `assignedTo` on the orders endpoint is a dispatcher's search box: it
 * matches a typed fragment against usernames AND display names, so one
 * string can match several people. That is right for a filter and
 * catastrophic here. Every row that comes back is checked against the
 * username given, and anything that does not match it exactly is dropped
 * and reported rather than deleted.
 *
 * IT DOES NOT TOUCH THE ACCOUNT. The login, the membership and the
 * application all stay; only the work goes. Same rule as
 * clear-test-work.mjs.
 *
 * NO PATIENT DATA. It prints order ids, references, dates, service levels
 * and statuses. Not a name, not an address, not a telephone number -- this
 * output gets pasted into messages.
 */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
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
const username = value('username').trim();
const from = value('from').trim();
const to = value('to').trim();
const reason = value('reason').trim();
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(base);
const apply = has('apply');
const includingBilled = has('including-billed');

const say = (s = '') => console.log(s);
const line = (label, v) => say(`    ${String(label).padEnd(22)}${v ?? ''}`);
const finish = (code) => { process.exitCode = code; };

/* Statuses a driver has physically handled. The server refuses to delete
   one of these without a reason; this list is here so the dry run can say
   how many will need one BEFORE somebody runs --apply without it and
   watches forty calls fail. Kept in step with WORKED_STATUSES in
   modules/uh/orders.ts. */
const DRIVEN = ['picked_up', 'in_transit', 'arrived', 'delivered', 'attempted', 'returned'];

const DATE = /^\d{4}-\d{2}-\d{2}$/;

if (!username) {
    say('  --username is required: the exact username of the account whose work goes.');
    finish(1);
} else if (!DATE.test(from) || !DATE.test(to)) {
    say('  --from and --to are required, as YYYY-MM-DD.');
    finish(1);
} else if (to < from) {
    say('  --to is before --from.');
    finish(1);
} else if (apply && !isLocal && !has('i-mean-production')) {
    say(`  Refusing to delete deliveries on ${base} without --i-mean-production.`);
    finish(1);
} else if (!isLocal && !/^https:/i.test(base)) {
    say('  Refusing to send an admin password over plain HTTP.');
    finish(1);
}

let cookie = '';
async function call(path, method = 'GET', body = null) {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            Accept: 'application/json',
            ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
        },
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
}

/** Every order assigned to this username in the range, paged to the end.
 *  The endpoint caps a page at 1000 and says where it got to. */
async function findOrders() {
    const mine = [];
    const strangers = [];
    let cursor = '';
    let total = 0;
    let matched = [];
    for (let page = 0; page < 200; page += 1) {
        const q = new URLSearchParams({
            assignedTo: username, from, to, limit: '1000', ...(cursor ? { cursor } : {}),
        });
        const res = await call(`/api/projects/${project}/uh/orders?${q.toString()}`);
        if (res.status !== 200) {
            say(`  Could not read the orders (HTTP ${res.status}). ${res.body?.error ?? ''}`);
            return null;
        }
        total = Number(res.body.total ?? 0);
        matched = res.body.courierMatch?.matched ?? matched;
        for (const o of res.body.orders ?? []) {
            /* THE CHECK ON THE SERVER'S OWN FILTER. See the note at the top:
               `assignedTo` is a search box and may have matched a second
               person. Anything that is not this account is set aside. */
            if (String(o.assignedTo ?? '') === username) mine.push(o);
            else strangers.push(o);
        }
        cursor = res.body.nextCursor ?? '';
        if (!cursor) break;
    }
    return { mine, strangers, total, matched };
}

/** Order ids that are on an invoice, and which invoice. Only invoices that
 *  have LEFT THE BUILDING: a draft re-prices on every read, so a delivery
 *  on one is not yet a delivery anybody has been charged for. */
async function billedOrders() {
    const res = await call(`/api/projects/${project}/uh/invoices`);
    if (res.status !== 200) return null;
    const sent = (res.body.invoices ?? []).filter((i) => i.status === 'issued' || i.status === 'paid');
    const onInvoice = new Map();
    for (const inv of sent) {
        /* Only the ones whose period can overlap the range. An invoice for
           September cannot hold a December delivery, and this contract has
           enough invoices that asking for all of them is a lot of lines. */
        if (inv.periodTo < from || inv.periodFrom > to) continue;
        const full = await call(`/api/projects/${project}/uh/invoices/${inv.id}`);
        if (full.status !== 200) continue;
        for (const l of full.body.lines ?? []) {
            const at = onInvoice.get(l.orderId) ?? [];
            at.push(`${inv.number} (${inv.status})`);
            onInvoice.set(l.orderId, at);
        }
    }
    return onInvoice;
}

async function main() {
    if (process.exitCode) return;

    say('');
    say('  DELIVERIES ASSIGNED TO ONE DRIVER');
    say('  ---------------------------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  DRIVER   ${username}`);
    say(`  DATES    ${from} to ${to}   (service date)`);
    say(`  MODE     ${apply ? '** DELETING THEM, PERMANENTLY **' : 'read only -- nothing is deleted'}`);
    say('');

    const pass = await adminPassword({ user, base, isLocal, label: 'delete-driver-orders.mjs', askLocally: true });
    if (!pass) { say('  No password given. Nothing was done.'); return finish(1); }

    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
        redirect: 'manual',
    });
    if (!login.ok) { say(`  Could not sign in as ${user}: HTTP ${login.status}.`); return finish(1); }
    const set = login.headers.getSetCookie?.() ?? [];
    cookie = set.length > 0
        ? set.map((c) => c.split(';')[0]).join('; ')
        : (login.headers.get('set-cookie') ?? '').split(';')[0];

    const found = await findOrders();
    if (!found) return finish(1);
    const { mine, strangers, matched } = found;

    if (matched.length > 0) {
        say('  THE FILTER MATCHED');
        for (const m of matched) line(m.username, m.username === username ? '(this one)' : '** not this account **');
        say('');
    }
    if (strangers.length > 0) {
        /* Not a warning about the data: a warning about the search box. */
        say(`  ${strangers.length} row(s) came back for somebody else and were set aside.`);
        say('');
    }

    if (mine.length === 0) {
        say(`  Nothing assigned to ${username} between ${from} and ${to}.`);
        say('  Nothing to delete.');
        return;
    }

    const byStatus = new Map();
    for (const o of mine) byStatus.set(o.status, (byStatus.get(o.status) ?? 0) + 1);
    const driven = mine.filter((o) => DRIVEN.includes(String(o.status)));

    const billed = await billedOrders();
    const onInvoice = billed === null ? new Map() : billed;
    const billedHere = mine.filter((o) => onInvoice.has(o.id));

    say('  WHAT IS THERE');
    line('Deliveries', mine.length);
    line('A driver handled', `${driven.length}${driven.length > 0 ? '  (each needs a reason)' : ''}`);
    line('On a sent invoice', billed === null
        ? '** could not read the invoices **'
        : `${billedHere.length}${billedHere.length > 0 ? '  ** already charged for **' : ''}`);
    say('');

    say('  BY STATUS');
    for (const [status, n] of [...byStatus.entries()].sort()) line(status, n);
    say('');

    say('  THE DELIVERIES');
    for (const o of mine.slice(0, 200)) {
        const invoices = onInvoice.get(o.id);
        say(`    ${String(o.id).padEnd(8)}${String(o.externalRef || '-').padEnd(16)}`
            + `${String(o.serviceDate).padEnd(12)}${String(o.serviceType).padEnd(11)}`
            + `${String(o.status).padEnd(12)}${invoices ? invoices.join(', ') : ''}`);
    }
    if (mine.length > 200) say(`    ... and ${mine.length - 200} more`);
    say('');

    if (!apply) {
        say('  Nothing was deleted.');
        say(`  To delete these ${mine.length}, run again with --apply`
            + `${isLocal ? '' : ' --i-mean-production'}`
            + `${driven.length > 0 ? ' --reason "..."' : ''}`
            + `${billedHere.length > 0 ? ' --including-billed' : ''}.`);
        say('  There is no undo. The audit log is what survives.');
        return;
    }

    if (billedHere.length > 0 && !includingBilled) {
        say(`  REFUSING. ${billedHere.length} of these are on an invoice we have already sent:`);
        for (const n of [...new Set(billedHere.flatMap((o) => onInvoice.get(o.id)))]) line('', n);
        say('');
        say('  Deleting one takes its invoice line with it, leaving a frozen total');
        say('  that no longer matches the lines behind it on a number somebody has.');
        say('  Pass --including-billed as well if that is what is wanted.');
        return finish(1);
    }
    if (driven.length > 0 && reason.length < 12) {
        say(`  REFUSING. ${driven.length} of these were handled by a driver, and the server`);
        say('  asks why before it destroys that work. Pass --reason "..." (a sentence).');
        return finish(1);
    }

    say('  DELETING');
    let gone = 0;
    const failed = [];
    for (const o of mine) {
        const res = await call(
            `/api/projects/${project}/uh/orders/${o.id}`, 'DELETE',
            reason ? { reason } : {},
        );
        if (res.status >= 200 && res.status < 300) {
            gone += 1;
            if (gone % 25 === 0) line('removed so far', gone);
        } else {
            failed.push(`${o.id} — HTTP ${res.status} ${res.body?.error ?? ''}`);
        }
    }
    line('Removed', gone);
    line('Refused', failed.length);
    for (const f of failed.slice(0, 20)) line('', f);
    say('');

    /* READ BACK. The same question asked again, so "it worked" is something
       the server says rather than something this script claims. */
    const after = await findOrders();
    if (after) line('Left in that range', after.mine.length);
    say('');
}

main().catch((e) => { say(`  Failed: ${e?.message ?? e}`); finish(1); });
