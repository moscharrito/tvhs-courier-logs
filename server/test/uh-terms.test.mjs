/* The Driver Terms of Service (30 December 2026).
 *
 * What is being proved: a project with nothing published has no gate; the
 * moment a version is published a courier cannot go on shift -- by their own
 * bar or by dispatch's switch -- until they accept it; what they accept is
 * provably what was published; the record cannot be edited or removed by
 * anybody; a decline reaches the board; and a new version re-opens the gate
 * without losing the old answer.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { hashTerms, termsOutstanding } from '../src/modules/uh/terms.ts';
import { acceptanceCopy, termsBlocks } from '../src/modules/uh/terms-copy.ts';

const UH = '/api/projects/uh/uh';
const TERMS = `${UH}/terms`;
const SHIFTS = `${UH}/shifts`;

const BODY = [
    'DRIVER TERMS OF SERVICE',
    'These terms are between you and the company.',
    '',
    '1. On Shift and pay',
    '- Going On Shift says you are available. It is not a route.',
    '- You are paid for days you are assigned a route.',
    '',
    '2. Custody',
    'You are responsible for every package until it is delivered or returned.',
].join('\n');
const BOXES = [
    'I have read the Driver Terms of Service.',
    'I understand that going On Shift does not earn pay by itself.',
    'I AGREE THAT ANY CLAIM WILL BE DECIDED BY INDIVIDUAL ARBITRATION.',
];

let srv;
let admin;
let tess;
let dan;
let lia;
const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

async function signIn(username, password) {
    const a = srv.agent();
    const r = await a.post('/api/login').send({ username, password });
    expect(r.status, r.text).toBe(200);
    return a;
}

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    const mk = async (username, name, role, projectRole, email) => {
        const u = await admin.post('/api/users').send({ username, name, password: `${username}-pass-1`, role, ...(email ? { email } : {}) });
        expect(u.status, u.text).toBe(201);
        const m = await admin.put(`/api/users/${username}/memberships/uh`).send({ role: projectRole, settings: {} });
        expect(m.status, m.text).toBe(200);
        return signIn(username, `${username}-pass-1`);
    };
    tess = await mk('tess.terms', 'Tess Terms', 'driver', 'courier', 'tess.terms@example.org');
    dan = await mk('dan.decline', 'Dan Decline', 'driver', 'courier');
    lia = await mk('lia.lead', 'Lia Lead', 'staff', 'lead');
}, 60_000);

afterAll(async () => { await srv?.stop(); });

describe('before anything is published', () => {
    it('has no gate: a courier goes on shift as before', async () => {
        const mine = await tess.get(`${TERMS}/mine`);
        expect(mine.status).toBe(200);
        expect(mine.body).toEqual({ terms: null, status: 'none', acceptance: null, required: false });

        const on = await tess.post(`${SHIFTS}/start`).send({});
        expect(on.status, on.text).toBe(201);
        const off = await tess.post(`${SHIFTS}/end`).send({});
        expect(off.status).toBe(200);
    });
});

describe('publishing a version', () => {
    it('is an administrator\'s act, and refuses a duplicate version label', async () => {
        const refused = await lia.post(TERMS).send({ version: '1.0', title: 'Driver Terms of Service', body: BODY, boxes: BOXES });
        expect(refused.status).toBe(403);

        const ok = await admin.post(TERMS).send({ version: '1.0', title: 'Driver Terms of Service', body: BODY, boxes: BOXES });
        expect(ok.status, ok.text).toBe(201);
        expect(ok.body.version).toBe('1.0');
        expect(ok.body.textHash).toBe(hashTerms(BODY, BOXES));

        const again = await admin.post(TERMS).send({ version: '1.0', title: 'Driver Terms of Service', body: BODY, boxes: BOXES });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('terms.duplicate');

        const list = await admin.get(TERMS);
        expect(list.status).toBe(200);
        expect(list.body.versions.map((v) => v.version)).toEqual(['1.0']);
        expect(list.body.versions[0].accepted).toBe(0);
    });
});

describe('the gate', () => {
    it('tells the courier the terms are waiting', async () => {
        const mine = await tess.get(`${TERMS}/mine`);
        expect(mine.status).toBe(200);
        expect(mine.body.required).toBe(true);
        expect(mine.body.status).toBe('none');
        expect(mine.body.terms.version).toBe('1.0');
        expect(mine.body.terms.boxes).toEqual(BOXES);
        expect(mine.body.terms.body).toBe(BODY);
    });

    it('refuses the courier\'s own Go on shift until they accept', async () => {
        const on = await tess.post(`${SHIFTS}/start`).send({});
        expect(on.status, on.text).toBe(409);
        expect(on.body.code).toBe('terms.notAccepted');
        expect(on.body.version).toBe('1.0');
    });

    it('refuses dispatch\'s switch too, naming the driver and the reason', async () => {
        const on = await lia.post(`${SHIFTS}/for/tess.terms/start`).send({});
        expect(on.status, on.text).toBe(409);
        expect(on.body.code).toBe('terms.notAccepted');
        expect(on.body.error).toMatch(/Tess Terms has not accepted/);
    });

    it('does not ask a lead covering a round', async () => {
        const mine = await lia.get(`${TERMS}/mine`);
        expect(mine.body.required).toBe(false);
        const on = await lia.post(`${SHIFTS}/start`).send({});
        expect(on.status, on.text).toBe(201);
        await lia.post(`${SHIFTS}/end`).send({});
    });
});

describe('accepting', () => {
    const hash = hashTerms(BODY, BOXES);

    it('refuses an unticked box', async () => {
        const r = await tess.post(`${TERMS}/accept`).send({ version: '1.0', fullName: 'Tess Terms', boxes: [true, false, true], textHash: hash });
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('terms.boxes');
    });

    it('refuses a text that is not the one published', async () => {
        const r = await tess.post(`${TERMS}/accept`).send({ version: '1.0', fullName: 'Tess Terms', boxes: [true, true, true], textHash: 'f'.repeat(64) });
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('terms.stale');
    });

    it('refuses to accept for somebody else: the username is the session\'s', async () => {
        /* There is no field for it. An administrator posting here accepts
           for THEMSELVES, which gates nothing, and tess is still waiting. */
        const r = await admin.post(`${TERMS}/accept`).send({ version: '1.0', fullName: 'The Admin', boxes: [true, true, true], textHash: hash, username: 'tess.terms' });
        expect(r.status, r.text).toBe(201);
        expect(await termsOutstanding(srv.core.client, 2, 'tess.terms')).toEqual({ version: '1.0' });
    });

    it('records the acceptance with everything a dispute needs, and opens the gate', async () => {
        const r = await tess.post(`${TERMS}/accept`)
            .set('User-Agent', 'TestPhone/1.0')
            .send({ version: '1.0', fullName: 'Tess Terms', boxes: [true, true, true], textHash: hash });
        expect(r.status, r.text).toBe(201);
        expect(r.body.outcome).toBe('accepted');
        /* No mail is configured in the harness: recorded, copy not sent, and
           the response says which. */
        expect(r.body.emailed).toBe('no-mailer');
        expect(r.body.atLocal).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} C[SD]T$/);

        const row = (await sql('SELECT * FROM driver_acceptances WHERE id = ?', [r.body.id])).rows[0];
        expect(row.username).toBe('tess.terms');
        expect(row.outcome).toBe('accepted');
        expect(row.full_name).toBe('Tess Terms');
        expect(row.body).toBe(BODY);
        expect(row.text_hash).toBe(hash);
        expect(row.timezone).toBe('America/Chicago');
        expect(row.user_agent).toBe('TestPhone/1.0');
        expect(JSON.parse(row.boxes)).toEqual(BOXES.map((label) => ({ label, ticked: true })));

        const mine = await tess.get(`${TERMS}/mine`);
        expect(mine.body.required).toBe(false);
        expect(mine.body.status).toBe('accepted');
        expect(mine.body.acceptance.fullName).toBe('Tess Terms');

        const on = await tess.post(`${SHIFTS}/start`).send({});
        expect(on.status, on.text).toBe(201);
        await tess.post(`${SHIFTS}/end`).send({});

        const audit = await sql("SELECT action FROM audit_events WHERE action LIKE 'terms.%' ORDER BY id");
        expect(audit.rows.map((a) => a.action)).toContain('terms.accepted');
        expect(audit.rows.map((a) => a.action)).toContain('terms.published');
    });

    it('is a row nobody can edit or remove, not even with the database open', async () => {
        await expect(sql("UPDATE driver_acceptances SET full_name = 'Somebody Else' WHERE username = 'tess.terms'"))
            .rejects.toThrow(/append-only/);
        await expect(sql("DELETE FROM driver_acceptances WHERE username = 'tess.terms'"))
            .rejects.toThrow(/append-only/);
    });

    it('shows dispatch who stands where', async () => {
        const r = await lia.get(`${TERMS}/acceptances`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.version).toBe('1.0');
        const by = Object.fromEntries(r.body.drivers.map((d) => [d.username, d.status]));
        expect(by['tess.terms']).toBe('accepted');
        expect(by['dan.decline']).toBe('none');
        /* A courier may not read the roster's view of this. */
        expect((await tess.get(`${TERMS}/acceptances`)).status).toBe(403);
    });
});

