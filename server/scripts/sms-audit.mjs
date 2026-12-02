/* Who has actually been texted, and when -- without naming any of them.
 *
 *   $env:TURSO_DATABASE_URL / $env:TURSO_AUTH_TOKEN set, then
 *   node server/scripts/sms-audit.mjs
 *
 * Or use the wrapper, which prompts for the token rather than leaving it in
 * a shell's history:  .\sms-audit.ps1
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE QUESTION THIS EXISTS FOR.
 *
 * On 23 November 2026 /health learned to report the patient-text queue, and
 * the first thing it said was:
 *
 *   PAUSED for every project -- nothing is queued and nothing will send:
 *   112 sent, 0 waiting
 *
 * Both halves of that are surprising together. `paused` defaults to true,
 * lives in the database, is moved by no deploy, and set-patient-sms.mjs
 * states in its own header that this flag "is the only thing that has kept
 * it from running" since September. If that is true there should be no sent
 * rows at all. There are a hundred and twelve.
 *
 * So either the project was unpaused at some point and real patients were
 * texted, or those rows predate the pause check covering that path. Those
 * are very different facts and the difference is a hundred and twelve
 * people. /health cannot answer it: it counts rows deliberately, because it
 * is unauthenticated.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IT WILL NOT PRINT, AND WHY THAT IS THE DESIGN RATHER THAN A SETTING.
 *
 * No phone number, no message body, no patient name, no address, and no
 * order reference. A phone number beside the words "delivery" and "patient"
 * identifies somebody as receiving medication, which is the whole reason
 * the text itself names no pharmacy and no drug.
 *
 * External references are grouped BY PREFIX and never printed whole: on
 * this contract a reference is an RX number, and an RX number is not a
 * thing to put in a report that gets pasted into a chat window. The prefix
 * is enough to answer the question that matters -- whether these rows sit
 * behind real imported deliveries or behind test data.
 *
 * Distinct recipients are COUNTED, not listed, for the same reason.
 *
 * READ-ONLY. There is no UPDATE, INSERT or DELETE anywhere in this file, so
 * it is safe against production while deciding what to do.
 */

import { createClient } from '@libsql/client';

const url = process.env['TURSO_DATABASE_URL'] ?? '';
const authToken = process.env['TURSO_AUTH_TOKEN'] ?? '';
if (url === '' || /[<>]/.test(url)) {
    console.error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN first, or use .\\sms-audit.ps1');
    process.exit(1);
}

const client = createClient({ url, authToken });
const rows = async (sql, args = []) => (await client.execute({ sql, args })).rows;

const head = (text) => console.log(`\n── ${text}`);
const line = (label, value) => console.log(`   ${String(label).padEnd(30)} ${value}`);
const none = () => console.log('   (none)');

console.log('\n  PATIENT TEXTS: what has been sent, when, and what came back.');
console.log('  Read-only. No number, body, name or reference is printed.');

/* ─────────────────────────────── the switch, so the report stands alone */
head('The pause, per project');
for (const r of await rows('SELECT code, settings FROM projects ORDER BY id')) {
    let paused = true;
    try {
        const stored = JSON.parse(String(r.settings ?? '{}'));
        /* The DEFAULT IS PAUSED, so an absent key reads as paused -- which
           is what resolveSettings does and what the server acts on. Reading
           it as "not paused" here would report the opposite of the truth
           about every project that has never been configured. */
        paused = stored?.patientSms?.paused !== false;
    } catch { paused = true; }
    line(String(r.code), paused ? 'PAUSED' : 'armed -- will text on assignment');
}

