/* Whether this project texts its patients, which is one boolean and eight
 * hundred people.
 *
 *   node server/scripts/set-patient-sms.mjs                      read it
 *   node server/scripts/set-patient-sms.mjs --on  --apply        local, armed
 *   node server/scripts/set-patient-sms.mjs --off --apply        local, paused
 *   node server/scripts/set-patient-sms.mjs --dispatch-phone "832-715-8986" --apply
 *   ... --stage delivered --disable --apply              stop sending that one
 *   ... --stage delivery_today --template "..." --apply  change the wording
 *   ... --replies-on  --apply        dispatch may answer a reply by text
 *   ... --replies-off --apply        they may not
 *   ... --base https://logs.izyglobalservices.com --i-mean-production --apply
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT `paused` IS, AND WHY IT HAS ITS OWN SCRIPT.
 *
 * Everything needed to text patients has been built and wired into the
 * scheduler since September. This flag is the only thing that has kept it
 * from running, and it lives in the DATABASE: the default in the source is
 * `paused: true` and a deploy never moves one, so reading the repository
 * tells you nothing about what production is doing. That is exactly how
 * auto-assign was believed off for three days while a sweep handed out work.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TURNING IT ON IS NOT A TEST. IT IS A SEND.
 *
 * Since 22 November 2026 the morning notice is queued by the `assigned`
 * custody event, so the next time anybody clusters a list or moves a stop,
 * every patient on it with a phone number is texted. University Health
 * assign by hand all day. There is no quiet window and no sandbox project
 * to try it in -- seed-demo.mjs borrows University Health's own pharmacies,
 * so "the demo project" is not a separate set of patients.
 *
 * So the production path asks twice and prints the size of the blast first:
 * how many patients on today's list would be texted the moment this is on.
 * A number is harder to wave past than a warning.
 *
 * TEST IT LOCALLY. The whole feature works against a file database with
 * your own number on one row -- see --phone in mock-list.mjs. Nothing here
 * needs production to prove it works; it only needs production to reach
 * real people, which is the thing worth being slow about.
 */

import readline from 'node:readline';
import { adminPassword } from './lib/secret.mjs';

const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const value = (name, fallback) => {
    const at = args.indexOf(`--${name}`);
    if (at === -1) return fallback;
    const next = args[at + 1];
    return next === undefined || next.startsWith('--') ? fallback : next;
};

const base = (value('base', process.env['SEED_BASE'] ?? 'http://127.0.0.1:3000')).replace(/\/+$/, '');
const project = value('project', 'uh');
const apply = has('apply');
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(base);

/* ── THE NUMBER THE TEXTS TELL PATIENTS TO RING.
 *
 * Its own flag rather than part of --on, because it has to be set FIRST:
 * since 27 November the server refuses to unpause a project whose enabled
 * stages quote {driverPhone} while this is empty, so --on without it comes
 * back a 400. Two commands in the right order is a clearer failure than one
 * command that does half its job.
 *
 * It is also usable on its own -- `--dispatch-phone X --apply` with neither
 * --on nor --off -- which is what the first of those two commands is.
 */
const dispatchPhone = value('dispatch-phone', '');
/* ── THE WORDING, AND WHICH OF THE SIX STAGES SPEAK AT ALL.
 *
 * Both live in the project settings rather than in the source. The default
 * in sms-template.ts is what a NEW project starts with; what University
 * Health actually sends is a row in the database, and a deploy never moves
 * one. Putting a customer's wording in the source would make it everybody's
 * and would still not change what is being sent tonight.
 *
 * ONE STAGE PER RUN, deliberately. Two stages in one command means one
 * confirmation covering two different messages to patients, and the
 * confirmation is the point of this script.
 *
 * The server validates the wording and will refuse it: no word from the
 * forbidden list, no placeholder that stage cannot fill, nothing outside
 * GSM-7, and a segment cap. Those refusals arrive as a 400 whose `details`
 * name the rule, which is why the 400 path below prints them. */
