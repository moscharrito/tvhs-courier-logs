/* Mailing a backlog of proofs of delivery to University Health.
 *
 *   npm run pod:backlog -- --from 2026-11-01 --to 2026-11-30 --dry-run
 *   npm run pod:backlog -- --from 2026-11-01 --to 2026-11-30 --i-mean-production
 *
 * Options
 *   --from, --to          service dates, inclusive, YYYY-MM-DD
 *   --dry-run             print what would go; send nothing, write nothing
 *   --sites 1,3,4         only these site ids (default: every site with work)
 *   --include-weekends    Saturdays and Sundays too (default: skipped)
 *   --project uh          project code
 *   --i-mean-production   required before a live run against Turso
 *
 * IT CALLS THE SERVICE, NOT THE HTTP ROUTE. A backlog is dozens of sends of
 * tens of megabytes each; putting them through Express would mean a request
 * open for minutes per pharmacy and a timeout somewhere in the middle of a
 * month with no way to tell which half went. The log table is written
 * either way, so a run from here is as auditable as a button press.
 *
 * FIVE SECONDS BETWEEN PHARMACIES. Gmail rate-limits a delegated sender and
 * a backlog is the one thing that will find that limit; this is slower than
 * necessary on a good day and is the difference between a month going out
 * and a month going out half-refused.
 */

import dotenv from 'dotenv';
import { loadConfig } from '../src/config';
import { checkTarget } from './lib/target.mjs';
import { createDatabase } from '../src/db/client';
import { runMigrations } from '../src/db/migrate';
import { createFileStorage } from '../src/core/files/storage';
import { createPodEmailDeps } from '../src/core/podEmail/deps';
import { createGmailSender, gmailSenderFromEnv } from '../src/core/podEmail/gmailSender';
import { buildPodBooks } from '../src/core/podEmail/bookBuilder';
import { sendPodEmail, PodEmailError } from '../src/core/podEmail/service';

dotenv.config();

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(`--${f}`);
const arg = (name: string, fallback = '') => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? fallback : (argv[i + 1] ?? fallback);
};

const projectCode = arg('project', 'uh');
const from = arg('from');
const to = arg('to');
const dryRun = has('dry-run');
const includeWeekends = has('include-weekends');
const onlySites = arg('sites') === '' ? null : arg('sites').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);

const say = (s = '') => console.log(s);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

if (!DATE.test(from) || !DATE.test(to)) {
    console.error('Both --from and --to are required, as YYYY-MM-DD.');
    process.exit(1);
}
if (from > to) {
    console.error('--from is after --to.');
    process.exit(1);
}

/* ── WRAPPED IN A FUNCTION, because this file is .ts and server/ is a
 * CommonJS package: esbuild refuses top-level await under "cjs", which is
 * why every other script in this directory is .mjs. The name was specified
 * as .ts, so the body is a main() instead of the file being renamed. */