/* ─────────────────────────────── the totals /health reports */
head('Every row in patient_messages');
const totals = (await rows(
    `SELECT COUNT(*) AS all_rows,
            SUM(CASE WHEN sent_at IS NULL THEN 1 ELSE 0 END) AS waiting,
            SUM(CASE WHEN sent_at IS NOT NULL AND failed_reason = '' THEN 1 ELSE 0 END) AS sent,
            SUM(CASE WHEN failed_reason != '' THEN 1 ELSE 0 END) AS failed,
            COUNT(DISTINCT phone) AS people
       FROM patient_messages`,
))[0];
line('rows', Number(totals.all_rows ?? 0));
line('accepted by Twilio', Number(totals.sent ?? 0));
line('waiting', Number(totals.waiting ?? 0));
line('failed or opted out', Number(totals.failed ?? 0));
/* Counted, never listed. The figure answers "how many people" without
   answering "which people", and only the first is anybody's business. */
line('distinct numbers', Number(totals.people ?? 0));

/* ─────────────────────────────── by project and kind */
head('By project and message kind');
const byKind = await rows(
    `SELECT p.code, m.kind,
            COUNT(*) AS n,
            SUM(CASE WHEN m.sent_at IS NOT NULL AND m.failed_reason = '' THEN 1 ELSE 0 END) AS sent
       FROM patient_messages m JOIN projects p ON p.id = m.project_id
      GROUP BY p.code, m.kind ORDER BY COUNT(*) DESC`,
);
if (byKind.length === 0) none();
for (const r of byKind) {
    const n = Number(r.n);
    line(`${r.code} / ${r.kind}`, `${n} row${n === 1 ? '' : 's'}, ${r.sent ?? 0} sent`);
}

/* ─────────────────────────────── THE ONE THAT ANSWERS THE QUESTION */
head('When they were sent, by day');
console.log('   If every one of these is an old day, the pause has held since.');
console.log('   A recent day means the project was armed then, and somebody');
console.log('   should know who turned it on and who received them.\n');
const days = await rows(
    `SELECT substr(sent_at, 1, 10) AS day, COUNT(*) AS n
       FROM patient_messages
      WHERE sent_at IS NOT NULL AND failed_reason = ''
      GROUP BY substr(sent_at, 1, 10) ORDER BY day`,
);
if (days.length === 0) none();
for (const r of days) line(String(r.day), `${r.n} sent`);

