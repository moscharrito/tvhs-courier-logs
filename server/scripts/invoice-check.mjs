/* Where did the deliveries on an invoice go?
 *
 * `node server/scripts/invoice-check.mjs --base https://... --invoice IZY-UH-0000-00-0000`
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS FOR. The service-level table on an invoice disagreed with
 * the delivery count the same document states elsewhere -- 4,044 against
 * 4,204, the whole difference in Scheduled. Every table on the PDF is built
 * from ONE array of lines, so two of them cannot disagree; whichever figure
 * is wrong, it is wrong before the renderer sees it.
 *
 * There are only four places the number can be lost, and this prints all
 * four side by side so the one that breaks ranks is visible rather than
 * argued about:
 *
 *   ORDERS IN THE PERIOD   what reached an outcome, from the orders table
 *   LINES AT ISSUE         invoices.line_count, written when it was issued
 *   LINES STORED NOW       rows actually in invoice_lines, read back
 *   THE TABLES             what the PDF's own breakdowns add up to
 *
 * If ORDERS is higher than LINES AT ISSUE, deliveries were left off at
 * issue -- look at EXCLUDED, which says how many could not be priced. If
 * LINES AT ISSUE is higher than LINES STORED NOW, rows went missing or the
 * read back is truncated. If the tables disagree with LINES STORED NOW, the
 * fault is in the aggregation.
 *
 * READ ONLY, AND STRUCTURALLY SO. There is no method here but GET, apart
 * from the login. It cannot issue, void, adjust or delete anything, so it
 * needs no --apply and no guard about which server it is pointed at: the
 * worst a wrong --base can do is answer about the wrong one, and it prints
 * which one it asked.
 * ───────────────────────────────────────────────────────────────────────── */

import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const base = (value('base', 'http://localhost:3000')).replace(/\/+$/, '');
const project = value('project', 'uh');
const wanted = value('invoice', '');
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base);

const say = (s = '') => console.log(s);
const n = (x) => Number(x ?? 0).toLocaleString('en-US');
const pad = (s, w) => String(s).padEnd(w);
const padL = (s, w) => String(s).padStart(w);

say('');
say(`  SERVER   ${base}${isLocal ? '   (this laptop)' : '   ** NOT this laptop **'}`);
say(`  PROJECT  ${project}`);
say('  MODE     read only. This script has no way to change anything.');
say('');

const user = value('user', 'admin');
const pass = await adminPassword({ user, base, isLocal, label: 'invoice-check.mjs' });
if (!pass) { say('  No password given. Nothing was read.'); process.exit(1); }

