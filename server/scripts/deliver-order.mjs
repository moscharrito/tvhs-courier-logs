#!/usr/bin/env node
/* Record one order as delivered, from a terminal.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS WRITES A PROOF OF DELIVERY, WHICH IS THE WHOLE REASON IT IS CAREFUL.
 *
 * `delivered` is not a flag on a row. It is a custody event with a name
 * against it: Scope 1.2.8 asks for the printed name of the person who took
 * the package, the figure it produces is billed to University Health, and
 * the completion percentage in the monthly report counts it. So there is no
 * default for --signed-name and there never will be. If nobody knows who
 * signed, the answer is not to invent one.
 *
 *   node server/scripts/deliver-order.mjs --order 12345 --reference N000000000
 *   node server/scripts/deliver-order.mjs --order 12345 --reference N000000000 \
 *       --base https://logs.izyglobalservices.com --i-mean-production
 *   node server/scripts/deliver-order.mjs --order 12345 --reference N000000000 \
 *       --signed-name "A. Patient" --at 2026-12-05T15:40 --apply \
 *       --base https://logs.izyglobalservices.com --i-mean-production
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE REFERENCE IS A SECOND KEY, NOT DECORATION.
 *
 * An order id is five digits and a typo in it is another patient's
 * delivery, marked delivered, billable, with somebody else's name on the
 * signature line. Dispatch shows both ("#12345 · N000000000") precisely
 * because one checks the other, so --reference is required and the run
 * stops if the order does not carry it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT WILL NOT MANUFACTURE THE STEPS IN FRONT OF IT.
 *
 * lifecycle.ts allows `delivered` only from `picked_up` or `failed`, and
 * refuses it outright once `returned_at` is set, because a driver who has
 * handed the medication back over a counter cannot then hand it to a
 * patient. If this order is `pending`, `ready` or `assigned`, the honest
 * record is that nobody has collected it yet; this script says so and stops
 * rather than quietly writing a pickup that did not happen.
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
const signedName = value('signed-name', '').trim();
const happenedAt = value('at', '').trim();
const note = value('note', '').trim();

const orderId = Number(value('order', ''));
if (!Number.isInteger(orderId) || orderId <= 0) {
    console.error('Pass --order with the order id, e.g. --order 12345.');
    process.exit(1);
}

const reference = value('reference', '').trim();
if (reference === '') {
    console.error('Pass --reference with the reference shown beside the id, e.g. --reference N000000000.');
    console.error('It is checked against the order so a mistyped id cannot deliver somebody else\'s package.');
    process.exit(1);
}

if (apply && signedName === '') {
    console.error('Pass --signed-name with the printed name of the person who took the package.');
    console.error('It goes on the proof of delivery and is billed to the client. There is no default.');
    process.exit(1);
}

/* An ISO instant or a local "YYYY-MM-DDTHH:mm". Anything else is likelier a
   typo than an intention, and a wrong delivery time lands in the on-time
   figures as well as on the record. */
if (happenedAt !== '' && Number.isNaN(Date.parse(happenedAt))) {
    console.error(`--at "${happenedAt}" is not a date I can read. Use 2026-12-05T15:40.`);
    process.exit(1);
}