const KNOWN_STAGES = ['delivery_today', 'picked_up', 'arrived', 'delivered', 'attempted', 'returned'];
const stage = value('stage', '');
const settingStage = args.includes('--stage');
const template = value('template', '');
const settingTemplate = args.includes('--template');
const enabling = has('enable');
const disabling = has('disable');
const settingSwitch = enabling || disabling;

if (settingStage && !KNOWN_STAGES.includes(stage)) {
    console.error(`\n  --stage must be one of: ${KNOWN_STAGES.join(', ')}\n`);
    process.exit(1);
}
if ((settingTemplate || settingSwitch) && !settingStage) {
    console.error('\n  Say which message: --stage <name> alongside --template or --enable/--disable.\n');
    process.exit(1);
}
if (settingStage && !settingTemplate && !settingSwitch) {
    console.error('\n  --stage on its own changes nothing. Add --template "..." or --enable/--disable.\n');
    process.exit(1);
}
if (enabling && disabling) {
    console.error('\n  --enable and --disable together. Pick one.\n');
    process.exit(1);
}
if (settingTemplate && template.trim() === '') {
    console.error('\n  --template needs the wording, in quotes.\n');
    process.exit(1);
}

/* ── ANSWERING ONE BY HAND, WHICH IS NOT THE SAME SWITCH AS `paused`.
 *
 * `paused` governs the scheduler: six stages, several hundred messages a
 * day, nobody deciding each one. This governs whether a dispatcher may
 * press one of five fixed sentences at a reply that is already on their
 * screen.
 *
 * They are separate because the useful state on 6 December 2026 was one of
 * each -- the 10DLC campaign was refusing most outbound traffic, so the
 * automatic flood was the thing to stop, while fifteen people who had
 * written in were still owed an answer. A single flag cannot say that.
 *
 * NO BLAST COUNT AND NO SECOND CONFIRMATION for this one, unlike --on.
 * Turning it on sends nothing: it puts buttons on a screen, and each press
 * is its own decision by a named person, audited. The size of --on is
 * everybody on today's list at once; the size of this is one. */
const repliesOn = has('replies-on');
const repliesOff = has('replies-off');
const settingReplies = repliesOn || repliesOff;
if (repliesOn && repliesOff) {
    console.error('\n  --replies-on and --replies-off together. Pick one.\n');
    process.exit(1);
}

const settingPhone = args.includes('--dispatch-phone');

/* BOTH DIRECTIONS HAVE TO BE TYPED, as in set-auto-assign.mjs and for the
   same reason: the dangerous direction must never be the one you get by
   forgetting an argument. Here it is --on, and the cost of it is a text to
   every patient on the next list somebody clusters. */
if (apply && !settingPhone && !settingStage && !settingReplies && has('off') === has('on')) {
    console.error('\n  Say which: --on (patients are texted) or --off (nothing is sent).\n');
    process.exit(1);
}
if (apply && has('off') && has('on')) {
    console.error('\n  --on and --off together. Pick one.\n');
    process.exit(1);
}
if (settingPhone && dispatchPhone.trim() === '') {
    /* An empty one would CLEAR it, which re-blocks unpausing and is never
       what somebody typing this flag meant. Clearing is a thing to do on
       the settings screen, deliberately. */
    console.error('\n  --dispatch-phone needs a number, for example --dispatch-phone "832-715-8986"\n');
    process.exit(1);
}
const wanted = has('on');


if (has('i-mean-production') && isLocal) {
    console.error(`\n  Refusing: you asked for production and --base is ${base}.\n`);
    process.exit(1);
}
if (apply && !isLocal && !has('i-mean-production')) {
    console.error(`\n  ${base} is not local. Add --i-mean-production if that is what you meant.\n`);
    process.exit(1);
}
if (!isLocal && !/^https:/i.test(base)) {
    console.error('\n  Refusing to send a password over plain HTTP.\n');
    process.exit(1);
}

const say = (s = '') => console.log(s);

let cookie = '';
async function call(method, p, body) {
    const res = await fetch(base + p, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; }
    catch { return { status: res.status, body: text }; }
}

