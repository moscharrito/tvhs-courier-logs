#!/usr/bin/env node
/* Look up the delivery addresses on one service date.
 *
 *   node server/scripts/locate-deliveries.mjs --date 2026-11-18 \
 *       --base https://logs.izyglobalservices.com
 *   node server/scripts/locate-deliveries.mjs --date 2026-11-18 --site pavilion
 *   ... --apply --i-mean-production
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS DISCLOSES PROTECTED HEALTH INFORMATION, WHICH IS THE WHOLE REASON
 * IT IS A SEPARATE SCRIPT WITH ITS OWN FLAG.
 *
 * A delivery address is a patient's home. Sending one to a mapping provider
 * is a disclosure, permitted since 20 November 2026 only because a business
 * associate agreement covers the configured provider, and only where the
 * deployment sets GEO_BAA_COVERS_PATIENT_ADDRESSES. The server refuses
 * otherwise and says so; this script does not try to talk it round.
 *
 * It exists because the other callers are too narrow. out-of-area-miles.mjs
 * runs the lookup, but only for dates where a delivery is BLOCKED on a
 * missing address -- and an order that measured fine from the courier's
 * arrival fix is not blocked, so its address is never located and nothing
 * can answer "what ZIP does this street actually have". That is exactly the
 * case fix-order-zip.mjs needs an answer for.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT CANNOT TELL YOU HOW MANY BEFORE IT SENDS THEM, AND SAYS SO.
 *
 * The count of unlocated addresses on a date is known only to the endpoint
 * that locates them; nothing read-only exposes it. Inventing a second query
 * here to guess at it would be a second definition of "pending" that could
 * drift from the real one. So the dry run reports what it CAN -- the
 * provider, the permission, and the day's remaining quota -- and is honest
 * that the number comes back with the result.
 *
 * WHAT BOUNDS IT INSTEAD. The endpoint only selects orders with no
 * coordinates at all, so an address already located is never sent again,
 * and the geocode cache means a repeated address is answered from this
 * database. The result separates `located` from `disclosed`: the second is
 * the number that actually left the building, and it is the one an auditor
 * wants.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * NARROW IT TO ONE COUNTER WHEN THAT IS THE QUESTION.
 *
 * --site takes a pharmacy code and looks up only that counter's deliveries
 * on the date. A disclosure should be the size of the question being
 * asked: settling one order's ZIP on 18 November sent 338 addresses to the
 * provider, and all but a handful were nobody's business that day.
 *
 * Omitted, it is the whole service date, which is what the clusterer and
 * the mileage path want and what every caller before today got.
 *
 * NO ADDRESS IS PRINTED. The endpoint answers in order ids and reasons for
 * exactly this reason, and nothing here adds to that.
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
const date = value('date').trim();
const siteCode = value('site').trim().toLowerCase();
const apply = has('apply');

const say = (s = '') => console.log(s);
const line = (label, v) => say(`    ${String(label).padEnd(16)}${v ?? ''}`);
const finish = (code) => { process.exitCode = code; };

if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    say('');
    say('  Name the service date, as YYYY-MM-DD:');
    say('    node server/scripts/locate-deliveries.mjs --date 2026-11-18');
    say('');
    finish(1);
} else if (apply && !isLocal && !has('i-mean-production')) {
    say(`  Refusing to disclose addresses from ${base} without --i-mean-production.`);
    finish(1);
} else if (!isLocal && !/^https:/i.test(base)) {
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
    say('  LOOK UP A DAY\'S DELIVERY ADDRESSES');
    say('  ----------------------------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  DATE     ${date}`);
    say(`  COUNTER  ${siteCode === '' ? 'every pharmacy on this date' : siteCode}`);
    say(`  MODE     ${apply ? '** SENDING ADDRESSES TO THE PROVIDER **' : 'read only -- nothing is sent'}`);
    say('');

    const pass = await adminPassword({ user, base, isLocal, label: 'locate-deliveries.mjs', askLocally: true });
    if (!pass) { say('  No password given. Nothing was done.'); return finish(1); }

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

    const state = await call(`${api}/geocode`);
    if (state.status !== 200 || !state.body) {
        say(`  Could not read the geocoding state (HTTP ${state.status}).`);
        return finish(1);
    }
    const { provider, usage, patientAddresses } = state.body;

    say('  THE PROVIDER');
    line('Name', `${provider.name}${provider.available ? '' : '  ** unavailable **'}`);
    if (!provider.available) line('Why', provider.reason);
    line('Used today', `${usage?.lookups ?? '?'} of ${usage?.ceiling ?? '?'}`);
    say('');

    say('  DELIVERY ADDRESSES');
    if (!patientAddresses?.lookedUp) {
        say('    NOT PERMITTED on this deployment.');
        for (const w of String(patientAddresses?.why ?? '').match(/.{1,66}(\s|$)/g) ?? []) say(`    ${w.trim()}`);
        return finish(1);
    }
    line('Permitted', 'yes, under the business associate agreement');
    line('Located so far', patientAddresses.located);
    say('');

    /* The code is resolved here rather than passed through, so a typo is a
       sentence naming the nine counters and not a lookup that quietly
       covered a different one -- or, worse, none, which would report "0
       pending" and read as "this day is already done". */
    let siteId = null;
    if (siteCode !== '') {
        const sites = await call(`${api}/sites`);
        const list = Array.isArray(sites.body) ? sites.body : [];
        const found = list.find((s) => String(s.code).toLowerCase() === siteCode);
        if (!found) {
            say(`  No pharmacy with code "${siteCode}" on project ${project}.`);
            say(`  Codes: ${list.map((s) => s.code).join(', ')}`);
            return finish(1);
        }
        siteId = Number(found.id);
        say('  NARROWED');
        line('Counter', `${found.name} (${found.code})`);
        say('    Only this counter\'s deliveries on this date are looked up. Addresses');
        say('    dispatched from the other pharmacies that day are not sent anywhere.');
        say('');
    }

    const query = `serviceDate=${date}${siteId === null ? '' : `&siteId=${siteId}`}`;

    if (!apply) {
        say('  WHAT --apply WOULD DO');
        say(`    Send every ${siteCode === '' ? '' : `${siteCode} `}delivery address on ${date} that has NO coordinates`);
        say(`    yet to ${provider.name}. An address already located is not sent again,`);
        say('    and a repeat of one already looked up is answered from this database.');
        say('');
        say('    How many that is, is known only to the endpoint that does it. This');
        say('    script will not run a second query to guess at the number.');
        say('');
        say('    Nothing was sent. Run again with --apply.');
        return;
    }

    const res = await call(`${api}/geocode/orders?${query}`, 'POST');
    if (res.status !== 201) {
        say(`  Refused (HTTP ${res.status}). ${res.body?.error ?? ''}`);
        return finish(1);
    }

    const located = res.body.located ?? [];
    const failed = res.body.failed ?? [];
    /* `cached` means the answer came out of this database and no third
       party was asked. That is the distinction an auditor is actually
       after, so it is the one printed rather than a single total. */
    const disclosed = located.filter((l) => !l.cached).length;

    say('  RESULT');
    line('Pending', res.body.pending);
    line('Located', located.length);
    line('Disclosed', `${disclosed}  (the rest were answered from the cache)`);
    line('Failed', failed.length);
    if (res.body.stopped) line('Stopped', res.body.stopped);
    line('Used today', `${res.body.usage?.lookups ?? '?'} of ${res.body.usage?.ceiling ?? '?'}`);
    say('');

    /* Ids and reasons. The endpoint sends no addresses and this prints
       none; a failure is found again by its order id. */
    if (failed.length > 0) {
        say('  COULD NOT BE LOCATED');
        for (const f of failed.slice(0, 25)) say(`    order ${String(f.orderId).padEnd(8)}${f.reason ?? ''}`);
        if (failed.length > 25) say(`    ... and ${failed.length - 25} more`);
        say('');
    }

    const grades = new Map();
    for (const l of located) grades.set(l.quality, (grades.get(l.quality) ?? 0) + 1);
    if (grades.size > 0) {
        /* A grade is not decoration. An `approximate` point is the centre of
           something -- a county, a postal area -- and billing a distance to
           it is billing a journey nobody made (see mileage.ts). */
        say('  HOW WELL THEY RESOLVED');
        for (const [q, n] of [...grades].sort()) say(`    ${String(q).padEnd(16)}${n}`);
        say('');
    }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
