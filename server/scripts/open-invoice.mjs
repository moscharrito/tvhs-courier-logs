#!/usr/bin/env node
/* Open a draft invoice for a period, then read it back and check how one
 * pharmacy's deliveries were zoned.
 *
 *   node server/scripts/open-invoice.mjs --from 2026-11-15 --to 2026-11-28 \
 *       --base https://logs.izyglobalservices.com
 *   node server/scripts/open-invoice.mjs --from 2026-11-15 --to 2026-11-28 \
 *       --apply --base https://logs.izyglobalservices.com --i-mean-production
 *   node server/scripts/open-invoice.mjs --verify UH-2026-11-003 \
 *       --base https://logs.izyglobalservices.com
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY OPENING ONE IS ALSO HOW YOU CHECK A PRICING CHANGE.
 *
 * A draft is not a stored document. invoices.ts prices it from the live
 * orders every single time it is read -- "a draft is recomputed; anything
 * else is read back exactly as issued" -- so the lines on a draft are the
 * server's current answer, not a snapshot of the answer it gave when the
 * invoice was opened. That makes a draft the only honest way to ask "what
 * does this period bill NOW", and it is why --check below reads the real
 * lines rather than recomputing anything itself.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT WILL NOT DO.
 *
 * It opens a DRAFT and stops. It does not issue, does not mark paid, does
 * not adjust, does not void, and nothing it creates can be sent to anybody.
 * A draft is deletable, so a wrong period is recoverable:
 *
 *   DELETE /api/projects/uh/uh/invoices/:id   (Invoices screen, or by hand)
 *
 * The two guards in the server are left to the server on purpose -- a period
 * that is not over yet, and a period another invoice already covers, both
 * come back as a refusal with a reason, and that refusal is printed. Two
 * invoices across one delivery is how a client gets billed twice.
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
const apply = has('apply');
const from = value('from', '');
const to = value('to', '');
const siteCode = value('site', '').toLowerCase();          // scope the invoice
const checkCode = value('check', 'bc3').toLowerCase();     // pharmacy to inspect
const expectZone = value('expect-zone', '1');
const verify = value('verify', '').trim();                 // existing id or number
const notes = value('notes', '');

if (verify === '' && (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to))) {
    console.error('Pass --from and --to as dates, e.g. --from 2026-11-15 --to 2026-11-28.');
    console.error('Or pass --verify with an invoice number to inspect one that exists.');
    process.exit(1);
}
if (verify === '' && to < from) {
    console.error(`--to ${to} is before --from ${from}.`);
    process.exit(1);
}
if (apply && !isLocal && !has('i-mean-production')) {
    console.error(`Refusing to open an invoice on ${base} without --i-mean-production.`);
    process.exit(1);
}
if (!isLocal && !/^https:/i.test(base)) {
    console.error('Refusing to send an admin password over plain HTTP.');
    process.exit(1);
}

let cookie = '';
async function call(pathname, options = {}) {
    const res = await fetch(base + pathname, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...(cookie ? { Cookie: cookie } : {}),
            ...(options.headers ?? {}),
        },
        redirect: 'manual',
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* an error page, kept as text */ }
    return { status: res.status, body };
}

const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = (s, n) => String(s).padEnd(n);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const line = (label, v) => console.log(`    ${pad(label, 16)}${v ?? ''}`);

