#!/usr/bin/env node
/* What would change, and what cannot, if one pharmacy billed at a flat zone.
 *
 *   node server/scripts/site-zone-exposure.mjs --site bc3 --from 2026-11-15 \
 *       --base https://logs.izyglobalservices.com
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS. A pricing rule changes drafts and nothing else: the
 * moment an invoice is issued its lines are frozen and read back exactly as
 * sent. So "we have changed how BC3 bills" is two questions, and only the
 * second one costs money:
 *
 *   WHAT REPRICES   deliveries not yet on an issued invoice. These simply
 *                   come out at the new figure next time the draft is
 *                   opened. Nothing to do.
 *   WHAT CANNOT     deliveries already billed. Changing those means a
 *                   credit or a reissue, by hand, with the client told.
 *
 * This prints both, with the money against each, so that decision is made
 * on figures rather than on an impression.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * READ ONLY, AND STRUCTURALLY SO. There is no method here but GET, apart
 * from the login. It cannot issue, adjust, void or reprice anything, so it
 * needs no --apply and no guard about which server it is pointed at: the
 * worst a wrong --base can do is answer about the wrong one, and it prints
 * which one it asked.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE "WOULD BE" FIGURE IS AN ESTIMATE AND IS LABELLED AS ONE. It reprices
 * the base only -- zone rate at --zone, from the live schedule -- and
 * carries every surcharge through untouched. The server is the authority
 * on what a line bills; this is here to size a decision, not to replace it.
 */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const has = (flag) => args.includes(`--${flag}`);
const value = (name, fallback) => {
    const joined = args.find((a) => a.startsWith(`--${name}=`));
    if (joined) return joined.slice(name.length + 3);
    const at = args.indexOf(`--${name}`);
    if (at === -1) return fallback;
    const next = args[at + 1];
    return next === undefined || next.startsWith('--') ? fallback : next;
};

const base = (value('base', process.env['SEED_BASE'] ?? 'http://127.0.0.1:3000')).replace(/\/$/, '');
const project = value('project', 'uh');
const user = value('user', 'admin');
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(base);
const siteCode = value('site', 'bc3').toLowerCase();
const from = value('from', '2026-11-15');
const to = value('to', '');
const flatZone = Number(value('zone', '1'));

if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    console.error(`--from "${from}" is not a date. Use 2026-11-15.`);
    process.exit(1);
}
if (to !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    console.error(`--to "${to}" is not a date. Use 2026-11-30.`);
    process.exit(1);
}
if (!isLocal && !/^https:/i.test(base)) {
    console.error('Refusing to send an admin password over plain HTTP.');
    process.exit(1);
}

