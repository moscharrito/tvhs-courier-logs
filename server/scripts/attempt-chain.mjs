#!/usr/bin/env node
/* Both halves of a delivery that took two trips.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE QUESTION THIS ANSWERS.
 *
 * "The driver went back and it was delivered, but the stop still says it
 * failed."
 *
 * Usually that is the system working. A reattempt is a NEW order, never a
 * reopened one (see modules/uh/reattempt.ts): the first attempt stays
 * failed forever because it did fail, and the delivery belongs to a second
 * order carrying reattempt_of_order_id back to it. Looking at the first one
 * and seeing "not delivered" is looking at the wrong half.
 *
 * It is NOT the system working when the second order was created and then
 * never completed -- the driver handed the medication over and recorded the
 * proof against the FIRST stop, where there is no handover to attach it to.
 * Then the delivery is real, the paperwork is real, and nothing in the
 * record says it happened.
 *
 * Those two look identical from the failed stop. This prints both halves,
 * with where every photograph actually landed, so they stop looking alike.
 *
 * READ-ONLY.
 *
 *   node server/scripts/attempt-chain.mjs --order 18340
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
const sweep = args.includes('--all');
const wanted = Number(value('order', ''));
if (!sweep && (!Number.isInteger(wanted) || wanted <= 0)) {
    console.error('Pass --order with the order id, or --all for the sweep.');
    process.exit(1);
}
const FROM = value('from', '2026-11-01');
const TO = value('to', '2026-12-31');

const client = createClient({ url, authToken });
const rows = async (sql, a = []) => (await client.execute({ sql, args: a })).rows;
const pad = (s, w) => String(s ?? '').padEnd(w).slice(0, w);

/* ─────────────────────────────────────────────────────────────────────────
   THE SWEEP. Three questions, each a different way the second trip is lost.

   A  A SIGNED HANDOVER FORM ON A STOP THAT RECORDS NO HANDOVER.
      `courier_form` and `signature` are the paperwork of a delivery. On a
      failed order they describe something the record says did not happen.
      Either the medication was handed over and the stop was never
      completed, or the picture is on the wrong order. Both are wrong and
      both are invisible from the board.

   B  A SECOND ATTEMPT THAT WAS CREATED AND NEVER FINISHED. reattempt made
      the new order, put it on the driver's run, and then nobody recorded
      the handover on it. The delivery may well have happened.

   C  EVIDENCE ADDED TO A FAILED STOP LONG AFTER IT FAILED. Legitimate for
      an exception sheet photographed late. Suspicious for anything else,
      and the gap is the thing worth reading.                             */
