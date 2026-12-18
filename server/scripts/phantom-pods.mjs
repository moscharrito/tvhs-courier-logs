#!/usr/bin/env node
/* Deliveries that were marked delivered without being driven.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY "NO REFERENCE" IS NOT THE QUESTION.
 *
 * Order 18179 was deleted on 10 December 2026: a pharmacy had put it on
 * their list in error, a driver photographed something against it and
 * marked it delivered, and no such delivery ever existed. It carried no
 * external reference, which looked like the signal.
 *
 * It is not. Thousands of orders here have no reference for ordinary
 * reasons, and a count of them says nothing. Treating "no reference" as
 * proof of a phantom would condemn a large, legitimate population, and the
 * first person to check one by hand would stop believing the report.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IS ACTUALLY ODD IS THE CLOCK.
 *
 * A real delivery has a drive in the middle of it. The custody chain
 * records when the parcel was picked up and when it was handed over, and
 * between those two events a van moved. A delivery marked complete seconds
 * after it was marked collected did not happen -- whatever the photograph
 * shows.
 *
 * So this measures the gap, and reports the short ones. It does NOT decide
 * that a short gap is fraud: a driver clearing a backlog of taps at the end
 * of a run produces the same shape, and so does one collecting and handing
 * over at the same counter. It gives the number, who, and where, and a
 * person reads it.
 *
 * READ-ONLY. It writes nothing and deletes nothing.
 *
 *   $env:TURSO_DATABASE_URL / $env:TURSO_AUTH_TOKEN set, then
 *   node server/scripts/phantom-pods.mjs --from 2026-12-01 --to 2026-12-10
 */

import { createClient } from '@libsql/client';

const args = process.argv.slice(2);
const value = (name, fallback) => {
    const joined = args.find((a) => a.startsWith(`--${name}=`));
    if (joined) return joined.slice(name.length + 3);
    const at = args.indexOf(`--${name}`);
    if (at === -1) return fallback;
    const next = args[at + 1];
    return next === undefined || next.startsWith('--') ? fallback : next;
};

const url = process.env['TURSO_DATABASE_URL'] ?? '';
const authToken = process.env['TURSO_AUTH_TOKEN'] ?? '';
if (!url || !authToken) {
    console.error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN first.');
    process.exit(1);
}

const from = value('from', '2026-12-01');
const to = value('to', '2026-12-31');
/** Under this many seconds between collected and handed over is "instant". */
const QUICK = Number(value('seconds', '90'));

const client = createClient({ url, authToken });
const rows = async (sql, a = []) => (await client.execute({ sql, args: a })).rows;
const n = (v) => Number(v ?? 0);
const pad = (s, w) => String(s ?? '').padEnd(w).slice(0, w);

const project = (await rows(`SELECT id FROM projects WHERE code = 'uh'`))[0];
if (!project) { console.error('No uh project.'); process.exit(1); }
const pid = n(project['id']);

console.log(`\n  UH deliveries, ${from} to ${to}\n`);

/* ── 1. The baseline, so the numbers below have a denominator. ────────── */
const base = (await rows(
    `SELECT COUNT(*) AS delivered,
            SUM(CASE WHEN COALESCE(external_ref,'') = '' THEN 1 ELSE 0 END) AS noref
       FROM orders
      WHERE project_id = ? AND status = 'delivered'
        AND service_date BETWEEN ? AND ?`, [pid, from, to]))[0];
const delivered = n(base['delivered']);
const noref = n(base['noref']);
console.log(`  Delivered in the window        ${delivered}`);
console.log(`  ...of those, with no reference ${noref}` +
    (delivered ? `  (${Math.round((noref / delivered) * 100)}%)` : ''));
console.log('  A missing reference is ordinary here. It is not the signal.\n');

/* ── 2. The clock. Collected and handed over, per order. ──────────────── */
const quick = await rows(
    `WITH ev AS (
         SELECT c.order_id,
                MIN(CASE WHEN c.to_status = 'picked_up' THEN c.at END) AS got,
                MAX(CASE WHEN c.to_status = 'delivered' THEN c.at END) AS gave
           FROM custody_events c
           JOIN orders o ON o.id = c.order_id
          WHERE c.project_id = ? AND o.status = 'delivered'
            AND o.service_date BETWEEN ? AND ?
          GROUP BY c.order_id
     )
     SELECT o.id, o.service_date, o.assigned_to_username AS driver,
            COALESCE(s.name, '(none)') AS pharmacy,
            COALESCE(o.external_ref, '') AS ref,
            CAST((julianday(ev.gave) - julianday(ev.got)) * 86400 AS INTEGER) AS secs,
            (SELECT COUNT(*) FROM files f
              WHERE f.order_id = o.id AND f.status = 'stored') AS pods
       FROM ev
       JOIN orders o ON o.id = ev.order_id
       LEFT JOIN sites s ON s.id = o.site_id
      WHERE ev.got IS NOT NULL AND ev.gave IS NOT NULL
        AND (julianday(ev.gave) - julianday(ev.got)) * 86400 < ?
      ORDER BY secs ASC, o.id ASC`, [pid, from, to, QUICK]);

console.log(`  Marked delivered under ${QUICK}s after being collected: ${quick.length}\n`);

if (quick.length) {
    console.log(`  ${pad('ORDER', 8)}${pad('DATE', 12)}${pad('SECS', 6)}${pad('POD', 5)}${pad('DRIVER', 22)}PHARMACY`);
    for (const r of quick.slice(0, 40)) {
        console.log(`  ${pad(r['id'], 8)}${pad(r['service_date'], 12)}${pad(r['secs'], 6)}` +
            `${pad(n(r['pods']) ? 'yes' : '-', 5)}${pad(r['driver'], 22)}${r['pharmacy']}`);
    }
    if (quick.length > 40) console.log(`  ...and ${quick.length - 40} more.`);

    /* ── 3. Whether it clusters on one person or one counter. ─────────── */
    const tally = (key) => {
        const m = new Map();
        for (const r of quick) m.set(String(r[key] ?? ''), (m.get(String(r[key] ?? '')) ?? 0) + 1);
        return [...m.entries()].sort((a, b) => b[1] - a[1]);
    };
    for (const [label, key] of [['By driver', 'driver'], ['By pharmacy', 'pharmacy']]) {
        console.log(`\n  ${label}:`);
        for (const [who, count] of tally(key).slice(0, 8)) {
            console.log(`    ${pad(count, 6)}${who || '(unassigned)'}`);
        }
    }
}

/* ── 4. Delivered with a photograph but no custody chain at all. ──────── */
const noChain = await rows(
    `SELECT COUNT(*) AS c FROM orders o
      WHERE o.project_id = ? AND o.status = 'delivered'
        AND o.service_date BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM custody_events c
                         WHERE c.order_id = o.id AND c.to_status = 'picked_up')`,
    [pid, from, to]);
console.log(`\n  Delivered with no 'collected' event at all: ${n(noChain[0]['c'])}`);
console.log('  (These have no drive to measure. Worth a look separately.)\n');