let cookie = '';
async function get(pathname) {
    const res = await fetch(base + pathname, {
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        redirect: 'manual',
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* an error page, kept as text */ }
    return { status: res.status, body };
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const pad = (s, n) => String(s).padEnd(n);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function main() {
    const pass = await adminPassword({ user, base, isLocal, label: 'site-zone-exposure.mjs', askLocally: true });
    if (pass === '') { console.error('No password given.'); process.exitCode = 1; return; }

    console.log(`\n  SERVER   ${base}`);
    console.log(`  ${isLocal ? '** LOCAL server, not production **' : 'Remote server.'}`);
    console.log(`  ASKING   ${siteCode} deliveries from ${from}${to === '' ? ' onwards' : ` to ${to}`}`);
    console.log('  READ ONLY. Nothing below is changed by running this.\n');

    const login = await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
        redirect: 'manual',
    });
    const set = login.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    if (login.status !== 200) {
        console.error(`  Could not sign in as ${user}: HTTP ${login.status}`);
        process.exitCode = 1;
        return;
    }

    const sites = await get(`/api/projects/${project}/uh/sites`);
    const site = (Array.isArray(sites.body) ? sites.body : [])
        .find((s) => String(s.code).toLowerCase() === siteCode);
    if (!site) {
        console.error(`  No pharmacy with code "${siteCode}" on project ${project}.`);
        process.exitCode = 1;
        return;
    }
    console.log(`  PHARMACY ${site.name} (id ${site.id})\n`);

    /* ── every order from that counter in the window, paged ─────────────── */
    const orders = [];
    let cursor = '';
    for (let guard = 0; guard < 200; guard++) {
        const q = new URLSearchParams({ siteId: String(site.id), from, limit: '200' });
        if (to !== '') q.set('to', to);
        if (cursor !== '') q.set('cursor', cursor);
        const page = await get(`/api/projects/${project}/uh/orders?${q.toString()}`);
        if (page.status !== 200) {
            console.error(`  Could not list orders: HTTP ${page.status}`);
            process.exitCode = 1;
            return;
        }
        const body = page.body ?? {};
        const rows = body.orders ?? body.rows ?? body.items ?? [];
        orders.push(...rows);
        const next = body.nextCursor ?? body.next ?? '';
        if (!next || rows.length === 0) break;
        cursor = String(next);
    }

    const billable = orders.filter((o) => o.status === 'delivered' || o.status === 'failed');
    console.log(`  ORDERS   ${orders.length} in the window, ${billable.length} with a billable outcome\n`);

    const byZone = new Map();
    for (const o of billable) {
        const z = o.zone === null || o.zone === undefined ? 'out of area (no zone)' : `zone ${o.zone}`;
        byZone.set(z, (byZone.get(z) ?? 0) + 1);
    }
    console.log('  AS THEY ARE ZONED NOW');
    for (const [z, n] of [...byZone].sort()) console.log(`    ${pad(z, 24)}${n}`);
    if (byZone.size === 0) console.log('    (none)');
    console.log('');

    /* ── the live zone rates, so the estimate uses real figures ──────────── */
    const pricing = await get(`/api/projects/${project}/uh/pricing`);
    const schedule = (pricing.body ?? {}).schedule ?? null;
    const flatRateCents = schedule === null
        ? null
        : Math.round(Number(schedule.zoneRates?.[flatZone] ?? 0) * 100);
    if (flatRateCents === null) {
        console.log('  No price schedule in effect today, so no estimate is possible.\n');
    } else {
        console.log(`  Zone ${flatZone} base rate today: ${money(flatRateCents)}\n`);
    }

    /* ── which invoices those orders already sit on ──────────────────────── */
    const invList = await get(`/api/projects/${project}/uh/invoices`);
    const invoices = (invList.body ?? {}).invoices ?? [];
    const inWindow = invoices.filter((i) => String(i.periodTo) >= from && (to === '' || String(i.periodFrom) <= to));

    const ids = new Set(billable.map((o) => Number(o.id)));
    let frozenLines = 0, frozenNow = 0, frozenWouldBe = 0;
    let draftLines = 0, draftNow = 0;

    console.log('  INVOICES COVERING THIS WINDOW');
    if (inWindow.length === 0) console.log('    (none)');

    const onAnInvoice = new Set();
    for (const inv of inWindow) {
        /* Fetched once and kept: the summary below needs the same lines, and
           an invoice document is not a small response. */
        const full = await get(`/api/projects/${project}/uh/invoices/${inv.id}`);
        const lines = (full.body ?? {}).lines ?? [];
        for (const l of lines) onAnInvoice.add(Number(l.orderId));
        const mine = lines.filter((l) => ids.has(Number(l.orderId)));
        const sumNow = mine.reduce((a, l) => a + Number(l.amountCents ?? 0), 0);

        /* Base swapped for the flat rate, every surcharge carried through.
           An out-of-area line loses its per-mile charge, which is the whole
           point of the change and the largest part of the difference. */
        const sumWouldBe = flatRateCents === null ? null : mine.reduce((a, l) => a
            + flatRateCents
            + Number(l.statCents ?? 0)
            + Number(l.afterHoursCents ?? 0)
            + Number(l.dryRunCents ?? 0), 0);

        const issued = inv.status !== 'draft';
        console.log(`    ${pad(inv.number, 22)}${pad(inv.status, 9)}${inv.periodFrom} to ${inv.periodTo}`);
        console.log(`      ${pad(`${siteCode} lines`, 20)}${mine.length} of ${lines.length}, currently ${money(sumNow)}`);
        if (sumWouldBe !== null && mine.length > 0) {
            const diff = sumNow - sumWouldBe;
            console.log(`      ${pad('at the flat zone', 20)}about ${money(sumWouldBe)} (${diff >= 0 ? 'over' : 'under'}billed by about ${money(Math.abs(diff))})`);
        }
        if (issued) { frozenLines += mine.length; frozenNow += sumNow; frozenWouldBe += sumWouldBe ?? 0; }
        else { draftLines += mine.length; draftNow += sumNow; }
    }
    console.log('');

    const unbilled = billable.filter((o) => !onAnInvoice.has(Number(o.id))).length;

    console.log('  ───────────────────────── WHAT THIS MEANS ─────────────────────────');
    console.log(`  Reprices by itself   ${plural(draftLines + unbilled, 'delivery', 'deliveries')}`);
    console.log(`                       ${draftLines} on a draft invoice, ${unbilled} not yet on one.`);
    console.log('                       These come out at the new figure when the draft is');
    console.log('                       next opened. Nothing to do.');
    console.log('');
    if (frozenLines === 0) {
        console.log('  Needs a credit       NOTHING. No issued invoice bills this pharmacy in');
        console.log('                       this window, so the change is free to make.');
    } else {
        console.log(`  Needs a decision     ${plural(frozenLines, 'delivery', 'deliveries')} on an ISSUED invoice, which will`);
        console.log(`                       NOT reprice. They billed ${money(frozenNow)}; at the flat`);
        console.log(`                       zone they would be about ${money(frozenWouldBe)}, a difference`);
        console.log(`                       of about ${money(Math.abs(frozenNow - frozenWouldBe))}.`);
        console.log('                       That is a credit note or a reissue, and a conversation');
        console.log('                       with University Health. Neither happens on its own.');
    }
    console.log('');
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
