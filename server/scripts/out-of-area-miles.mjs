#!/usr/bin/env node
/* Why an out-of-area delivery is not on the invoice, and what clears it.
 *
 *   node server/scripts/out-of-area-miles.mjs --from 2026-11-23 --to 2026-11-28 \
 *       --base https://logs.izyglobalservices.com
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS FOR.
 *
 * A delivery outside every zone is billed per one-way mile, $1.95 in the
 * BAFO. A mile needs a distance, and a distance needs two points: the
 * dispatching pharmacy, and where the parcel went. The draft invoice now
 * works both of those out for itself. When it cannot, it says so on the
 * line and the delivery is left off the bill.
 *
 * On the November draft that was thirty deliveries, done and driven and
 * billed to nobody. This script says which of the two points is missing on
 * each one, and -- with --apply -- runs the thing that supplies it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * READ FIRST, WRITE ONLY WHEN ASKED.
 *
 *   (no flag)   Measures nothing permanently and discloses nothing. Sends
 *               the mileage dry run, which is a POST that writes no row,
 *               and reports what it found.
 *
 *   --apply     Runs the DELIVERY-ADDRESS lookup for the service dates that
 *               need it. That sends patient addresses to the configured
 *               provider, which is permitted only under the business
 *               associate agreement signed on 20 November and only where
 *               GEO_BAA_COVERS_PATIENT_ADDRESSES is set. It says how many
 *               addresses that is before doing it.
 *
 *   --record    Also writes the measured miles onto the orders. The invoice
 *               does not need this -- it measures as it prices -- so this
 *               is for pinning a figure down deliberately, before a
 *               conversation about a disputed line.
 *
 * It goes through the API rather than the database because the lookup needs
 * the server's provider credentials and its daily ceiling, neither of which
 * belongs in a script. That means the admin password, not Turso's.
 */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const value = (name, fallback = '') => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const base = (value('base', 'http://localhost:3000')).replace(/\/+$/, '');
const project = value('project', 'uh');
const from = value('from');
const to = value('to');
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base);
const apply = has('apply');
const record = has('record');

const say = (s = '') => console.log(s);
const pad = (s, n) => String(s).padEnd(n);

/* Exit code rather than process.exit(): see geocode-sites.mjs for why. A
   script whose job is to explain itself must not be killed mid-sentence. */
const finish = (code) => { process.exitCode = code; };