async function runSweep() {
    const proj = (await rows("SELECT id FROM projects WHERE code = 'uh'"))[0];
    const pid = Number(proj['id']);
    console.log(`\n  UH attempt-chain sweep, ${FROM} to ${TO}\n`);

    const totals = (await rows(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
                SUM(CASE WHEN reattempt_of_order_id IS NOT NULL THEN 1 ELSE 0 END) AS second
           FROM orders WHERE project_id = ? AND service_date BETWEEN ? AND ?`,
        [pid, FROM, TO]))[0];
    console.log(`  Orders ${Number(totals['n'])}   failed ${Number(totals['failed'])}   second attempts ${Number(totals['second'])}\n`);

    const a = await rows(
        `SELECT o.id, o.service_date, o.status, o.assigned_to_username AS driver,
                GROUP_CONCAT(DISTINCT f.kind) AS kinds
           FROM orders o JOIN files f ON f.order_id = o.id AND f.status = 'stored'
          WHERE o.project_id = ? AND o.service_date BETWEEN ? AND ?
            AND o.status = 'failed'
            AND f.kind IN ('courier_form','signature','pod')
          GROUP BY o.id ORDER BY o.service_date DESC, o.id DESC`,
        [pid, FROM, TO]);
    console.log(`  A. Failed stops carrying delivery paperwork: ${a.length}`);
    for (const r of a.slice(0, 25)) {
        console.log(`     ${pad(r['id'], 8)}${pad(r['service_date'], 12)}${pad(r['kinds'], 26)}${r['driver']}`);
    }
    if (a.length > 25) console.log(`     ...and ${a.length - 25} more.`);

    const b = await rows(
        `SELECT o.id, o.service_date, o.status, o.assigned_to_username AS driver,
                o.reattempt_of_order_id AS first_try
           FROM orders o
          WHERE o.project_id = ? AND o.service_date BETWEEN ? AND ?
            AND o.reattempt_of_order_id IS NOT NULL
            AND o.status NOT IN ('delivered','cancelled','returned')
          ORDER BY o.service_date DESC, o.id DESC`,
        [pid, FROM, TO]);
    console.log(`\n  B. Second attempts never completed: ${b.length}`);
    for (const r of b.slice(0, 25)) {
        console.log(`     ${pad(r['id'], 8)}${pad(r['service_date'], 12)}${pad(r['status'], 12)}` +
            `retry of ${pad(r['first_try'], 9)}${r['driver']}`);
    }
    if (b.length > 25) console.log(`     ...and ${b.length - 25} more.`);

    const c = await rows(
        `SELECT o.id, o.service_date, f.kind,
                CAST((julianday(f.created_at) - julianday(c.at)) * 24 AS INTEGER) AS hours_after
           FROM orders o
           JOIN files f ON f.order_id = o.id AND f.status = 'stored'
           JOIN custody_events c ON c.order_id = o.id AND c.to_status = 'failed'
          WHERE o.project_id = ? AND o.service_date BETWEEN ? AND ?
            AND o.status = 'failed'
            AND julianday(f.created_at) > julianday(c.at) + (2.0 / 24.0)
          ORDER BY hours_after DESC`,
        [pid, FROM, TO]);
    console.log(`\n  C. Evidence added to a failed stop over 2h later: ${c.length}`);
    for (const r of c.slice(0, 15)) {
        console.log(`     ${pad(r['id'], 8)}${pad(r['service_date'], 12)}${pad(r['kind'], 16)}+${r['hours_after']}h`);
    }
    if (c.length > 15) console.log(`     ...and ${c.length - 15} more.`);

    console.log('\n  ─────────────────────────────────────────────────────────────');
    console.log('  A is the one that matters: a signed handover on a stop that says');
    console.log('  nothing was handed over. Each is either an unrecorded delivery or');
    console.log('  a photograph on the wrong order.\n');
}

if (sweep) { await runSweep(); process.exit(0); }

const seed = (await rows(
    `SELECT id, status, service_date, service_type, assigned_to_username,
            reattempt_of_order_id, failure_reason
       FROM orders WHERE id = ?`, [wanted]))[0];
if (!seed) { console.error(`No order ${wanted}.`); process.exit(1); }

/* Walk to the first attempt, then forward through every later one. */
let first = seed;
while (first['reattempt_of_order_id']) {
    const up = (await rows('SELECT * FROM orders WHERE id = ?', [Number(first['reattempt_of_order_id'])]))[0];
    if (!up) break;
    first = up;
}
const chain = [first];
for (;;) {
    const next = (await rows(
        'SELECT * FROM orders WHERE reattempt_of_order_id = ? ORDER BY id LIMIT 1',
        [Number(chain[chain.length - 1]['id'])]))[0];
    if (!next) break;
    chain.push(next);
}

console.log(`\n  ATTEMPT CHAIN for order ${wanted} -- ${chain.length} attempt(s)\n`);

for (const [i, o] of chain.entries()) {
    const id = Number(o['id']);
    const mark = id === wanted ? ' <-- the one you asked about' : '';
    console.log(`  ${i + 1}. ORDER ${id}  ${String(o['status']).toUpperCase()}${mark}`);
    console.log(`     ${o['service_type']} on ${o['service_date']}, courier ${o['assigned_to_username'] || '(none)'}`);
    if (o['failure_reason']) console.log(`     failed: ${o['failure_reason']}`);

    const files = await rows(
        `SELECT id, kind, status, created_at FROM files
          WHERE order_id = ? ORDER BY id`, [id]);
    if (files.length === 0) {
        console.log('     photographs: none');
    } else {
        for (const f of files) {
            console.log(`     photo  ${pad(f['kind'], 16)}${pad(f['status'], 9)}${f['created_at']}`);
        }
    }

    const handed = await rows(
        `SELECT at, actor FROM custody_events
          WHERE order_id = ? AND to_status = 'delivered' ORDER BY at LIMIT 1`, [id]);
    console.log(`     handover recorded: ${handed[0] ? `${handed[0]['at']} by ${handed[0]['actor']}` : 'NO'}`);
    console.log('');
}

/* ── The verdict, stated rather than left to be inferred. ─────────────── */
const anyDelivered = chain.some((o) => String(o['status']) === 'delivered');
const last = chain[chain.length - 1];
console.log('  ─────────────────────────────────────────────────────────────');
if (anyDelivered) {
    console.log('  A later attempt IS recorded as delivered. The failed one staying');
    console.log('  failed is correct: both attempts are true, and the delivery lives');
    console.log('  on its own order with its own proof.');
} else if (chain.length > 1) {
    console.log('  A second attempt EXISTS but NOBODY RECORDED THE HANDOVER on it.');
    console.log(`  Order ${Number(last['id'])} is ${String(last['status'])}. If the medication was handed`);
    console.log('  over, that is the stop it belongs to -- not the failed one.');
} else {
    console.log('  There is only ONE attempt and it did not succeed. No second order');
    console.log('  was ever created, so a photograph added later is sitting on a stop');
    console.log('  that records no handover to attach it to.');
}
console.log('');