const describe = (paused) => (paused
    ? 'PAUSED — nothing is queued and nothing is sent'
    : 'LIVE   — every assignment texts that patient');

async function main() {
    say();
    say(`  SERVER   ${base}${isLocal ? '' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  MODE     ${apply ? 'APPLY' : 'read only. Add --on --apply or --off --apply.'}`);
    say();

    const user = process.env['SEED_ADMIN_USER'] ?? 'admin';
    const pass = await adminPassword({ user, base, isLocal, label: 'set-patient-sms.mjs' });
    if (!pass) { say('  No password given.'); return 1; }

    const login = await call('POST', '/api/login', { username: user, password: pass });
    if (login.status !== 200) { say(`  Could not sign in as ${user}: HTTP ${login.status}`); return 1; }

    const read = await call('GET', `/api/projects/${project}/settings`);
    if (read.status !== 200) { say(`  Could not read settings: HTTP ${read.status}`); return 1; }
    const sms = read.body.settings?.patientSms ?? {};
    if (sms.stages === undefined) {
        say('  This server returned no patientSms section. An older build.');
        return 1;
    }
    const current = sms.paused !== false;
    say(`  Currently: ${describe(current)}`);

    /* The stages, because the pause is the main switch and each stage has
       its own. "Not paused" and "sending" are not the same sentence. */
    const on = Object.entries(sms.stages).filter(([, v]) => v?.enabled === true).map(([k]) => k);
    say(`  Stages on: ${on.join(', ') || '(none — nothing would send even unpaused)'}`);

    /* PRINTED WHETHER OR NOT IT IS BEING CHANGED, because an empty one is
       the reason --on will be refused and the error alone does not say
       which project it was reading. */
    /* READ FROM THE SERVER, NOT ASSUMED. An older build has no such key
       and `!== true` reads it as off, which is what that build does. */
    say(`  Hand replies: ${sms.replies === true ? 'ON  -- dispatch may answer from the replies screen' : 'off -- the buttons are not shown'}`);

    const phoneNow = typeof sms.dispatchPhone === 'string' ? sms.dispatchPhone.trim() : '';
    say(`  Dispatch number: ${phoneNow || '(none — --on will be refused while every live stage quotes one)'}`);
    /* The quoted stages, by name. "Set a dispatch number" is advice; "these
       three messages have a blank where a number goes" is a reason. */
    const quoting = Object.entries(sms.stages)
        .filter(([, v]) => v?.enabled === true && String(v?.template ?? '').includes('{driverPhone}'))
        .map(([k]) => k);
    if (phoneNow === '' && quoting.length > 0) {
        say(`  Quoting a number: ${quoting.join(', ')}`);
    }
    say();

    if (!apply) {
        say('  Read only. Nothing was changed.');
        return 0;
    }
    /* ONLY WHEN THE PAUSE IS WHAT WAS ASKED ABOUT. Without the first
       clause, `--dispatch-phone X --apply` on an already-paused project --
       which is every project this is run against, because setting the
       number is the thing you do BEFORE unpausing -- returned here and
       wrote nothing, while printing a line that read like success.
       Found by running the sequence against a local server first. */
    /* AND --stage FOR THE SAME REASON, which this missed. A wording
       change on a PAUSED project returned here and wrote nothing while
       printing a line that reads like success -- the identical fault the
       dispatch number had, one flag along. Found by running it against a
       paused project rather than by reading it: production happens to be
       live, so every real run so far slipped past this guard. */
    if (!settingPhone && !settingStage && !settingReplies && current === !wanted) {
        say(`  Already ${wanted ? 'live' : 'paused'}. Nothing to do.`);
        return 0;
    }
    /* ── HOW BIG IS THIS, IN PEOPLE.
     *
     * Asked before the confirmation rather than after, because "yes" to a
     * warning is cheap and "yes" to a number is not.
     *
     * IT COUNTED EVERY ORDER EVER AND CALLED IT "today's list".
     *
     * /uh/orders/summary takes serviceDate, from and to, and filterFor
     * applies none of them by default -- so a bare call counted the whole
     * project since go-live. On 28 November it printed 8,905 at the
     * confirmation prompt for arming production, when that day held a small
     * fraction of it. Thirty times too big is not the safe direction to be
     * wrong in: a figure that is obviously absurd teaches somebody to skip
     * the line, and the next one it prints has to be actable.
     *
     * The date is TODAY IN THE PROJECT'S TIMEZONE, not this laptop's. Run an
     * hour either side of midnight from a machine in another zone and an
     * undated call counted the wrong day while still looking authoritative.
     */
    if (wanted) {
        const mine = await call('GET', '/api/me/projects');
        const zone = (mine.status === 200 && Array.isArray(mine.body)
            ? mine.body.find((p) => p.code === project)?.timezone
            : undefined) ?? 'America/Chicago';
        /* en-CA renders as YYYY-MM-DD, which is what the filter wants. */
        const date = new Date().toLocaleDateString('en-CA', { timeZone: zone });

        const today = await call(
            'GET', `/api/projects/${project}/uh/orders/summary?serviceDate=${date}`,
        );
        if (today.status !== 200) {
            say(`  Could not count today's deliveries (HTTP ${today.status}).`);
            say('  That does not make this smaller.');
        } else {
            const by = today.body?.byStatus ?? {};
            const n = (k) => by[k] ?? 0;
            const waiting = n('pending') + n('ready');
            const moving = n('assigned') + n('picked_up');
            say(`  Today is ${date} in ${zone}, and holds ${today.body?.total ?? 0} deliveries.`);
            /* SPLIT, because the two halves are armed by different acts and
               somebody deciding this needs to know which one is imminent.
               NO DELIVERY IS EVER TEXTED TWICE FOR THE SAME STAGE: a unique
               index on (order_id, kind) guarantees it, so the second figure
               is the ones that were never told -- which, after a spell
               paused, is all of them, because a paused project writes no
               rows for the index to collide with. */
            say(`    ${waiting} not yet assigned  -- texted when somebody assigns them`);
            say(`    ${moving} already assigned   -- texted if never told (once per delivery, ever)`);
            say('  Of those, only the ones carrying a phone number, and only');
            say('  for the stages that are switched on.');
        }
        say();
    }

    /* WHAT THE PATIENT WOULD ACTUALLY READ, rendered by the server with
       this project's own company name and dispatch number -- not a guess
       assembled here, which could differ from what it stores. */
    if (settingStage) {
        const was = sms.stages?.[stage] ?? {};
        say(`  Message: ${stage}`);
        say(`    now:  ${was.enabled === true ? 'ON ' : 'off'}  ${JSON.stringify(was.template ?? '')}`);
        if (settingSwitch) say(`    will be: ${enabling ? 'ON' : 'off'}`);
        if (settingTemplate) {
            const pv = await call('POST', `/api/projects/${project}/settings/patient-sms/preview`,
                { stage, template });
            if (pv.status !== 200) {
                say(`    REFUSED (HTTP ${pv.status}): ${JSON.stringify(pv.body?.details ?? pv.body)}`);
                return 2;
            }
            say(`    will read: ${pv.body?.text ?? ''}`);
            say(`    ${pv.body?.note ?? ''}`);
        }
        say();
    }

    /* ── ONLY WHEN THE PAUSE IS ACTUALLY MOVING.
     *
     * This printed "Would set: PAUSED — nothing is queued and nothing is
     * sent" above the confirmation prompt for a run that changed only the
     * WORDING, because `wanted` is has('on') and a --stage run passes
     * neither flag. An operator editing a template on a live project was
     * asked to type yes under a sentence saying their patients were about
     * to stop being texted. It did not pause -- the write below is skipped
     * -- so the line was false as well as frightening.
     *
     * That is the same fault as the 8,905 count two commits ago: a
     * confirmation prompt is the one place in this script that has to be
     * exactly right, and it was describing a change it was not making. */
    if (has('on') || has('off')) {
        say(`  Would set: ${describe(!wanted)}`);
    } else if (settingStage || settingPhone || settingReplies) {
        const bits = [];
        if (settingTemplate) bits.push(`the wording of ${stage}`);
        if (settingSwitch) bits.push(`${stage} ${enabling ? 'ON' : 'off'}`);
        if (settingPhone) bits.push('the dispatch number');
        if (settingReplies) bits.push(`hand replies ${repliesOn ? 'ON' : 'off'}`);
        say(`  Would set: ${bits.join(', ')}.`);
        say(`  Patient texts stay ${describe(current)}`);
    }
    say();
    if (!isLocal) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const first = await new Promise((r) => rl.question(`  Type 'yes' to change this on ${base}: `, r));
        if (first.trim().toLowerCase() !== 'yes') { rl.close(); say('  Nothing was changed.'); return 1; }
        /* TWICE, AND ONLY IN THE ARMING DIRECTION. Pausing is always safe
           and asking twice for it trains people to type yes twice. */
        if (wanted) {
            const second = await new Promise((r) => rl.question(
                "  This texts real patients. Type the project code to confirm: ", r,
            ));
            if (second.trim() !== project) { rl.close(); say('  Nothing was changed.'); return 1; }
        }
        rl.close();
    }

    /* ── THE NUMBER FIRST, AND AS ITS OWN REQUEST.
     *
     * Not merged into the patch below, because the server checks the rule
     * against the MERGED result: one request carrying both would set the
     * number and unpause in the same breath and the refusal would never
     * fire even if the number were rubbish. Two requests means the unpause
     * is judged against a project that already has the number stored,
     * which is the state it will be in afterwards. */
    if (settingPhone) {
        const setRes = await call('PATCH', `/api/projects/${project}/settings`, {
            patientSms: { dispatchPhone },
        });
        if (setRes.status !== 200) {
            say(`  FAILED setting the dispatch number: HTTP ${setRes.status}`);
            say('  ' + (typeof setRes.body === 'object' ? JSON.stringify(setRes.body) : String(setRes.body).slice(0, 200)));
            return 2;
        }
        const check = await call('GET', `/api/projects/${project}/settings`);
        const stored = String(check.body?.settings?.patientSms?.dispatchPhone ?? '').trim();
        if (stored !== dispatchPhone.trim()) {
            say(`  THAT IS NOT WHAT WAS ASKED FOR. Sent "${dispatchPhone}", stored "${stored}".`);
            return 2;
        }
        say(`  Dispatch number set to ${stored}`);
        if (!has('on') && !has('off')) {
            say();
            say('  Nothing else was changed. Patient texts are still '
                + `${describe(current)}`);
            return 0;
        }
        say();
    }

    /* ── THE STAGE, BEFORE THE PAUSE FLIP.
     *
     * Same reason the dispatch number goes first: the unpause rule is
     * checked against the MERGED result, and a wording change can decide
     * whether a live stage quotes {driverPhone} at all. Sent as a nested
     * partial, which mergeSettings spreads per stage -- the other five keep
     * their own switches rather than vanishing. */
    if (settingStage) {
        const body = {};
        if (settingTemplate) body.template = template;
        if (settingSwitch) body.enabled = enabling;
        const res2 = await call('PATCH', `/api/projects/${project}/settings`,
            { patientSms: { stages: { [stage]: body } } });
        if (res2.status !== 200) {
            say(`  FAILED changing ${stage}: HTTP ${res2.status}`);
            say('  ' + JSON.stringify(res2.body?.details ?? res2.body));
            return 2;
        }
        const after = await call('GET', `/api/projects/${project}/settings`);
        const got = after.body?.settings?.patientSms?.stages?.[stage] ?? {};
        if (settingTemplate && String(got.template ?? '') !== template) {
            say(`  THAT IS NOT WHAT WAS ASKED FOR. Stored: ${JSON.stringify(got.template ?? '')}`);
            return 2;
        }
        if (settingSwitch && got.enabled !== enabling) {
            say(`  THAT IS NOT WHAT WAS ASKED FOR. ${stage} is ${got.enabled === true ? 'ON' : 'off'}.`);
            return 2;
        }
        say(`  ${stage}: ${got.enabled === true ? 'ON' : 'off'}`);
        if (settingTemplate) say(`  wording stored.`);
        if (!has('on') && !has('off')) {
            say();
            say(`  Nothing else was changed. Patient texts are still ${describe(current)}`);
            return 0;
        }
        say();
    }

    /* ── HAND REPLIES, BEFORE THE PAUSE FLIP, like the others.
     *
     * Its own request for the same reason: the unpause rule is judged
     * against the merged result, and keeping each switch a separate write
     * means a refusal names the one thing that was refused.
     *
     * READ BACK AND COMPARED. A server that predates this setting rejects
     * the key outright -- the patientSms schema is `.strict()`, and its own
     * comment says why: "an unknown key is a typo or a stale client, and
     * silently storing it would leave a setting that looks applied and is
     * not." That is a 400 here rather than a cheerful line about a flag
     * nothing reads. */
    if (settingReplies) {
        const res3 = await call('PATCH', `/api/projects/${project}/settings`, {
            patientSms: { replies: repliesOn },
        });
        if (res3.status !== 200) {
            say(`  FAILED setting hand replies: HTTP ${res3.status}`);
            say('  ' + JSON.stringify(res3.body?.details ?? res3.body?.error ?? res3.body));
            if (res3.status === 400) {
                say();
                say('  A 400 here usually means THIS SERVER DOES NOT HAVE THE SETTING YET.');
                say('  The section is strict, so an unknown key is refused rather than stored.');
                say('  Deploy the build that adds it, then run this again.');
            }
            return 2;
        }
        const after3 = await call('GET', `/api/projects/${project}/settings`);
        const got3 = after3.body?.settings?.patientSms?.replies === true;
        if (got3 !== repliesOn) {
            say(`  THAT IS NOT WHAT WAS ASKED FOR. Hand replies are ${got3 ? 'ON' : 'off'}.`);
            return 2;
        }
        say(`  Hand replies: ${got3 ? 'ON' : 'off'}`);
        if (!has('on') && !has('off')) {
            say();
            say(`  Nothing else was changed. Patient texts are still ${describe(current)}`);
            return 0;
        }
        say();
    }

    /* One field. The endpoint merges the section, so the wording, the window
       and the stage switches are untouched. */
    const res = await call('PATCH', `/api/projects/${project}/settings`, {
        patientSms: { paused: !wanted },
    });
    if (res.status !== 200) {
        say(`  FAILED: HTTP ${res.status}`);
        say('  ' + (typeof res.body === 'object' ? (res.body.error ?? '') : String(res.body).slice(0, 200)));
        /* THE DETAILS, NOT JUST "Invalid request". The 400 that actually
           happens here is the dispatch-number rule, and its whole value is
           the sentence explaining what to do about it -- which the line
           above drops on the floor. Found by running this against a local
           server before running it against production. */
        if (Array.isArray(res.body?.details)) {
            for (const d of res.body.details) say(`  ${d}`);
        }
        if (res.status === 403) say('  That account is not a project administrator.');
        return 2;
    }

    /* Read back rather than trust the 200, as set-auto-assign.mjs does: the
       setting is the whole point of the run and a merge that silently
       dropped it would look identical from here. */
    const after = await call('GET', `/api/projects/${project}/settings`);
    const now = after.body?.settings?.patientSms ?? {};
    say(`  Set. Patient texts are now ${describe(now.paused !== false)}`);
    if ((now.paused !== false) !== !wanted) {
        say('  THAT IS NOT WHAT WAS ASKED FOR. The patch returned 200 and the value did not change.');
        return 2;
    }
    say();
    say('  Nothing is retroactive either way: messages already queued are already');
    say('  written, and pausing stops the next one being written rather than');
    say('  recalling the last. Check /health for whether the sender is working at');
    say('  all -- "configured" only means the three Twilio values are present.');
    return 0;
}

main().then((code) => { process.exitCode = code ?? 0; }).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
});