async function main() {
    const config = loadConfig();
    /* Same guard as every other script here: see scripts/lib/target.mjs.
       The flag is an assertion about WHICH database, not about whether
       anything is sent -- passing it against a laptop is refused just as
       loudly as omitting it against Turso, because both mean the operator
       is looking at data they did not mean to look at. A dry run reads
       production too, and reading the wrong month is the whole failure
       this guard exists to stop. */
    const target = checkTarget({ databaseUrl: config.db.url, wantsProduction: has('i-mean-production') });
    if (!target.ok) { console.error(target.message); process.exit(1); }

    const gmail = gmailSenderFromEnv();
    if (!dryRun && !gmail) {
        console.error('Gmail is not configured. Set GMAIL_SA_CLIENT_EMAIL, GMAIL_SA_PRIVATE_KEY and GMAIL_SENDER.');
        process.exit(1);
    }

    const database = createDatabase(config);
    await runMigrations(database);
    const client = database.client;
    const storage = createFileStorage(config);

    const rows = async (sql: string, args: unknown[] = []) => (await client.execute({ sql, args: args as never[] })).rows;

    const project = (await rows('SELECT id FROM projects WHERE code = ?', [projectCode]))[0];
    if (!project) { console.error(`No project with code ${projectCode}.`); process.exit(1); }
    const projectId = Number(project['id']);

    const deps = createPodEmailDeps({
        client,
        storage,
        sendMail: gmail ? createGmailSender(gmail) : async () => { throw new Error('Gmail is not configured'); },
        /* A backlog prints its own progress; the per-file warnings would bury
           it. The ones that matter -- a missing object, an order too large --
           come back in the result and are printed in the table. */
        log: { info: () => {}, warn: () => {} },
    });

    say('');
    say('  PROOFS OF DELIVERY TO UNIVERSITY HEALTH, FOR A RANGE OF DAYS');
    say('  ------------------------------------------------------------');
    say(`  Database      ${target.live ? '** PRODUCTION **' : 'this laptop'}`);
    say(`  Service dates ${from} to ${to}${includeWeekends ? '' : ', weekdays only'}`);
    say(`  Pharmacies    ${onlySites ? onlySites.join(', ') : 'every one with work'}`);
    say(`  Mode          ${dryRun ? 'dry run -- nothing is sent and nothing is written' : 'LIVE -- email will be sent to the client'}`);
    say(`  Storage       ${storage.available ? 'configured' : `UNAVAILABLE: ${storage.reason ?? 'unknown'}`}`);
    say('');

    /* ── SAID ONCE, HERE. Without a bucket every order throws the same
       FilesUnavailableError out of the first presign, and a month of
       identical stack traces is a worse way to learn the one fact than a
       line saying it before anything starts. The error itself is not
       softened: core/files still refuses rather than pretending. */
    if (!storage.available) {
        console.error(`  Nothing can be fetched: ${storage.reason ?? 'file storage is not configured'}`);
        console.error('  Set FILES_ENABLED and the S3 values, then run this again.');
        console.error('');
        process.exit(1);
    }

    interface Line {
        serviceDate: string; siteId: number; pharmacy: string;
        orders: number; files: number; bytes: number; parts: number;
        missingPod: number; oversize: number; note: string;
    }
    const lines: Line[] = [];

    /** Every service date in the range that has work, in order. The dates come
     *  from the orders rather than from counting days, so a closed Monday is
     *  simply absent instead of printing an empty row. */
    const dates = (await rows(
        `SELECT DISTINCT service_date FROM orders
          WHERE project_id = ? AND service_date >= ? AND service_date <= ? AND status IN ('delivered','failed')
          ORDER BY service_date`,
        [projectId, from, to],
    )).map((r) => String(r['service_date']));

    const isWeekend = (d: string) => {
        /* Noon UTC so a timezone cannot move the date across a boundary. */
        const day = new Date(`${d}T12:00:00Z`).getUTCDay();
        return day === 0 || day === 6;
    };

    for (const serviceDate of dates) {
        if (!includeWeekends && isWeekend(serviceDate)) {
            say(`  ${serviceDate}  skipped (weekend)`);
            continue;
        }

        let siteIds = (await rows(
            `SELECT DISTINCT site_id FROM orders
              WHERE project_id = ? AND service_date = ? AND status IN ('delivered','failed')
              ORDER BY site_id`,
            [projectId, serviceDate],
        )).map((r) => Number(r['site_id']));
        if (onlySites) siteIds = siteIds.filter((id) => onlySites.includes(id));
        if (siteIds.length === 0) continue;

        say(`  ${serviceDate}`);
        for (const siteId of siteIds) {
            const pharmacy = await deps.siteName(projectId, siteId);
            if (dryRun) {
                /* The same code path the live run uses to decide how many
                   attachments there are, so the estimate is the real answer and
                   not a second implementation that drifts. It does fetch every
                   sheet and render every page, which is why a dry run over a
                   month is not quick. */
                const orders = await deps.loadPodOrders(projectId, siteId, serviceDate);
                const { parts, missingSheet, oversizeOrders } = await buildPodBooks(
                    deps, orders, { pharmacy, serviceDate },
                );
                lines.push({
                    serviceDate, siteId, pharmacy,
                    orders: orders.length,
                    files: parts.reduce((n, p) => n + p.sheetCount, 0),
                    bytes: parts.reduce((n, p) => n + p.buffer.length, 0),
                    parts: parts.length,
                    missingPod: missingSheet.length,
                    oversize: oversizeOrders.length,
                    note: '',
                });
                say(`    ${pharmacy.padEnd(22)} ${String(orders.length).padStart(4)} orders  ${String(parts.length).padStart(2)} part(s)`);
                continue;
            }

            try {
                const out = await sendPodEmail(deps, {
                    projectId, siteId, serviceDate,
                    sentBy: `pod:backlog`,
                    sender: gmail!.sender,
                    /* A backlog is a deliberate catch-up: the ten-minute window
                       and the missing-proof check are both about somebody at a
                       screen, and neither can be answered by a script at three
                       in the morning. The operator asked for this range. */
                    force: true,
                });
                const failedPart = out.results.find((r) => r.error !== null);
                lines.push({
                    serviceDate, siteId, pharmacy,
                    orders: out.orders,
                    files: out.results.reduce((n, r) => n + r.files, 0),
                    bytes: out.results.reduce((n, r) => n + r.bytes, 0),
                    parts: out.results.length,
                    missingPod: out.missingPod.length,
                    oversize: out.oversizeOrders.length,
                    note: failedPart ? `FAILED: ${failedPart.error}` : '',
                });
                say(`    ${pharmacy.padEnd(22)} ${String(out.orders).padStart(4)} orders  ${out.results.length} sent${failedPart ? '  FAILED' : ''}`);
            } catch (e) {
                const msg = e instanceof PodEmailError ? e.message : String(e);
                lines.push({
                    serviceDate, siteId, pharmacy, orders: 0, files: 0, bytes: 0,
                    parts: 0, missingPod: 0, oversize: 0, note: `REFUSED: ${msg}`,
                });
                say(`    ${pharmacy.padEnd(22)} refused: ${msg}`);
            }

            /* Between pharmacies, not after the last one. */
            if (siteId !== siteIds.at(-1)) await new Promise((r) => setTimeout(r, 5000));
        }
    }

    const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
    say('');
    say('  SUMMARY');
    say('  -------');
    say(`  ${'Date'.padEnd(12)}${'Pharmacy'.padEnd(24)}${'Orders'.padStart(7)}${'Sheets'.padStart(7)}${'MB'.padStart(8)}${'Parts'.padStart(7)}${'NoSheet'.padStart(8)}  Note`);
    for (const l of lines) {
        say(`  ${l.serviceDate.padEnd(12)}${l.pharmacy.slice(0, 23).padEnd(24)}${String(l.orders).padStart(7)}${String(l.files).padStart(7)}${mb(l.bytes).padStart(8)}${String(l.parts).padStart(7)}${String(l.missingPod).padStart(8)}  ${l.note}`);
    }
    say('');
    say(`  ${lines.length} pharmacy-days, ${lines.reduce((n, l) => n + l.orders, 0)} orders, `
        + `${lines.reduce((n, l) => n + l.parts, 0)} attachments, ${mb(lines.reduce((n, l) => n + l.bytes, 0))} MB`);
    const refused = lines.filter((l) => l.note !== '');
    if (refused.length > 0) {
        say('');
        say(`  ${refused.length} did not go:`);
        for (const l of refused) say(`    ${l.serviceDate}  ${l.pharmacy}  ${l.note}`);
    }
    if (lines.some((l) => l.oversize > 0)) {
        say('');
        say('  Some orders have more photographs than fit in one email. They were');
        say('  sent on their own and Gmail may have refused them; the rows above');
        say('  and pod_email_log say which.');
    }
    say('');
    process.exit(refused.length > 0 ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