/* ── the check: how did ONE pharmacy's lines come out ───────────────────── */
function inspect(invoice, pharmacyName) {
    const lines = invoice.lines ?? [];
    const mine = lines.filter((l) => String(l.pharmacy) === pharmacyName);

    console.log(`\n  ${checkCode.toUpperCase()} LINES ON THIS INVOICE`);
    if (mine.length === 0) {
        console.log(`    No lines for ${pharmacyName} in this period. Nothing to check.`);
        return null;
    }

    const byZone = new Map();
    for (const l of mine) {
        const key = l.zone === null || l.zone === undefined ? 'no zone' : `zone ${l.zone}`;
        const cur = byZone.get(key) ?? { n: 0, cents: 0 };
        byZone.set(key, { n: cur.n + 1, cents: cur.cents + Number(l.amountCents ?? 0) });
    }
    for (const [z, v] of [...byZone].sort()) {
        console.log(`    ${pad(z, 12)}${pad(plural(v.n, 'line'), 12)}${money(v.cents)}`);
    }

    const perMile = mine.filter((l) => Number(l.outOfAreaCents ?? 0) > 0);
    const want = expectZone === '' ? null : Number(expectZone);
    const offZone = want === null ? [] : mine.filter((l) => Number(l.zone) !== want);

    console.log('');
    line('Lines', mine.length);
    line('Billed', money(mine.reduce((a, l) => a + Number(l.amountCents ?? 0), 0)));
    line('Per-mile', perMile.length === 0
        ? 'none'
        : `${plural(perMile.length, 'line')}, ${money(perMile.reduce((a, l) => a + Number(l.outOfAreaCents ?? 0), 0))}`);

    const sample = mine.find((l) => String(l.note ?? '') !== '');
    if (sample) console.log(`\n    Note on a line:\n      ${String(sample.note).replace(/(.{72}\s)/g, '$1\n      ')}`);

    const ok = offZone.length === 0 && perMile.length === 0;
    console.log('');
    if (want === null) {
        console.log('  No --expect-zone given, so nothing was asserted above.');
    } else if (ok) {
        console.log(`  CHECK PASSED. Every ${checkCode} line bills zone ${want}, and none carries a`);
        console.log('  per-mile out-of-area charge.');
    } else {
        console.log(`  CHECK FAILED against zone ${want}.`);
        if (offZone.length > 0) {
            console.log(`    ${plural(offZone.length, 'line')} not on zone ${want}:`);
            for (const l of offZone.slice(0, 10)) {
                console.log(`      ${l.serviceDate}  order ${l.orderId}  zone ${l.zone === null ? 'none' : l.zone}  ${money(l.amountCents)}`);
            }
            if (offZone.length > 10) console.log(`      ... and ${offZone.length - 10} more`);
        }
        if (perMile.length > 0) console.log(`    ${plural(perMile.length, 'line')} still carry a per-mile charge.`);
    }
    return ok;
}