head('When the rows were WRITTEN, by day');
console.log('   Queued and sent are different moments: a queue made before a');
console.log('   pause is left where it is, and goes out when it resumes.\n');
const made = await rows(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n
       FROM patient_messages GROUP BY substr(created_at, 1, 10) ORDER BY day`,
);
if (made.length === 0) none();
for (const r of made) line(String(r.day), `${r.n} queued`);

/* ─────────────────────────────── real deliveries, or test rows? */
head('What the orders behind them look like');
console.log('   Grouped by reference PREFIX. A reference is an RX number on');
console.log('   this contract and is never printed whole.\n');
const sources = await rows(
    `SELECT CASE
              WHEN o.external_ref LIKE 'DEMO-%' THEN 'DEMO-   (seed-demo)'
              WHEN o.external_ref LIKE 'MOCK-%' THEN 'MOCK-   (mock-list.mjs)'
              WHEN o.external_ref LIKE 'SMS-%'  THEN 'SMS-    (test fixture)'
              WHEN o.external_ref LIKE 'RX-%'   THEN 'RX-     (seed-one-delivery)'
              WHEN o.external_ref IS NULL OR o.external_ref = '' THEN '(no reference)'
              ELSE 'other   (looks like a real import)'
            END AS source,
            COUNT(*) AS n,
            MIN(o.service_date) AS first_day,
            MAX(o.service_date) AS last_day
       FROM patient_messages m JOIN orders o ON o.id = m.order_id
      GROUP BY source ORDER BY COUNT(*) DESC`,
);
if (sources.length === 0) none();
for (const r of sources) {
    line(String(r.source), `${r.n} -- ${r.first_day ?? '?'} to ${r.last_day ?? '?'}`);
}

/* ─────────────────────────────── failures, by reason */
head('Why sends failed');
console.log('   The reason, which is the half that decides the fix. Never the');
console.log('   recipient.\n');
const why = await rows(
    `SELECT failed_reason, COUNT(*) AS n FROM patient_messages
      WHERE failed_reason != '' GROUP BY failed_reason ORDER BY COUNT(*) DESC LIMIT 20`,
);
if (why.length === 0) none();
for (const r of why) line(String(r.failed_reason).slice(0, 60), Number(r.n));

/* ──────────────────────────── what the CARRIER did with the ones we sent
 *
 * THE SECTION ABOVE CANNOT SEE TODAY'S FAILURES, which is why this one
 * exists. `failed_reason` is written when OUR send call fails -- no
 * credentials, a bad number, Twilio refusing it outright. A carrier
 * rejection is a different event arriving down a different path: Twilio
 * accepts the message, we mark it sent with a provider id, and minutes
 * later the status webhook writes `provider_error`.
 *
 * So a day on which every message was accepted and every message was then
 * refused by the carrier reads as a clean day up there and an empty "why"
 * list -- which is exactly what 1 December 2026 looked like, 590 failures
 * out of 622 and nothing in this report to say so.
 *
 * IT IS BILLED EITHER WAY. Twilio charges on acceptance, so these are
 * segments paid for and messages nobody received, and the per-day columns
 * below are what dates the onset: a code that starts on one day and runs
 * at a flat rate afterwards is a registration or a campaign status, not a
 * bad number, and it does not get better by being retried.
 *
 * Still names nobody. A code and a count, the same rule as everywhere
 * else in this file.
 */
head('What the carrier did with the ones Twilio accepted');
const carrier = await rows(
    `SELECT provider_error AS code, provider_status AS status, COUNT(*) AS n,
            MIN(substr(sent_at, 1, 10)) AS first_day,
            MAX(substr(sent_at, 1, 10)) AS last_day
       FROM patient_messages
      WHERE provider_error != ''
      GROUP BY provider_error, provider_status
      ORDER BY COUNT(*) DESC LIMIT 20`,
);
if (carrier.length === 0) none();
for (const r of carrier) {
    line(`${r.code} (${r.status || 'no status'})`, `${r.n} -- ${r.first_day ?? '?'} to ${r.last_day ?? '?'}`);
}

/* The shape per day, because "when did this start" is the whole question
   and a total cannot answer it. Delivered beside refused on the same line:
   a day that is all refusals is a different fault from one that is half. */
head('Carrier outcome by day, newest first');
const perDay = await rows(
    `SELECT substr(sent_at, 1, 10) AS day,
            COUNT(*) AS accepted,
            SUM(CASE WHEN provider_status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN provider_error != '' THEN 1 ELSE 0 END) AS refused
       FROM patient_messages
      WHERE sent_at IS NOT NULL AND failed_reason = ''
      GROUP BY day ORDER BY day DESC LIMIT 21`,
);
if (perDay.length === 0) none();
for (const r of perDay) {
    const acc = Number(r.accepted);
    const ref = Number(r.refused);
    const pct = acc === 0 ? 0 : Math.round((ref / acc) * 100);
    line(String(r.day), `${acc} accepted, ${Number(r.delivered)} delivered, ${ref} refused (${pct}%)`);
}

head('People who have opted out');
const outs = (await rows('SELECT COUNT(*) AS n FROM patient_optouts'))[0];
line('numbers suppressed', Number(outs.n ?? 0));
console.log('   Their decision, recorded once and permanently. Twilio refuses');
console.log('   these at their end whatever this table says.');

/* ─────────────────────────────────────────────────────────────────────────
 * THE WAY BACK, ADDED 30 NOVEMBER 2026.
 *
 * WHY THIS BELONGS IN A REPORT ABOUT OUTBOUND MESSAGES.
 *
 * The Patient replies screen was opened that morning, after three hundred
 * and seventy texts went out, and it was empty. An empty replies page has
 * two possible meanings and the screen cannot tell them apart:
 *
 *   nobody replied -- which is ordinary, since our messages do not ask for
 *   one and most people simply do not answer a robot; or
 *
 *   the inbound webhook is not wired to the number, so every reply that has
 *   been sent to us was answered by Twilio's default empty response and
 *   thrown away -- which is the thing patient-replies.ts exists to prevent
 *   and which looks exactly the same from the screen.
 *
 * The second is worse than never having asked, because a patient who texts
 * "I am not home today" has reasonably concluded they told us.
 *
 * WHAT SEPARATES THEM, WITHOUT TOUCHING TWILIO'S CONSOLE. The status
 * callback and the inbound handler are two different URLs on the same
 * server behind the same signature check. So if delivery receipts are
 * coming back, the public URL resolves, the server is up and the signature
 * secret matches -- and a silent inbound channel is then a configuration
 * gap on the number itself rather than anything broken here. If no receipts
 * are coming back either, the whole return path is down and the replies are
 * the lesser half of that problem.
 *
 * SAME RULES AS EVERYTHING ABOVE: counts and dates, never a body, never a
 * number. A reply is a patient's own unprompted words and is the last thing
 * that should be printed into a report that gets pasted somewhere.
 */
head('Replies received from patients');
const back = (await rows(
    `SELECT COUNT(*) AS all_rows,
            SUM(CASE WHEN handled_at IS NULL THEN 1 ELSE 0 END) AS waiting,
            SUM(CASE WHEN order_id IS NULL THEN 1 ELSE 0 END) AS unmatched,
            MAX(received_at) AS latest
       FROM patient_replies`,
))[0];
line('replies stored', Number(back.all_rows ?? 0));
line('not yet dealt with', Number(back.waiting ?? 0));
/* The ones we could not tie to anything we sent. Listed as a count because
   they are the likeliest to need a human, not because they are suspicious. */
line('matched to no delivery', Number(back.unmatched ?? 0));
line('most recent', back.latest ? String(back.latest).slice(0, 16).replace('T', ' ') : '(never)');

const backDays = await rows(
    `SELECT substr(received_at, 1, 10) AS day, COUNT(*) AS n
       FROM patient_replies GROUP BY substr(received_at, 1, 10) ORDER BY day`,
);
if (backDays.length === 0) none();
for (const r of backDays) line(String(r.day), `${r.n} received`);

/* ─────────────────────────────── is the return path alive at all? */
head('Is anything coming back from Twilio?');
console.log('   Delivery receipts and inbound replies are different URLs on');
console.log('   the same server, behind the same signature check. Receipts');
console.log('   arriving proves the return path works; it is then the');
console.log('   number\'s inbound webhook that would be unset.\n');
const receipts = (await rows(
    `SELECT COUNT(*) AS sent,
            SUM(CASE WHEN provider_status != '' THEN 1 ELSE 0 END) AS with_status,
            SUM(CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS confirmed
       FROM patient_messages WHERE sent_at IS NOT NULL`,
))[0];
const sentRows = Number(receipts.sent ?? 0);
const withStatus = Number(receipts.with_status ?? 0);
line('sent, all time', sentRows);
line('Twilio reported a status', withStatus);
line('carrier confirmed delivery', Number(receipts.confirmed ?? 0));

console.log('');
if (sentRows === 0) {
    console.log('   Nothing has been sent, so there is nothing to conclude.');
} else if (withStatus === 0) {
    console.log('   NOTHING is coming back. Every message was handed to Twilio');
    console.log('   and no receipt has ever returned, so the status callback is');
    console.log('   not reaching this server -- and neither will a reply. Check');
    console.log('   the public URL and TWILIO_AUTH_TOKEN before blaming the');
    console.log('   inbound webhook: both would fail this way.');
} else if (Number(back.all_rows ?? 0) === 0) {
    console.log('   Receipts ARE arriving, so the server is reachable and the');
    console.log('   signature check passes. No reply has ever been stored.');
    console.log('   That is consistent with nobody having replied, and equally');
    console.log('   consistent with the inbound webhook being unset on the');
    console.log('   number. The cheap way to tell: text the number and look at');
    console.log('   the Patient replies screen.');
} else {
    console.log('   Receipts are arriving and replies have been stored, so both');
    console.log('   halves of the return path have worked at least once.');
}

console.log('');