describe('declining', () => {
    it('is recorded, keeps the gate shut, and reaches the board by name', async () => {
        await sql('DELETE FROM notifications');
        const r = await dan.post(`${TERMS}/decline`).send({ version: '1.0' });
        expect(r.status, r.text).toBe(201);
        expect(r.body.outcome).toBe('declined');

        const mine = await dan.get(`${TERMS}/mine`);
        expect(mine.body.status).toBe('declined');
        expect(mine.body.required).toBe(true);

        const on = await lia.post(`${SHIFTS}/for/dan.decline/start`).send({});
        expect(on.status).toBe(409);
        expect(on.body.code).toBe('terms.notAccepted');

        const told = (await sql("SELECT username, body FROM notifications WHERE kind = 'terms.declined' ORDER BY username")).rows;
        expect(told.map((n) => n.username)).toEqual(['admin', 'lia.lead']);
        expect(told[0].body).toMatch(/^Dan Decline declined the Driver Terms of Service \(version 1\.0\)/);
        expect(told[0].body).not.toMatch(/@/);
    });

    it('can be followed by an acceptance, which is the answer that stands', async () => {
        const r = await dan.post(`${TERMS}/accept`).send({ version: '1.0', fullName: 'Daniel Decline', boxes: [true, true, true], textHash: hashTerms(BODY, BOXES) });
        expect(r.status, r.text).toBe(201);
        expect((await dan.get(`${TERMS}/mine`)).body.status).toBe('accepted');
        const rows = (await sql("SELECT outcome FROM driver_acceptances WHERE username = 'dan.decline' ORDER BY id")).rows;
        expect(rows.map((x) => x.outcome)).toEqual(['declined', 'accepted']);
    });
});

