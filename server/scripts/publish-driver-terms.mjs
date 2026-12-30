/* Publish a version of the Driver Terms of Service to a project.
 *
 *   node server/scripts/publish-driver-terms.mjs                                  what is published now
 *   node server/scripts/publish-driver-terms.mjs --file terms.txt --boxes boxes.txt --version 1.2 --apply
 *   ... --base https://logs.izyglobalservices.com --i-mean-production --apply
 *
 * THE TEXT LIVES OUTSIDE THE REPOSITORY. It names people and telephone
 * numbers, and this repository is public. Keep terms.txt and boxes.txt
 * beside the other gitignored operator files, never under server/.
 *
 *   terms.txt   plain text. A blank line ends a paragraph; a line starting
 *               with a number and a full stop ("3. Custody") is a heading;
 *               a line starting with "- " is a bullet.
 *   boxes.txt   one box per line, in the order the driver ticks them.
 *
 * PUBLISHING RE-OPENS THE GATE FOR EVERY DRIVER. The moment this runs,
 * every courier on the project sees the new version at next sign-in and
 * cannot go on shift until they accept it. That is the point of a version,
 * and it is also why this asks for a typed yes before it does it. Pick a
 * quiet morning and tell dispatch first.
 */

import fs from 'node:fs';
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
const file = value('file', '');
const boxesFile = value('boxes', '');
const version = value('version', '');
const title = value('title', 'Driver Terms of Service');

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
if (apply && (file === '' || boxesFile === '' || version === '')) {
    console.error('\n  Publishing needs --file terms.txt --boxes boxes.txt --version 1.2\n');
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

function ask(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        let done = false;
        const settle = (v) => { if (!done) { done = true; rl.close(); resolve(v); } };
        rl.question(question, (a) => settle(a.trim()));
        rl.on('close', () => settle(''));
    });
}

async function main() {
    say();
    say(`  SERVER   ${base}${isLocal ? '' : '   ** NOT this laptop **'}`);
    say(`  PROJECT  ${project}`);
    say(`  MODE     ${apply ? 'PUBLISH' : 'read only. Add --file --boxes --version --apply to publish.'}`);
    say();

    const user = process.env['SEED_ADMIN_USER'] ?? 'admin';
    const pass = await adminPassword({ user, base, isLocal, label: 'publish-driver-terms.mjs' });
    if (!pass) { say('  No password given.'); return 1; }

    const login = await call('POST', '/api/login', { username: user, password: pass });
    if (login.status !== 200) { say(`  Could not sign in as ${user}: HTTP ${login.status}`); return 1; }

    const list = await call('GET', `/api/projects/${project}/uh/terms`);
    if (list.status !== 200) { say(`  Could not read the versions: HTTP ${list.status} ${JSON.stringify(list.body).slice(0, 200)}`); return 1; }
    const versions = list.body.versions ?? [];
    if (versions.length === 0) {
        say('  Nothing is published. No driver on this project is asked to accept anything.');
    } else {
        say('  Published, newest first (the newest is the one drivers must accept):');
        for (const v of versions) say(`    ${v.version.padEnd(8)} ${v.publishedAt}  by ${v.publishedBy}  accepted by ${v.accepted}`);
    }
    const standing = await call('GET', `/api/projects/${project}/uh/terms/acceptances`);
    if (standing.status === 200 && standing.body.version) {
        const d = standing.body.drivers ?? [];
        const n = (s) => d.filter((x) => x.status === s).length;
        say(`  Against ${standing.body.version}: ${n('accepted')} accepted, ${n('declined')} declined, ${n('none')} not yet answered, of ${d.length} active drivers.`);
        /* Who stands where, by name. Declines first: each one is a driver
           dispatch cannot put on shift, and the only other place the name
           appears is a bell notice. */
        const label = (x) => x.name ? `${x.name} (${x.username})` : x.username;
        const group = (status, heading, stamp) => {
            const rows = d.filter((x) => x.status === status);
            if (rows.length === 0) return;
            say();
            say(`  ${heading} (${rows.length})`);
            for (const x of rows) say(`    ${label(x)}${stamp && x.atLocal ? `  ${x.atLocal}` : ''}`);
        };
        group('declined', 'DECLINED -- cannot go on shift until they accept', true);
        group('accepted', 'ACCEPTED', true);
        group('none', 'NOT YET ANSWERED -- see it at next sign-in', false);
    }
    say();

    if (!apply) {
        say('  Read only. Nothing was changed.');
        return 0;
    }

    const body = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
    const boxes = fs.readFileSync(boxesFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    say(`  VERSION  ${version}`);
    say(`  TITLE    ${title}`);
    say(`  TEXT     ${body.length} characters, ${body.split('\n').length} lines, from ${file}`);
    say(`  BOXES    ${boxes.length}, from ${boxesFile}`);
    for (const b of boxes) say(`           [ ] ${b}`);
    say();
    say('  Publishing re-opens the gate: every driver on this project must read and accept');
    say('  this version before they can go on shift again.');
    const yes = await ask(`  Type 'yes' to publish version ${version} to ${project} on ${base}: `);
    if (yes !== 'yes') { say('  Nothing was changed.'); return 0; }

    const pub = await call('POST', `/api/projects/${project}/uh/terms`, { version, title, body, boxes });
    if (pub.status !== 201) {
        say(`  Refused: HTTP ${pub.status} ${JSON.stringify(pub.body).slice(0, 400)}`);
        return 1;
    }
    say(`  Published ${pub.body.version} (hash ${String(pub.body.textHash).slice(0, 12)}...). Drivers see it at next sign-in.`);
    return 0;
}

process.exit(await main());