async function main() {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        say('');
        say('  Name the period, as YYYY-MM-DD:');
        say('    node server/scripts/out-of-area-miles.mjs --from 2026-11-23 --to 2026-11-28');
        say('');
        return finish(1);
    }

    say('');
    say('  OUT-OF-AREA MILES');
    say('  -----------------');
    say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  PERIOD   ${from} to ${to}`);
    say(`  MODE     ${apply ? 'APPLY -- delivery addresses will be looked up' : 'read only'}${record ? ' + RECORD' : ''}`);
    say('');

    const user = value('user', 'admin');
    const pass = await adminPassword({ user, base, isLocal, label: 'out-of-area-miles.mjs' });
    if (!pass) { say('  No password given. Nothing was read.'); return finish(1); }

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
        say(`  Could not sign in as ${user}: HTTP ${login.status}. Nothing was done.`);
        return finish(1);
    }
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

    const api = `/api/projects/${project}/uh`;

    /* ── the origin end, which is the same nine pharmacies for everything ── */

    const geo = await call(`${api}/geocode`);
    if (geo.status !== 200 || !geo.body) {
        say(`  Could not read the geocoding state (HTTP ${geo.status}). Nothing was done.`);
        return finish(1);
    }
    const sites = Array.isArray(geo.body.sites) ? geo.body.sites : [];
    const unlocated = sites.filter((s) => s.located !== true);
    say('  PHARMACIES');
    say(`    ${sites.length - unlocated.length} of ${sites.length} have coordinates.`);
    for (const s of unlocated) say(`      no coordinates: ${s.code} ${s.name}`);
    if (unlocated.length > 0) {
        say('      Nothing dispatched from these can be measured at all.');
        say('      Run:  node server/scripts/geocode-sites.mjs --apply');
    }
    say('');

    /* ── what the invoice would find, measured and thrown away ───────────── */

    async function dryRun() {
        const res = await call(`${api}/geocode/mileage?from=${from}&to=${to}&dryRun=true`, 'POST');
        if (res.status !== 200 || !res.body) {
            say(`  Could not measure (HTTP ${res.status}). ${res.body?.error ?? ''}`);
            return null;
        }
        return res.body;
    }

    const before = await dryRun();
    if (before === null) return finish(1);

    const report = (r, heading) => {
        say(`  ${heading}`);
        say(`    ${r.considered} out-of-area deliveries in this period carry no recorded mileage.`);
        const byBasis = new Map();
        for (const m of r.measured) byBasis.set(m.basis, (byBasis.get(m.basis) ?? 0) + 1);
        if (r.measured.length === 0) {
            say('    None of them can be measured.');
        } else {
            const miles = r.measured.reduce((n, m) => n + m.miles, 0);
            /* The money, because that is the question being asked. The rate
               is read from the server's own schedule rather than written
               here: a second copy of a contracted price is a second thing
               that can be wrong. */
            say(`    ${r.measured.length} can be measured now, ${miles.toFixed(1)} miles in total.`);
            for (const [b, n] of byBasis) say(`      ${pad(b, 24)} ${n}`);

            /* ── THE SPREAD, WHICH THE TOTAL HIDES.
             *
             * On 29 November the first real run of this printed "30 can be
             * measured now, 4336.9 miles in total" and nothing else. That
             * is 145 miles a delivery. Boerne, the usual out-of-area
             * destination, is twenty-six. A total is exactly the shape of
             * number that gets believed because it is too big to picture,
             * and this one was about to go on an invoice.
             *
             * So the distribution prints, and anything past a radius no
             * courier drives in a day is named individually. A geocoder
             * that resolves a thin address to the middle of the state
             * fails this way -- plausible-looking coordinates, absurd
             * distance -- and the straight-line argument that this can
             * only ever UNDER-bill does not survive it. */
            const sorted = [...r.measured].sort((a, b) => a.miles - b.miles);
            const at = (f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))].miles;
            say('');
            say(`    shortest ${at(0).toFixed(1)} mi    median ${at(0.5).toFixed(1)} mi    longest ${sorted[sorted.length - 1].miles.toFixed(1)} mi`);

            const SANE_RADIUS_MILES = 75;
            const far = sorted.filter((m) => m.miles > SANE_RADIUS_MILES).reverse();
            if (far.length > 0) {
                say('');
                say(`    ** ${far.length} ${far.length === 1 ? 'is' : 'are'} further than ${SANE_RADIUS_MILES} miles out. CHECK THESE BEFORE ISSUING. **`);
                say('       A straight line that long is another city. The usual cause is a');
                say('       delivery address the geocoder could not pin down, resolved to a');
                say('       county or state centroid, which looks like a coordinate and bills');
                say('       like a journey nobody made.');
                say('');
                for (const m of far.slice(0, 15)) {
                    say(`       ${pad(m.reference, 16)} ${pad(m.serviceDate, 12)} ${m.miles.toFixed(1).padStart(7)} mi   ${m.basis}`);
                }
                if (far.length > 15) say(`       ... and ${far.length - 15} more`);
                say('');
                say('       Where the address is wrong, fix the address and look that day up');
                say('       again. Where it is right, the mileage is right.');
            }
        }
        for (const u of r.unmeasured) {
            say('');
            say(`    ${u.orders} cannot:`);
            for (const part of String(u.reason).split('. ').filter(Boolean)) say(`      ${part.replace(/\.$/, '')}.`);
        }
        say('');
    };

    report(before, 'AS THINGS STAND');

    /* Which days would be cleared by looking the addresses up. */
    const needAddress = (before.blocked ?? []).filter((b) => /has not been located/i.test(b.reason));
    const days = [...new Set(needAddress.map((b) => b.serviceDate))].sort();

    if (days.length === 0) {
        say('  Nothing here is waiting on an address lookup.');
        say('');
    } else {
        say('  WAITING ON A DELIVERY-ADDRESS LOOKUP');
        say(`    ${needAddress.length} deliveries across ${days.length} service ${days.length === 1 ? 'date' : 'dates'}:`);
        for (const d of days) say(`      ${d}   ${needAddress.filter((b) => b.serviceDate === d).length}`);
        say('');
        say('    Looking an address up sends it to the configured provider. That is');
        say('    permitted under the business associate agreement and only where the');
        say('    deployment sets GEO_BAA_COVERS_PATIENT_ADDRESSES.');
        say('');
        if (!apply) {
            say('    Add --apply to run the lookup for those dates.');
            say('');
            return finish(0);
        }
    }

    if (apply && days.length > 0) {
        say('  LOOKING THEM UP');
        let disclosed = 0;
        for (const d of days) {
            const res = await call(`${api}/geocode/orders?serviceDate=${d}`, 'POST');
            if (res.status !== 201) {
                say(`    ${d}   refused (HTTP ${res.status}). ${res.body?.error ?? ''}`);
                /* A refusal on the first date is a refusal on all of them --
                   the permission is a deployment setting, not a per-day one
                   -- so stop rather than print it once per day. */
                if (res.body?.code === 'geocode.patientAddressesRefused') break;
                continue;
            }
            const located = (res.body.located ?? []).length;
            const fresh = (res.body.located ?? []).filter((l) => !l.cached).length;
            disclosed += fresh;
            say(`    ${d}   ${located} located, ${fresh} sent to the provider, ${(res.body.failed ?? []).length} failed`);
            if (res.body.stopped) { say(`    stopped: ${res.body.stopped}`); break; }
        }
        say(`    ${disclosed} addresses left this system.`);
        say('');

        const after = await dryRun();
        if (after !== null) report(after, 'AFTER THE LOOKUP');
    }

    if (record) {
        const res = await call(`${api}/geocode/mileage?from=${from}&to=${to}`, 'POST');
        say('  RECORDING');
        if (res.status !== 201) {
            say(`    Refused (HTTP ${res.status}). ${res.body?.error ?? ''}`);
        } else {
            say(`    ${(res.body.measured ?? []).length} mileages written onto the orders.`);
            say('    A figure already recorded is never overwritten.');
        }
        say('');
    }

    say('  The draft invoice measures these as it prices, so re-open it to see');
    say('  the result. Anything still listed above stays an exception until');
    say('  somebody adds the miles as an adjustment or decides not to bill it.');
    say('');
    return finish(0);
}

await main();
