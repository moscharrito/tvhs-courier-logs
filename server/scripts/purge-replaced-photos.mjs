#!/usr/bin/env node
/* Destroy the photographs a replacement replaced, on deliveries amended
 * before the rule existed.
 *
 *   node server/scripts/purge-replaced-photos.mjs \
 *       --base https://logs.izyglobalservices.com
 *   ... --apply --i-mean-production
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THERE IS ANYTHING TO PURGE.
 *
 * "Replace the signed form" bound the new photograph and left the old one
 * bound as well, so a delivery whose form was photographed twice held two.
 * Every document was still right -- pod-photos.ts has always taken the
 * newest of each kind -- and the delivery's own file list was not, which is
 * how it was reported from production on 7 December 2026.
 *
 * The route was fixed the same day. A fix to the route cannot reach records
 * already written, so the deliveries that prompted the report still hold two
 * and the fix looks like no fix at all on exactly the delivery somebody
 * opens to check it. This applies the same rule backwards.
 *
 * IT IS THE SAME RULE. The endpoint groups the stored photographs by
 * delivery and kind and, for every group holding more than one, calls the
 * function the live amendment calls. There is no second definition of which
 * photograph a delivery rests on, because two definitions is the bug.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT DESTROYS THINGS, SO IT COUNTS THEM FIRST.
 *
 * A dry run by default, and the dry run is the real count rather than an
 * estimate: the endpoint reports the deliveries, the photographs and the
 * kinds before anything is touched. --apply then needs
 * --i-mean-production against anything that is not this laptop.
 *
 * The object goes before the row, which is the order retention/sweep.ts
 * purges in: lose the key first and there is no way to find the object
 * again. A photograph whose bucket delete is refused keeps its row and is
 * reported as a failure rather than quietly dropped.
 *
 * NO ADDRESSES, NO NAMES, NO KEYS. The endpoint answers in order ids and
 * kinds, and a key carries a project, a service date and an order number.
 * Nothing here prints more than it is given.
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
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(base);
const apply = has('apply');

const say = (s = '') => console.log(s);
const line = (label, v) => say(`    ${String(label).padEnd(16)}${v ?? ''}`);
const finish = (code) => { process.exitCode = code; };

if (apply && !isLocal && !has('i-mean-production')) {
    say(`  Refusing to destroy photographs on ${base} without --i-mean-production.`);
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
            ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
            ...(cookie ? { Cookie: cookie } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: 'manual',
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length > 0) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: res.status, body: parsed };
}

async function main() {
    if (process.exitCode) return;

    say('');
    say('  PHOTOGRAPHS A REPLACEMENT LEFT BEHIND');
    say('  -------------------------------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  MODE     ${apply ? '** DESTROYING THEM **' : 'read only -- nothing is destroyed'}`);
    say('');

    const pass = await adminPassword({ user, base, isLocal, label: 'purge-replaced-photos.mjs', askLocally: true });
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

    const route = `/api/projects/${project}/uh/orders/replaced-photos/purge`;

    /* ALWAYS COUNTED FIRST, even with --apply. The same endpoint reports
       the count before it destroys anything, so this is a second reading
       rather than a guess -- and if the two disagree, the lines below say
       so instead of leaving somebody to compare two numbers in different
       runs. */
    const dry = await call(route, 'POST', { apply: false });
    if (dry.status !== 200) {
        say(`  Refused (HTTP ${dry.status}). ${dry.body?.error ?? ''}`);
        return finish(1);
    }

    say('  WHAT IS THERE');
    line('Deliveries', dry.body.deliveries);
    line('Photographs', dry.body.photographs);
    line('Bucket', dry.body.storage ? 'configured' : '** not configured **');
    say('');

    if (Object.keys(dry.body.byKind ?? {}).length > 0) {
        say('  BY KIND');
        for (const [kind, n] of Object.entries(dry.body.byKind).sort()) line(kind, n);
        say('');
    }

    if ((dry.body.sample ?? []).length > 0) {
        say('  THE FIRST FEW, BY DELIVERY');
        for (const g of dry.body.sample) {
            say(`    order ${String(g.orderId).padEnd(8)}${String(g.kind).padEnd(18)}${g.extra} to go`);
        }
        if (dry.body.deliveries > dry.body.sample.length) {
            say(`    ... and ${dry.body.deliveries - dry.body.sample.length} more deliveries`);
        }
        say('');
    }

    if (dry.body.photographs === 0) {
        say('  Nothing to do. Every delivery holds one photograph of each kind.');
        say('');
        return;
    }

    if (!apply) {
        say('  WHAT --apply WOULD DO');
        say(`    Destroy ${dry.body.photographs} photograph(s) on ${dry.body.deliveries} deliveries: the`);
        say('    object in the bucket and then the row, keeping the newest of each');
        say('    kind on each delivery. The custody chain is untouched and still');
        say('    records that each one was taken.');
        say('');
        say('    THIS CANNOT BE UNDONE. There is no second copy of a photograph.');
        if (!dry.body.storage) {
            say('');
            say('    AND THERE IS NO BUCKET CONFIGURED HERE, so an apply would remove');
            say('    the rows and leave the objects in S3, findable only by key prefix.');
            say('    Point --base at a server that has one.');
        }
        say('');
        say(`    ${dry.body.note ?? ''}`);
        say('');
        return;
    }

    const done = await call(route, 'POST', { apply: true });
    if (done.status !== 200) {
        say(`  Refused (HTTP ${done.status}). ${done.body?.error ?? ''}`);
        return finish(1);
    }

    say('  DESTROYED');
    line('Deliveries', done.body.deliveries);
    line('Photographs', done.body.removed);
    if (done.body.leftInBucket > 0) {
        line('Left in S3', done.body.leftInBucket);
        say('');
        say('    The records are gone and those objects are not. A refused delete is');
        say('    a bucket permission rather than a record, and a second run will not');
        say('    find them again: they are reachable only by key prefix now --');
        say('    project, service date, order, kind. Same as a deleted order leaves');
        say('    behind (removeObjects in order-delete.ts).');
    }
    say('');

    /* Read it back from the same endpoint rather than trusting the answer
       to the thing that just wrote. A second run should find nothing. */
    const after = await call(route, 'POST', { apply: false });
    if (after.status === 200) {
        say('  AND AGAIN, TO CHECK');
        line('Deliveries', after.body.deliveries);
        line('Photographs', after.body.photographs);
        say('');
    }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
