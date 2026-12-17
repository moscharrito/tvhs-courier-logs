/* What a real day's photographs actually weigh, before and after.
 *
 *   S3_BUCKET=... S3_REGION=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... \
 *     npx tsx server/scripts/shrink-bench.mjs --date 2026-12-16
 *
 *   tsx, not node. These scripts import the server's own .ts modules, and
 *   the server is CommonJS: bare node strips the types but then loads
 *   `export const` as CommonJS and throws. Several script headers in here
 *   say `node` and are wrong about it.
 *
 *   ... --site "South East"     one counter instead of the whole day
 *   ... --limit 40              stop after that many photographs
 *   ... --kinds all             identification and doorstep too, for comparison
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS.
 *
 * core/images/shrink.ts was built and measured against a SYNTHETIC sheet --
 * a generated 2,048 x 1,536 image of fake text rows. It reported 82 ms and
 * 53% of the original, and both of those are properties of the fixture as
 * much as of the code. A photograph of a real form, taken on a real phone
 * in a real pharmacy, has grain, shadow, skew, JPEG artefacts from the
 * browser's own first encode, and a size distribution nothing synthetic
 * reproduces.
 *
 * Two numbers in the shipped code are guesses until this runs:
 *
 *   - EXPECTED_SHRINK = 0.6 in client-portal.ts and invoices.ts. It decides
 *     a REFUSAL and the number of parts an invoice is divided into. Too
 *     high and a bundle that would have fitted is refused; too low and
 *     somebody is sent a file larger than the limit they were promised.
 *
 *   - 82 ms, which is the whole argument for sharp over jpeg-js and for
 *     doing this inside an HTTP request at all.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT TOUCHES, AND WHAT IT PRINTS.
 *
 * READ ONLY, with no flag that changes that. SELECTs against the database
 * and signed GETs against the bucket; it never writes, never deletes, never
 * puts an object back, and the shrinking happens in memory and is thrown
 * away.
 *
 * AND IT PRINTS NO PATIENT DATA. Not a name, not an address, not a bucket
 * key -- a key names the delivery and the day. What comes out is a kind, a
 * byte count, a ratio and a duration, which is all the question needs. The
 * repository is public and output like this gets pasted into commits.
 */

import { createClient } from '@libsql/client';
import { signedHeaders, canonicalQuery, encodeKeyPath, bucketHost } from '../src/core/files/sigv4.ts';
import { shrinkSheet, shrinkStatus, LEAVE_ALONE_BYTES } from '../src/core/images/shrink.ts';

const argv = process.argv.slice(2);
const arg = (n, d = '') => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const date = arg('date');
const site = arg('site');
const limit = Number(arg('limit', '0')) || 0;
const allKinds = arg('kinds') === 'all';
const projectCode = arg('project', 'uh');

const bucket = process.env['S3_BUCKET'] ?? '';
const region = process.env['S3_REGION'] ?? '';
const accessKeyId = process.env['S3_ACCESS_KEY_ID'] ?? '';
const secretAccessKey = process.env['S3_SECRET_ACCESS_KEY'] ?? '';
const dbUrl = process.env['TURSO_DATABASE_URL'] ?? '';
const dbToken = process.env['TURSO_AUTH_TOKEN'] ?? '';

const say = (s) => process.stdout.write(`${s}\n`);
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
const mb = (n) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/* The four kinds the proof book carries. doorstep and patient_id are left
   out by default because the shipped code does not shrink the ID at all and
   the question is about the sheets -- `--kinds all` includes them so the
   difference can be seen rather than assumed. */
const SHEET_KINDS = ['courier_form', 'exception', 'return_form', 'stamped_receipt'];
const KINDS = allKinds ? [...SHEET_KINDS, 'doorstep', 'patient_id'] : SHEET_KINDS;

say('');
say('  A real day through core/images/shrink.ts');
say(`  BUCKET    ${bucket || '(not set)'}  ${region}`);
say(`  DATE      ${date || '(not set)'}${site ? `  site ${site}` : '  every counter'}`);
say(`  KINDS     ${KINDS.join(', ')}`);
say(`  SHRINKER  ${shrinkStatus().available ? 'sharp loaded' : shrinkStatus().reason}`);
say('  MODE      read only. Nothing is written, in the database or the bucket.');
say('');