let cookie = '';
async function get(path) {
    const res = await fetch(`${base}${path}`, {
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
    process.exit(1);
}
cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];

const root = `/api/projects/${project}/uh`;

/* ------------------------------------------------------------- which one */

const list = await get(`${root}/invoices`);
if (list.status !== 200 || !list.body?.invoices) {
    say(`  Could not read the invoice list: HTTP ${list.status}.`);
    process.exit(1);
}
const invoices = list.body.invoices;
if (invoices.length === 0) { say('  There are no invoices on this project.'); process.exit(0); }

/* ALWAYS LISTED, even when one was asked for. The first run of this
   answered about the most recent invoice while the question was about a
   different one, and nothing on the page said which had been read. */
say('  EVERY INVOICE ON THIS PROJECT');
say('  ' + '-'.repeat(64));
for (const i of invoices.slice(0, 20)) {
    say(`  ${pad(i.number, 24)} ${i.periodFrom} to ${i.periodTo}  ${pad(i.status, 8)}`
        + `${padL(n(i.lineCount), 8)} deliveries`);
}
say('');

/* No --invoice means the most recent one, which is nearly always the one
   being argued about. Matched on the number or the id, either way round. */
const row = wanted === ''
    ? invoices[0]
    : invoices.find((i) => i.number === wanted || String(i.id) === wanted
        || i.number.endsWith(`-${wanted}`));
if (!row) {
    say(`  No invoice matching "${wanted}". Pick one of the numbers above.`);
    process.exit(1);
}

say(`  INVOICE  ${row.number}   ${row.periodFrom} to ${row.periodTo}   ${row.status}`);
say(`           ${row.pharmacy ?? 'all pharmacies'}   $${Number(row.total).toLocaleString('en-US', { minimumFractionDigits: 2 })}`);
say('');

/* ------------------------------------------------------- the four counts */

const detail = await get(`${root}/invoices/${row.id}`);
if (detail.status !== 200 || !detail.body) {
    say(`  Could not read invoice ${row.id}: HTTP ${detail.status}.`);
    process.exit(1);
}
const v = detail.body;

const report = await get(`${root}/client/reports?from=${row.periodFrom}&to=${row.periodTo}&groupBy=month`);
const rep = report.status === 200 ? report.body : null;

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
const serviceSum = sum(v.byServiceType ?? [], (t) => t.count);
const zoneSum = sum(v.byZone ?? [], (z) => z.count);
const outcomeSum = (v.byOutcome?.delivered?.count ?? 0) + (v.byOutcome?.undelivered?.count ?? 0);

say('  WHERE THE DELIVERIES ARE COUNTED');
say('  ' + '-'.repeat(64));
if (rep) {
    /* `orders` is every delivery with a service date in the range -- the
       work we were GIVEN, which is the completion rate's denominator. It is
       NOT the billable count, and labelling it as one on the first run of
       this sent an afternoon down the wrong hole. The billable count is
       `attempts`: delivered plus failed, which is exactly what buildDraft
       prices. The three lines beneath it are the whole of the difference. */
    const t = rep.totals ?? {};
    say(`  ${pad('Deliveries given to us in the period', 46)}${padL(n(t.orders), 9)}`);
    say(`  ${pad('  less cancelled (never billable)', 46)}${padL(n(t.cancelled), 9)}`);
    say(`  ${pad('  less still open (never finished, so never billed)', 46)}${padL(n(t.stillOpen), 9)}`);
    say(`  ${pad('= billable: delivered plus failed', 46)}${padL(n(t.attempts), 9)}`);
    say(`  ${pad('    of those, delivered', 46)}${padL(n(t.delivered), 9)}`);
    say(`  ${pad('    of those, failed (a dry run)', 46)}${padL(n(t.notDelivered), 9)}`);
    say('  ' + '-'.repeat(64));
}
say(`  ${pad('Lines at issue (invoices.line_count)', 46)}${padL(n(row.lineCount), 9)}`);
say(`  ${pad('Lines stored now (rows read back)', 46)}${padL(n(v.lineCount), 9)}`);
say(`  ${pad('Left off as unpriceable (excluded_count)', 46)}${padL(n(v.excludedCount), 9)}`);
say('  ' + '-'.repeat(64));
say(`  ${pad('By service level, added up', 46)}${padL(n(serviceSum), 9)}`);
say(`  ${pad('By zone, added up', 46)}${padL(n(zoneSum), 9)}`);
say(`  ${pad('By outcome, added up', 46)}${padL(n(outcomeSum), 9)}`);
say('');

if (v.excludedNote) { say(`  EXCLUDED NOTE  ${v.excludedNote}`); say(''); }

/* ------------------------------------------------- service level, two ways */

say('  BY SERVICE LEVEL');
say('  ' + '-'.repeat(64));
say(`  ${pad('', 20)}${padL('on the invoice', 16)}${padL('billable', 12)}${padL('given', 9)}`);
/* Billable, not given: `attempts`, the same definition buildDraft prices
   on. `given` is printed beside it so an unfinished stop shows up as the
   gap it is rather than as a missing line. */
const repByType = new Map((rep?.byServiceType ?? []).map((s) => [s.key, s.totals?.attempts ?? 0]));
const givenByType = new Map((rep?.byServiceType ?? []).map((s) => [s.key, s.totals?.orders ?? 0]));
const keys = new Set([...(v.byServiceType ?? []).map((t) => t.serviceType), ...repByType.keys()]);
for (const key of [...keys].sort()) {
    const onInvoice = (v.byServiceType ?? []).find((t) => t.serviceType === key)?.count ?? 0;
    const billable = repByType.get(key) ?? 0;
    const given = givenByType.get(key) ?? 0;
    const gap = billable - onInvoice;
    say(`  ${pad(key, 20)}${padL(n(onInvoice), 16)}${padL(n(billable), 12)}${padL(n(given), 9)}`
        + `${gap === 0 ? '' : `   ${gap > 0 ? '+' : ''}${n(gap)} billable but not billed`}`);
}
say('');

/* ------------------------------------------------------------- the zones */

say('  BY ZONE, ON THE INVOICE');
say('  ' + '-'.repeat(64));
for (const z of v.byZone ?? []) {
    say(`  ${pad(z.zone, 20)}${padL(n(z.count), 10)}  (${n(z.delivered?.count)} delivered, ${n(z.undelivered?.count)} not)`);
}
say('');
say('  Done. Nothing was written.');
say('');