if (apply && !isLocal && !has('i-mean-production')) {
    console.error(`Refusing to deliver order ${orderId} on ${base} without --i-mean-production.`);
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

const line = (label, v) => console.log(`    ${String(label).padEnd(14)}${v ?? ''}`);

async function main() {
    const pass = await adminPassword({ user, base, isLocal, label: 'deliver-order.mjs', askLocally: true });
    if (pass === '') { console.error('No password given. Nothing was done.'); process.exitCode = 1; return; }

    console.log(`\n  SERVER   ${base}`);
    console.log(`  PROJECT  ${project}`);
    console.log(`  ${isLocal ? '** LOCAL server, not production **' : 'Remote server.'}`);
    console.log(`  MODE     ${apply ? '** RECORDING A DELIVERY **' : 'read only -- pass --apply to record it'}\n`);

    const login = await call('/api/login', {
        method: 'POST', body: JSON.stringify({ username: user, password: pass }),
    });
    if (login.status !== 200) {
        console.error(`  Could not sign in as ${user}: HTTP ${login.status}`);
        process.exitCode = 1;
        return;
    }

    const got = await call(`/api/projects/${project}/uh/orders/${orderId}`);
    if (got.status === 404) {
        console.error(`  There is no order ${orderId} on project ${project}. Nothing was done.`);
        process.exitCode = 1;
        return;
    }
    if (got.status !== 200) {
        console.error(`  Could not read order ${orderId}: HTTP ${got.status}`);
        process.exitCode = 1;
        return;
    }

    const o = got.body ?? {};
    const onFile = String(o.reference || o.externalRef || '');

    const sites = await call(`/api/projects/${project}/uh/sites`);
    const siteName = (Array.isArray(sites.body) ? sites.body : [])
        .find((s) => Number(s.id) === Number(o.siteId))?.name;

    console.log(`  ORDER ${orderId}`);
    line('Reference', onFile || '(none)');
    line('Pharmacy', siteName ?? `site ${o.siteId}`);
    line('Service', `${o.serviceType ?? '?'} · ${o.serviceDate ?? '?'}`);
    line('Status', o.status);
    line('Recipient', o.recipientName);
    line('Courier', o.assignedToName || o.assignedTo || 'not assigned');
    if (o.returnedAt) line('Returned', o.returnedAt);
    console.log('');

    /* THE TWO KEYS MUST AGREE. Compared loosely on case and surrounding
       space only -- not on punctuation, because a reference that differs by
       a character is a different reference and the point is to catch that. */
    if (onFile.toUpperCase() !== reference.toUpperCase()) {
        console.error(`  REFERENCE MISMATCH. Order ${orderId} carries "${onFile || '(none)'}", not "${reference}".`);
        console.error('  Nothing was done. Check the id against the row in Dispatch.');
        process.exitCode = 1;
        return;
    }

    if (o.status === 'delivered') {
        console.log('  Already delivered. Nothing to do.');
        return;
    }

    /* The same rules lifecycle.ts enforces, checked here so the refusal is a
       sentence about this order rather than an HTTP 409 after the fact. */
    if (o.status === 'failed' && o.returnedAt) {
        console.error('  These packages were returned to the pharmacy, so this delivery cannot be');
        console.error('  completed. If they went back out, that is a new order, not this one.');
        process.exitCode = 1;
        return;
    }
    if (!['picked_up', 'failed'].includes(String(o.status))) {
        console.error(`  Cannot record a delivery from status "${o.status}".`);
        console.error('  A delivery is only legal after a pickup (picked_up) or a dry run (failed).');
        console.error('  If the package was collected, record the pickup first -- in Dispatch or the');
        console.error('  courier app -- so the custody chain says what actually happened.');
        process.exitCode = 1;
        return;
    }

    if (!apply) {
        console.log(`  Would record: delivered${o.status === 'failed' ? ', completing the earlier dry run' : ''}.`);
        console.log(`  Signed by:    ${signedName === '' ? '** --signed-name not given **' : signedName}`);
        console.log(`  At:           ${happenedAt === '' ? 'now' : happenedAt}`);
        console.log('');
        console.log('  Nothing was recorded. Read the above, then run again with --apply.');
        return;
    }

    const payload = { type: 'delivered', signedName };
    if (happenedAt !== '') payload.at = new Date(happenedAt).toISOString();
    if (note !== '') payload.note = note;

    const res = await call(`/api/projects/${project}/uh/orders/${orderId}/events`, {
        method: 'POST', body: JSON.stringify(payload),
    });
    if (res.status !== 200 && res.status !== 201) {
        console.error(`  The delivery was refused: HTTP ${res.status}`);
        console.error(typeof res.body === 'string' ? res.body.slice(0, 300) : JSON.stringify(res.body, null, 2));
        process.exitCode = 1;
        return;
    }

    /* Read it back rather than trust the write. Same reason check-state.mjs
       exists: "did that apply?" has been answered wrongly from scrollback. */
    const after = await call(`/api/projects/${project}/uh/orders/${orderId}`);
    const now = after.body ?? {};
    console.log('  DELIVERED');
    line('Status', now.status);
    line('Delivered', now.deliveredAt ?? '(not returned by the API)');
    line('Signed by', now.signedName ?? signedName);
    if (now.status !== 'delivered') {
        console.error('\n  The server accepted the event but the order is not delivered. Check Dispatch.');
        process.exitCode = 1;
    }
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