describe('a new version', () => {
    it('re-opens the gate for everybody and keeps the old answers', async () => {
        const pub = await admin.post(TERMS).send({ version: '1.1', title: 'Driver Terms of Service', body: `${BODY}\n\n3. A new section\nSomething changed.`, boxes: BOXES });
        expect(pub.status, pub.text).toBe(201);

        const mine = await tess.get(`${TERMS}/mine`);
        expect(mine.body.terms.version).toBe('1.1');
        expect(mine.body.status).toBe('none');
        expect(mine.body.required).toBe(true);

        const on = await tess.post(`${SHIFTS}/start`).send({});
        expect(on.status).toBe(409);
        expect(on.body.version).toBe('1.1');

        /* Still accepted for 1.0, and that stays readable. */
        const old = (await sql("SELECT version, outcome FROM driver_acceptances WHERE username = 'tess.terms' ORDER BY id")).rows;
        expect(old).toEqual([{ version: '1.0', outcome: 'accepted' }]);

        /* A stale phone that loaded 1.0 cannot accept 1.1 by mistake. */
        const stale = await tess.post(`${TERMS}/accept`).send({ version: '1.0', fullName: 'Tess Terms', boxes: [true, true, true], textHash: hashTerms(BODY, BOXES) });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('terms.stale');
    });
});

describe('the driver\'s copy', () => {
    const input = {
        company: 'Izy Global Services LLC', title: 'Driver Terms of Service', version: '1.0', body: BODY,
        boxes: BOXES.map((label) => ({ label, ticked: true })),
        fullName: 'Tess Terms', username: 'tess.terms', at: '2026-12-30T20:05:09.000Z', atLocal: '2026-12-30 14:05:09 CST',
        to: 'tess.terms@example.org', from: 'contracts@example.org',
    };

    it('reads the text the way the screen does', () => {
        const blocks = termsBlocks(BODY);
        expect(blocks[0]).toEqual({ kind: 'text', text: 'DRIVER TERMS OF SERVICE These terms are between you and the company.' });
        expect(blocks).toContainEqual({ kind: 'heading', text: '1. On Shift and pay' });
        expect(blocks).toContainEqual({ kind: 'bullet', text: 'Going On Shift says you are available. It is not a route.' });
    });

    it('is a PDF attached to a short message, addressed to the driver', () => {
        const msg = acceptanceCopy(input);
        expect(msg.to).toEqual(['tess.terms@example.org']);
        expect(msg.subject).toBe('Your accepted Driver Terms of Service (version 1.0)');
        expect(msg.text).toContain('2026-12-30 14:05:09 CST');
        expect(msg.attachments).toHaveLength(1);
        expect(msg.attachments[0].filename).toBe('Driver-Terms-v1.0-2026-12-30.pdf');
        expect(msg.attachments[0].contentType).toBe('application/pdf');
        const pdf = msg.attachments[0].content;
        expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
        /* The acceptance page carries the name and the boxes. */
        const text = pdf.toString('latin1');
        expect(text).toContain('Accepted by: Tess Terms');
        expect(text).toContain('[X]');
    });
});