if (!date) {
    say('  Need --date YYYY-MM-DD: the service date to measure.');
    process.exit(1);
}
if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    say('  Need S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.');
    process.exit(1);
}
if (!dbUrl || !dbToken) {
    say('  Need TURSO_DATABASE_URL and TURSO_AUTH_TOKEN: the photographs worth');
    say('  measuring come from the files table, not from the bucket.');
    process.exit(1);
}
if (!shrinkStatus().available) {
    say('  sharp did not load, so there is nothing to measure. Install it first.');
    process.exit(1);
}

const host = bucketHost(bucket, region);
const db = createClient({ url: dbUrl, authToken: dbToken });

/** One signed GET. The query is built once and used for both the signature
 *  and the URL -- see the note on canonicalQuery. */
async function getObject(key) {
    const at = new Date();
    const path = encodeKeyPath(key);
    const headers = signedHeaders({
        method: 'GET', host, path, region, service: 's3',
        accessKeyId, secretAccessKey, body: '', at, query: {},
    });
    const qs = canonicalQuery({});
    const res = await fetch(`https://${host}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', headers });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
}

const project = await db.execute({
    sql: 'SELECT id FROM projects WHERE code = ?',
    args: [projectCode],
});
const projectId = Number(project.rows[0]?.['id'] ?? 0);
if (!projectId) {
    say(`  No project with code "${projectCode}".`);
    process.exit(1);
}

/* The day's settled deliveries, by counter. site is matched by NAME because
   that is what somebody reading an invoice has in front of them. */
const orders = await db.execute({
    sql: `SELECT o.id AS id, s.name AS site
            FROM orders o
            LEFT JOIN sites s ON s.id = o.site_id
           WHERE o.project_id = ? AND o.service_date = ?
             AND o.status IN ('delivered', 'failed')
             ${site ? 'AND s.name = ?' : ''}`,
    args: site ? [projectId, date, site] : [projectId, date],
});
if (orders.rows.length === 0) {
    say(`  Nothing settled on ${date}${site ? ` at ${site}` : ''}.`);
    process.exit(0);
}
const siteOf = new Map(orders.rows.map((r) => [Number(r['id']), String(r['site'] ?? 'unknown')]));
const ids = [...siteOf.keys()];

/* The photographs on those deliveries, asked in batches because a parameter
   list has a ceiling. */
const files = [];
for (let i = 0; i < ids.length; i += 400) {
    const batch = ids.slice(i, i + 400);
    const rs = await db.execute({
        sql: `SELECT order_id, kind, s3_key, content_type, bytes FROM files
               WHERE project_id = ? AND status = 'stored'
                 AND order_id IN (${batch.map(() => '?').join(',')})
                 AND kind IN (${KINDS.map(() => '?').join(',')})
               ORDER BY order_id`,
        args: [projectId, ...batch, ...KINDS],
    });
    for (const r of rs.rows) files.push(r);
}

say(`  ${orders.rows.length} settled deliveries, ${files.length} photographs on them.`);
if (files.length === 0) process.exit(0);
const todo = limit > 0 ? files.slice(0, limit) : files;
if (todo.length < files.length) say(`  Measuring the first ${todo.length}.`);
say('');
say('  kind              stored     after    ratio      ms');
say('  ' + '-'.repeat(52));

const perKind = new Map();
let fetched = 0;
let missing = 0;
let unchanged = 0;
/* THE ORIGINAL DIMENSIONS, which answer a question the byte counts cannot.
   web/src/lib/downscale.ts is supposed to store a photograph at 2,048 px on
   its long edge. Production files average 2.5 MB, which is high for that
   size, and the two explanations are opposite: either real paper simply
   costs that many bytes at 2,048 px, or the browser downscale is not
   running and these are full-resolution phone photographs. In the second
   case the source-side fix shipped today does nothing in production and
   that is a bug, not a tuning question. The long edge says which. */
const edges = [];

for (const f of todo) {
    const key = String(f['s3_key']);
    const kind = String(f['kind']);
    const contentType = String(f['content_type'] ?? '');
    const bytes = await getObject(key);
    if (!bytes) { missing += 1; continue; }
    fetched += 1;

    try {
        const sharp = (await import('sharp')).default;
        const meta = await sharp(bytes).metadata();
        if (meta.width && meta.height) edges.push(Math.max(meta.width, meta.height));
    } catch { /* not readable; the shrinker reports that separately */ }

    const t0 = Date.now();
    const out = await shrinkSheet(bytes, contentType);
    const ms = Date.now() - t0;
    if (!out.changed) unchanged += 1;

    const acc = perKind.get(kind) ?? { n: 0, before: 0, after: 0, ms: 0, left: 0, small: 0 };
    acc.n += 1;
    acc.before += bytes.length;
    acc.after += out.bytes.length;
    acc.ms += ms;
    if (!out.changed) acc.left += 1;
    if (bytes.length <= LEAVE_ALONE_BYTES) acc.small += 1;
    perKind.set(kind, acc);
}

for (const [kind, a] of [...perKind.entries()].sort()) {
    say(`  ${kind.padEnd(16)}${kb(a.before / a.n).padStart(9)}`
        + `${kb(a.after / a.n).padStart(10)}`
        + `${`${(100 * a.after / a.before).toFixed(0)}%`.padStart(9)}`
        + `${Math.round(a.ms / a.n).toString().padStart(8)}`);
}

const before = [...perKind.values()].reduce((s, a) => s + a.before, 0);
const after = [...perKind.values()].reduce((s, a) => s + a.after, 0);
const totalMs = [...perKind.values()].reduce((s, a) => s + a.ms, 0);
const left = [...perKind.values()].reduce((s, a) => s + a.left, 0);
const small = [...perKind.values()].reduce((s, a) => s + a.small, 0);

say('  ' + '-'.repeat(52));
say(`  ${'all'.padEnd(16)}${kb(before / fetched).padStart(9)}${kb(after / fetched).padStart(10)}`
    + `${`${(100 * after / before).toFixed(0)}%`.padStart(9)}`
    + `${Math.round(totalMs / fetched).toString().padStart(8)}`);
say('');
if (edges.length > 0) {
    edges.sort((a, b) => a - b);
    const med = edges[Math.floor(edges.length / 2)];
    const over = edges.filter((e) => e > 2100).length;
    say(`  LONG EDGE          median ${med} px, `
        + `range ${edges[0]}-${edges[edges.length - 1]}`);
    if (over > edges.length / 2) {
        say(`    -> ${over} of ${edges.length} are OVER 2,048 px, so the browser downscale`);
        say('       is not running on these. That is a bug in the upload path, and it');
        say('       matters more than any setting in the shrinker: fix it and the');
        say('       photographs stop arriving this large in the first place.');
    } else {
        say(`    -> ${edges.length - over} of ${edges.length} are at or under 2,048 px, so the browser`);
        say('       downscale IS running and real paper simply costs this many bytes.');
    }
    say('');
}
say(`  ${fetched} measured, ${missing} could not be fetched.`);
say(`  ${small} were already under the ${kb(LEAVE_ALONE_BYTES)} floor and were not touched.`);
say(`  ${left} came back unchanged in all (floor, format, or a tie going to the original).`);
say('');
say(`  THE DAY            ${mb(before)} stored  ->  ${mb(after)}`);
say(`  TIME               ${(totalMs / 1000).toFixed(1)}s for ${fetched}`
    + `, so about ${(totalMs / fetched / 1000 * 800).toFixed(0)}s for a month of 800`);
say('');
/* The number the shipped code guesses at, measured. It decides a refusal in
   client-portal.ts and the number of parts in invoices.ts. */
const actual = after / before;
say(`  EXPECTED_SHRINK    shipped 0.6, measured ${actual.toFixed(2)}`);
if (actual > 0.6) {
    say('    -> the shipped figure is OPTIMISTIC. A bundle it lets through can');
    say('       come out over 25 MB. Raise it to at least the measured value.');
} else {
    say('    -> the shipped figure is pessimistic, which is the safe direction:');
    say(`       it refuses some bundles that would have fitted. ${actual.toFixed(2)} would be truer.`);
}
say('');