async function main() {
    const pass = await adminPassword({ user, base, isLocal, label: 'open-invoice.mjs', askLocally: true });
    if (pass === '') { console.error('No password given. Nothing was done.'); process.exitCode = 1; return; }

    console.log(`\n  SERVER   ${base}`);
    console.log(`  PROJECT  ${project}`);
    console.log(`  ${isLocal ? '** LOCAL server, not production **' : 'Remote server.'}`);
    console.log(`  MODE     ${verify !== '' ? 'read only -- inspecting an invoice that exists' : apply ? '** OPENING A DRAFT INVOICE **' : 'read only -- pass --apply to open it'}\n`);

    const login = await call('/api/login', {
        method: 'POST', body: JSON.stringify({ username: user, password: pass }),
    });
    if (login.status !== 200) {
        console.error(`  Could not sign in as ${user}: HTTP ${login.status}`);
        process.exitCode = 1;
        return;
    }

    const sites = await call(`/api/projects/${project}/uh/sites`);
    const all = Array.isArray(sites.body) ? sites.body : [];
    const checkSite = all.find((s) => String(s.code).toLowerCase() === checkCode);
    if (!checkSite) {
        console.error(`  No pharmacy with code "${checkCode}" on project ${project}.`);
        process.exitCode = 1;
        return;
    }
    const scopeSite = siteCode === '' ? null : all.find((s) => String(s.code).toLowerCase() === siteCode);
    if (siteCode !== '' && !scopeSite) {
        console.error(`  No pharmacy with code "${siteCode}" to scope the invoice to.`);
        process.exitCode = 1;
        return;
    }

    /* ── inspect one that exists, and stop ─────────────────────────────── */
    if (verify !== '') {
        const list = await call(`/api/projects/${project}/uh/invoices`);
        const invoices = (list.body ?? {}).invoices ?? [];
        const found = invoices.find((i) => String(i.number) === verify || String(i.id) === verify);
        if (!found) {
            console.error(`  No invoice "${verify}". Numbers on file: ${invoices.map((i) => i.number).join(', ') || '(none)'}`);
            process.exitCode = 1;
            return;
        }
        const full = await call(`/api/projects/${project}/uh/invoices/${found.id}`);
        const inv = full.body ?? {};
        console.log(`  INVOICE ${inv.number}`);
        line('Status', inv.status);
        line('Period', `${inv.periodFrom} to ${inv.periodTo}`);
        line('Lines', inv.lineCount);
        line('Total', money(inv.totalCents ?? 0));
        if (inv.status !== 'draft') {
            console.log('\n  This invoice is not a draft, so its lines are read back exactly as they');
            console.log('  were issued. A pricing change does NOT move them.');
        }
        inspect(inv, String(checkSite.name));
        return;
    }

    /* ── what already covers this period ───────────────────────────────── */
    const list = await call(`/api/projects/${project}/uh/invoices`);
    const invoices = (list.body ?? {}).invoices ?? [];
    const clash = invoices.filter((i) => i.status !== 'void'
        && String(i.periodFrom) <= to && String(i.periodTo) >= from
        && ((i.siteId ?? null) === (scopeSite ? Number(scopeSite.id) : null)));

    console.log(`  PERIOD   ${from} to ${to}`);
    console.log(`  SCOPE    ${scopeSite ? `${scopeSite.name} only` : 'every pharmacy'}`);
    console.log(`  CHECKING ${checkSite.name} (code ${checkCode})\n`);

    console.log('  INVOICES ALREADY COVERING THIS PERIOD');
    if (clash.length === 0) console.log('    (none)');
    for (const i of clash) console.log(`    ${pad(i.number, 22)}${pad(i.status, 9)}${i.periodFrom} to ${i.periodTo}`);
    console.log('');

    if (!apply) {
        if (clash.length > 0) {
            console.log('  The server will REFUSE this with invoice.overlaps, because two invoices');
            console.log('  across one delivery is how a client gets billed twice. Inspect the one');
            console.log(`  that exists instead:  --verify ${clash[0].number}`);
        } else {
            console.log(`  Would open a DRAFT invoice for ${from} to ${to}.`);
            console.log('  A draft is priced live on every read and cannot be sent to anybody.');
            console.log('');
            console.log('  Nothing was created. Run again with --apply to open it.');
        }
        return;
    }

    const payload = { from, to, notes };
    if (scopeSite) payload.siteId = Number(scopeSite.id);
    const made = await call(`/api/projects/${project}/uh/invoices`, {
        method: 'POST', body: JSON.stringify(payload),
    });
    if (made.status !== 201) {
        console.error(`  The invoice was refused: HTTP ${made.status}`);
        console.error(typeof made.body === 'string' ? made.body.slice(0, 400) : JSON.stringify(made.body, null, 2));
        process.exitCode = 1;
        return;
    }

    /* Read it back rather than trust the write. The POST response is already
       a priced draft, but reading it again is the same thing a person does
       when they open the screen, and that is the figure they will quote. */
    const after = await call(`/api/projects/${project}/uh/invoices/${made.body.id}`);
    const inv = after.body ?? {};

    console.log('  DRAFT OPENED');
    line('Number', inv.number);
    line('Status', inv.status);
    line('Period', `${inv.periodFrom} to ${inv.periodTo}`);
    line('Lines', inv.lineCount);
    line('Excluded', `${inv.excludedCount} not billable`);
    line('Subtotal', money(inv.subtotalCents ?? 0));
    line('Total', money(inv.totalCents ?? 0));

    if (Array.isArray(inv.byZone) && inv.byZone.length > 0) {
        console.log('\n  EVERY PHARMACY, BY ZONE');
        for (const z of inv.byZone) {
            const label = z.zone === null || z.zone === undefined ? 'no zone' : `zone ${z.zone}`;
            console.log(`    ${pad(label, 12)}${pad(plural(z.count, 'line'), 12)}${money(z.cents)}`);
        }
    }

    const ok = inspect(inv, String(checkSite.name));

    console.log('');
    console.log(`  It is a DRAFT. Nothing has been sent. To remove it: delete ${inv.number} on the`);
    console.log('  Invoices screen. To bill it, issue it there once the figures are agreed.');
    if (ok === false) process.exitCode = 1;
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
