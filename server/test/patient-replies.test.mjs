/* The screen that makes storing patient replies worth anything.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TWO PROPERTIES CARRY THIS FILE, and neither would look broken if it
 * regressed.
 *
 * A PHARMACY MUST NOT SEE THESE. Every other screen in this module is
 * scoped by site so a counter sees its own work, and the natural thing to
 * build here was the same. A reply is a patient's unprompted free text,
 * addressed to the courier who texted them -- "I am at the hospital today",
 * "my husband will be in after four" -- and a counter needs none of it to
 * dispense. A scoped version would hand nine pharmacies a feed of their
 * patients' own words on the grounds that it was technically theirs.
 *
 * AN UNPLACEABLE REPLY MUST STILL BE SHOWN. A reply is tied to an order
 * only when the number matches something we sent; when it does not,
 * project_id is null. Those are the ones most likely to need a person, and
 * they are exactly the ones a site-scoped query drops without trace.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { CANNED, sendCannedReply } from '../src/modules/uh/patient-replies.ts';
import { assertMinimal } from '../src/core/notify/twilio.ts';

const UH = '/api/projects/uh/uh';
const REPLIES = `${UH}/patient-replies`;

let srv;
let client;
let admin;
let projectId;
let orderId;

const rows = async (sql, args = []) => (await client.execute({ sql, args })).rows;

/** A reply as the inbound webhook would have written it. */
async function reply(over = {}) {
    const o = {
        provider_id: `IN${Math.random().toString(36).slice(2, 10)}`,
        phone: '2105559876',
        body: 'not home till 6',
        order_id: orderId,
        project_id: projectId,
        kind: 'message',
        received_at: new Date().toISOString(),
        ...over,
    };
    await client.execute({
        sql: `INSERT INTO patient_replies
                (provider_id, phone, body, order_id, project_id, kind, received_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [o.provider_id, o.phone, o.body, o.order_id, o.project_id, o.kind, o.received_at],
    });
    const [row] = await rows('SELECT id FROM patient_replies WHERE provider_id = ?', [o.provider_id]);
    return Number(row.id);
}

beforeAll(async () => {
    srv = await startServer();
    client = srv.core.client;
    admin = await srv.login('admin');
    projectId = Number((await rows("SELECT id FROM projects WHERE code = 'uh'"))[0].id);

    const site = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'discharge');
    const made = await admin.post(`${UH}/orders`).send({
        siteId: site.id, serviceType: 'stat', recipientName: 'Wendell Fairbrass',
        addressLine: '12 Rehearsal Way', zip: '78215',
        description: 'Oral solids', quantity: 1, externalRef: 'RX-REPLY-1',
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    orderId = made.body.id;

    /* A counter, to prove it is refused rather than merely unlinked. */
    await admin.post('/api/users').send({
        username: 'reply.pharmacist', name: 'Counter Staff', password: 'client-pass-7', role: 'staff',
    });
    await admin.put('/api/users/reply.pharmacist/memberships/uh').send({
        role: 'pharmacy', settings: { siteIds: [site.id] },
    });
});
afterAll(async () => { await srv.stop(); });

beforeEach(async () => { await client.execute('DELETE FROM patient_replies'); });

const agentFor = async (username, password) => {
    const a = srv.agent();
    await a.post('/api/login').send({ username, password });
    return a;
};

describe('who may read what a patient texted', () => {
    it('refuses a pharmacy, which is the one thing about their own deliveries they do not get', async () => {
        await reply();
        const counter = await agentFor('reply.pharmacist', 'client-pass-7');
        const res = await counter.get(REPLIES);
        expect(res.status).toBe(403);
        /* Not merely an empty list: the body must not be reachable at all. */
        expect(JSON.stringify(res.body)).not.toContain('not home till 6');
    });

    it('gives it to dispatch', async () => {
        await reply();
        const res = await admin.get(REPLIES);
        expect(res.status).toBe(200);
        expect(res.body.replies).toHaveLength(1);
        expect(res.body.replies[0].body).toBe('not home till 6');
    });
});

describe('what the list holds', () => {
    it('names the delivery it answers, so a dispatcher knows who is talking', async () => {
        await reply();
        const [row] = (await admin.get(REPLIES)).body.replies;
        expect(row.order.id).toBe(orderId);
        expect(row.order.patient).toBe('Wendell Fairbrass');
        expect(row.order.reference).toBe('RX-REPLY-1');
        expect(row.phone).toBe('2105559876');
    });

    it('keeps one it cannot place against any delivery', async () => {
        /* THE ONE A SCOPED QUERY WOULD HAVE DROPPED. project_id is null
           because the number matched nothing we ever sent, which is the
           reply most likely to need somebody to ring back. */
        await reply({ order_id: null, project_id: null, body: 'who is this' });
        const { replies } = (await admin.get(REPLIES)).body;
        expect(replies).toHaveLength(1);
        expect(replies[0].order).toBeNull();
        expect(replies[0].body).toBe('who is this');
    });

    it('shows the outstanding ones and counts them', async () => {
        await reply({ body: 'one' });
        const second = await reply({ body: 'two' });
        await admin.post(`${REPLIES}/${second}/handled`).send({});

        const res = await admin.get(REPLIES);
        expect(res.body.replies.map((r) => r.body)).toEqual(['one']);
        expect(res.body.outstanding).toBe(1);
    });

    it('shows the handled ones too when asked, and still counts only the outstanding', async () => {
        /* THE COUNT IS NOT OF THE ROWS RETURNED, deliberately. It feeds a
           badge whose job is "is there anything waiting", and a badge taken
           from the rows would climb every time somebody pressed Done while
           the all filter was on. */
        const one = await reply({ body: 'one' });
        await reply({ body: 'two' });
        await admin.post(`${REPLIES}/${one}/handled`).send({});

        const res = await admin.get(`${REPLIES}?all=1`);
        expect(res.body.replies).toHaveLength(2);
        expect(res.body.outstanding).toBe(1);
    });

    it('puts the newest first, because that is the one being asked about', async () => {
        await reply({ body: 'older', received_at: '2026-11-27T10:00:00.000Z' });
        await reply({ body: 'newer', received_at: '2026-11-27T18:00:00.000Z' });
        expect((await admin.get(REPLIES)).body.replies.map((r) => r.body))
            .toEqual(['newer', 'older']);
    });
});

describe('working through a backlog of them', () => {
    /* WHY ANY OF THIS EXISTS. On 9 December 2026 this list was 127 long,
       126 of them never answered, and the screen offered no way to take
       one pharmacy or one day at a time. A list nobody can narrow is a
       list nobody works through. */

    /** A second counter, so "filter by pharmacy" has something to exclude. */
    const otherSite = async () => {
        const sites = (await admin.get(`${UH}/sites`)).body;
        return sites.find((x) => x.code !== 'discharge');
    };

    it('pages, and counts the whole filtered list rather than the page', async () => {
        for (let i = 0; i < 5; i += 1) await reply({ body: `message ${i}` });

        const first = await admin.get(`${UH}/patient-replies?limit=2`);
        expect(first.status).toBe(200);
        expect(first.body.replies).toHaveLength(2);
        expect(first.body.returned).toBe(2);
        expect(first.body.total).toBe(5);
        expect(first.body.offset).toBe(0);

        const second = await admin.get(`${UH}/patient-replies?limit=2&offset=2`);
        expect(second.body.replies).toHaveLength(2);
        expect(second.body.total).toBe(5);
        expect(second.body.offset).toBe(2);

        /* DIFFERENT ROWS, which is the whole claim a pager makes. */
        const seen = new Set(first.body.replies.map((r) => r.id));
        for (const r of second.body.replies) expect(seen.has(r.id)).toBe(false);

        const last = await admin.get(`${UH}/patient-replies?limit=2&offset=4`);
        expect(last.body.replies).toHaveLength(1);
    });

    it('refuses to hand over the whole table when asked for a huge page', async () => {
        await reply();
        const res = await admin.get(`${UH}/patient-replies?limit=100000`);
        expect(res.status).toBe(200);
        /* Capped rather than obeyed, and the cap is reported so a caller
           can tell it did not get what it asked for. */
        expect(res.body.limit).toBeLessThanOrEqual(200);
    });

    it('narrows to one pharmacy by the delivery the reply is filed against', async () => {
        const other = await otherSite();
        const elsewhere = await admin.post(`${UH}/orders`).send({
            siteId: other.id, serviceType: 'stat', recipientName: 'Nerissa Quillane',
            addressLine: '3177 Rehearsal Way', zip: '78215',
            description: 'Oral solids', quantity: 1, externalRef: 'RX-REPLY-2',
        });
        expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(201);

        await reply({ body: 'at the discharge counter' });
        await reply({ body: 'at the other counter', order_id: elsewhere.body.id });

        const all = await admin.get(`${UH}/patient-replies`);
        expect(all.body.total).toBe(2);

        const narrowed = await admin.get(`${UH}/patient-replies?siteId=${other.id}`);
        expect(narrowed.body.total).toBe(1);
        expect(narrowed.body.replies[0].body).toBe('at the other counter');
    });

    it('leaves out a reply matched to no delivery once a pharmacy is named', async () => {
        /* Null order_id is common and fine -- a reply hours after a
           completed delivery, or a number we never texted. It has no
           pharmacy, so a filtered view cannot show it, and the screen says
           so rather than letting it vanish. */
        await reply({ body: 'matched to nothing', order_id: null });
        const site = (await admin.get(`${UH}/sites`)).body.find((x) => x.code === 'discharge');

        expect((await admin.get(`${UH}/patient-replies`)).body.total).toBe(1);
        expect((await admin.get(`${UH}/patient-replies?siteId=${site.id}`)).body.total).toBe(0);
    });

    it('narrows to a span of days', async () => {
        await reply({ body: 'older', received_at: '2026-12-01T10:00:00.000Z' });
        await reply({ body: 'newer', received_at: '2026-12-08T10:00:00.000Z' });

        const res = await admin.get(`${UH}/patient-replies?from=2026-12-05&to=2026-12-09`);
        expect(res.body.total).toBe(1);
        expect(res.body.replies[0].body).toBe('newer');
    });

    it('counts what is waiting overall, whatever the filters say', async () => {
        /* The badge answers "is there anything waiting at all". Computed
           from the filters it would drop to nought the moment somebody
           picked a quiet pharmacy, which is the opposite of its job. */
        await reply({ body: 'one', received_at: '2026-12-01T10:00:00.000Z' });
        await reply({ body: 'two', received_at: '2026-12-08T10:00:00.000Z' });

        const res = await admin.get(`${UH}/patient-replies?from=2026-12-07&to=2026-12-09`);
        expect(res.body.total).toBe(1);
        expect(res.body.outstanding).toBe(2);
    });

    it('offers the counters that actually have replies, for the picker', async () => {
        await reply();
        const res = await admin.get(`${UH}/patient-replies`);
        expect(Array.isArray(res.body.pharmacies)).toBe(true);
        expect(res.body.pharmacies.length).toBeGreaterThan(0);
        for (const ph of res.body.pharmacies) {
            expect(typeof ph.id).toBe('number');
            expect(typeof ph.name).toBe('string');
        }
    });
});

describe('marking one dealt with', () => {
    it('records who did it and when', async () => {
        const id = await reply();
        const res = await admin.post(`${REPLIES}/${id}/handled`).send({});
        expect(res.status).toBe(200);
        expect(res.body.handled).toBe(true);
        expect(res.body.handledBy).toBe('admin');
        expect(res.body.handledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('can be undone, because somebody presses Done on the wrong row', async () => {
        const id = await reply();
        await admin.post(`${REPLIES}/${id}/handled`).send({});
        const res = await admin.post(`${REPLIES}/${id}/handled`).send({ handled: false });
        expect(res.body.handled).toBe(false);
        expect(res.body.handledBy).toBe('');
        expect((await admin.get(REPLIES)).body.outstanding).toBe(1);
    });

    it('refuses a pharmacy, who may not report on our own work', async () => {
        const id = await reply();
        const counter = await agentFor('reply.pharmacist', 'client-pass-7');
        expect((await counter.post(`${REPLIES}/${id}/handled`).send({})).status).toBe(403);
    });

    it('is a 404 for an id this project does not have', async () => {
        expect((await admin.post(`${REPLIES}/999999/handled`).send({})).status).toBe(404);
        expect((await admin.post(`${REPLIES}/not-a-number/handled`).send({})).status).toBe(404);
    });

    it('keeps the patient out of the audit row', async () => {
        /* Every other audit entry here is safe to read in bulk. This one
           would carry a patient's own words into a log that is exported and
           searched, so it carries the id and the kind and nothing else. */
        const id = await reply({ body: 'my husband will be in after four' });
        await admin.post(`${REPLIES}/${id}/handled`).send({});
        /* Scoped to this reply: earlier tests in this file mark their own
           rows handled and the audit table is not cleared between them. */
        const audit = await rows(
            "SELECT action, entity_id, detail FROM audit_events "
            + "WHERE action = 'patient.reply.handled' AND entity_id = ?",
            [String(id)],
        );
        expect(audit).toHaveLength(1);
        expect(JSON.stringify(audit[0])).not.toContain('husband');
        expect(JSON.stringify(audit[0])).not.toContain('2105559876');
    });
});

/* ═════════════════════════════════════════════════════════════════════════
 * ANSWERING ONE, WHICH IS THE FIRST TIME THIS SCREEN SENDS ANYTHING.
 *
 * Added 6 December 2026, when the A2P 10DLC campaign was approved and
 * fifteen replies had been sitting unanswered since 30 November.
 *
 * THE PROPERTY THAT MATTERS MOST HERE IS NOT THAT IT SENDS. It is that
 * there is no path by which a caller supplies wording. The guard between
 * this system and a disclosure is assertMinimal, and assertMinimal is a
 * word list with no drug name on it -- so the defence cannot be the
 * validator, it has to be that nothing arbitrary ever reaches it. Several
 * tests below exist only to assert the absence of that path.
 */

describe('the sentences that can be sent', () => {
    it('would all survive the check the real texter makes', () => {
        /* The module does this at load, so an import is already a partial
           assertion. Repeated here so the failure names the sentence. */
        for (const c of CANNED) {
            expect(() => { assertMinimal(c.body); }, `${c.id} would be refused`).not.toThrow();
        }
    });

    it('fits one segment each, because two is two charges and a split', () => {
        for (const c of CANNED) {
            expect(c.body.length, `${c.id} is ${c.body.length} characters`).toBeLessThanOrEqual(160);
            /* GSM-7 only. A curly apostrophe from a word processor silently
               halves what fits in a segment, which is how a one-segment
               sentence becomes two without anybody editing it. */
            expect(c.body, `${c.id} has a character outside GSM-7`).toMatch(/^[\x20-\x7E]+$/);
        }
    });

    it('promises no time, because only the driver knows one', () => {
        /* Every one of these ends by saying somebody will ring. A sentence
           that named an hour would be a promise made by a screen. */
        for (const c of CANNED) {
            expect(c.body, `${c.id} quotes a clock time`).not.toMatch(/\d\s*(am|pm|o'clock)/i);
            expect(c.body.toLowerCase()).toContain('call');
        }
    });

    it('has ids that are unique, since the id is what the wire carries', () => {
        expect(new Set(CANNED.map((c) => c.id)).size).toBe(CANNED.length);
    });
});

describe('sending one', () => {
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };

    /** A texter that records instead of calling Twilio. */
    const fakeTexter = (outcome = () => ({ kind: 'sent', providerId: 'SMREPLY1' })) => {
        const sent = [];
        return {
            sent,
            available: true,
            reason: null,
            async send(text) {
                /* The real one checks before the wire; so does this, or a
                   test would pass on a body the real texter would refuse. */
                assertMinimal(text.body);
                sent.push(text);
                return outcome(text);
            },
        };
    };

    const canned = (id) => CANNED.find((c) => c.id === id);
    const send = (texter, over = {}) => sendCannedReply(client, texter, quiet, {
        projectId, orderId, phone: '2105559876', canned: canned('still_coming'), now: new Date(), ...over,
    });

    beforeEach(async () => {
        await client.execute('DELETE FROM patient_messages');
        await client.execute('DELETE FROM patient_optouts');
    });

    it('sends the exact words and records them where the audit can see them', async () => {
        const texter = fakeTexter();
        const res = await send(texter);

        expect(res.kind).toBe('sent');
        expect(texter.sent).toHaveLength(1);
        expect(texter.sent[0].body).toBe(canned('still_coming').body);
        /* E.164 on the wire, ten digits in the table, as everywhere else. */
        expect(texter.sent[0].to).toBe('+12105559876');

        const [row] = await rows('SELECT * FROM patient_messages WHERE id = ?', [res.messageId]);
        expect(row.kind).toBe('reply');
        expect(row.body).toBe(canned('still_coming').body);
        expect(row.provider_id).toBe('SMREPLY1');
        expect(row.failed_reason).toBe('');
    });

    it('writes sent_at on the way in, so the sweep can never pick it up', async () => {
        /* THE WHOLE REASON THIS IS NOT QUEUED. sendQueued leaves a failed
           row with sent_at null and retries it every 120 seconds with no
           attempt cap and no age limit. A reply that failed tonight would
           otherwise reach a patient days later, answering a question they
           no longer have. */
        const angry = fakeTexter(() => ({ kind: 'failed', message: 'Twilio refused it: 500' }));
        const res = await send(angry);

        expect(res.kind).toBe('refused');
        const [row] = await rows("SELECT sent_at, failed_reason FROM patient_messages WHERE kind = 'reply'");
        expect(row.sent_at).not.toBeNull();
        expect(String(row.failed_reason)).toContain('Twilio refused it');

        /* And the query the sweep actually runs finds nothing. */
        const waiting = await rows('SELECT id FROM patient_messages WHERE sent_at IS NULL');
        expect(waiting).toHaveLength(0);
    });

    it('can answer the same delivery twice, which the unique index used to forbid', async () => {
        /* patient_messages_once is (order_id, kind) and exists to stop a
           two-minute sweep texting somebody all morning. A patient who
           writes twice must be answerable twice, so 0072 made it partial.
           Without that change the second insert is refused by the table. */
        const texter = fakeTexter();
        expect((await send(texter)).kind).toBe('sent');
        expect((await send(texter, { canned: canned('on_the_way') })).kind).toBe('sent');
        expect(await rows("SELECT id FROM patient_messages WHERE kind = 'reply'")).toHaveLength(2);
    });

    it('still lets the sweep keep its one-per-delivery guarantee', async () => {
        /* The other half of the same change: the guarantee had to survive
           for the six kinds that earned it. */
        const args = [projectId, orderId, '2105559876', 'delivery_today', 'x', new Date().toISOString()];
        const sql = `INSERT INTO patient_messages (project_id, order_id, phone, kind, body, created_at)
                     VALUES (?, ?, ?, ?, ?, ?)`;
        await client.execute({ sql, args });
        await expect(client.execute({ sql, args })).rejects.toThrow();
    });

    it('refuses a number that has opted out, before Twilio is asked', async () => {
        await client.execute({
            sql: "INSERT INTO patient_optouts (phone, reason, created_at) VALUES (?, 'replied_stop', ?)",
            args: ['2105559876', new Date().toISOString()],
        });
        const texter = fakeTexter();
        const res = await send(texter);

        expect(res.kind).toBe('refused');
        expect(res.status).toBe(409);
        /* NOT ASKED AT ALL. Learning this from Twilio's 21610 would mean
           one refusal per attempt forever, and this is the one path in the
           system a person triggers by hand. */
        expect(texter.sent).toHaveLength(0);
        expect(await rows("SELECT id FROM patient_messages WHERE kind = 'reply'")).toHaveLength(0);
    });

    it('records a carrier opt-out permanently the first time it is told', async () => {
        const texter = fakeTexter(() => ({ kind: 'opted_out' }));
        expect((await send(texter)).kind).toBe('refused');
        expect(await rows('SELECT phone FROM patient_optouts')).toHaveLength(1);
    });

    it('refuses rather than queueing when texting is not configured', async () => {
        const off = { available: false, reason: 'Patient texting is not enabled on this server.', async send() { throw new Error('must not be called'); } };
        const res = await send(off);
        expect(res.kind).toBe('refused');
        expect(res.status).toBe(503);
        expect(await rows("SELECT id FROM patient_messages WHERE kind = 'reply'")).toHaveLength(0);
    });

    it('never logs the body or the number', async () => {
        const lines = [];
        const noisy = {
            info(event, detail) { lines.push(JSON.stringify([event, detail])); },
            warn(event, detail) { lines.push(JSON.stringify([event, detail])); },
            error() {}, debug() {},
        };
        await sendCannedReply(client, fakeTexter(), noisy, {
            projectId, orderId, phone: '2105559876', canned: canned('still_coming'), now: new Date(),
        });
        const all = lines.join('\n');
        expect(all).not.toContain('2105559876');
        expect(all).not.toContain('still coming today');
    });
});

describe('answering from the screen', () => {
    const REPLY_OFF = { patientSms: { replies: false } };
    const REPLY_ON = { patientSms: { replies: true } };

    afterAll(async () => { await admin.patch('/api/projects/uh/settings').send(REPLY_OFF); });

    it('is off until somebody turns it on, and says so rather than 500ing', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_OFF);
        const id = await reply();
        const res = await admin.post(`${REPLIES}/${id}/reply`).send({ reply: 'still_coming' });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/switched off/i);
    });

    it('tells the screen whether the buttons should be there at all', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_OFF);
        await reply();
        expect((await admin.get(REPLIES)).body.repliesEnabled).toBe(false);
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        expect((await admin.get(REPLIES)).body.repliesEnabled).toBe(true);
    });

    it('serves the wordings with the list, so the client holds no copy', async () => {
        await reply();
        const body = (await admin.get(REPLIES)).body;
        expect(body.canned.length).toBeGreaterThan(0);
        expect(body.canned.map((c) => c.id)).toEqual(CANNED.map((c) => c.id));
        /* The whole sentence, not just the label: the confirmation step
           shows the patient's words-to-be and cannot invent them. */
        expect(body.canned[0].body).toBe(CANNED[0].body);
    });

    it('refuses a wording that is not one of ours', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        const id = await reply();

        /* THE POINT OF THE WHOLE DESIGN, asserted directly. A caller cannot
           reach the texter with words of their own, so assertMinimal never
           has to be the thing that saves us. */
        const made = await admin.post(`${REPLIES}/${id}/reply`)
            .send({ reply: 'Your Eliquis is on the truck' });
        expect(made.status).toBe(400);

        const sent = await rows("SELECT body FROM patient_messages WHERE kind = 'reply'");
        expect(JSON.stringify(sent)).not.toContain('Eliquis');
    });

    it('will not answer a reply it cannot place against a delivery', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        /* The ones most likely to need a human, and the ones every canned
           sentence would lie to: each asserts something about a delivery
           and we do not know which one they mean. */
        const id = await reply({ order_id: null, project_id: null, phone: '2105550000' });
        const res = await admin.post(`${REPLIES}/${id}/reply`).send({ reply: 'still_coming' });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/ring them/i);
    });

    it('refuses a pharmacy, like everything else on this screen', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        const id = await reply();
        const counter = await agentFor('reply.pharmacist', 'client-pass-7');
        expect((await counter.post(`${REPLIES}/${id}/reply`).send({ reply: 'still_coming' })).status).toBe(403);
    });

    it('is a 404 for an id this project does not have', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        expect((await admin.post(`${REPLIES}/999999/reply`).send({ reply: 'still_coming' })).status).toBe(404);
    });

    it('reports the carrier refusing it rather than claiming it went', async () => {
        /* On the day this was written the campaign was refusing 97% of
           outbound traffic. A dispatcher who is told "sent" and was not is
           worse off than one who is told nothing: they mark it done. */
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        const id = await reply();
        const res = await admin.post(`${REPLIES}/${id}/reply`).send({ reply: 'still_coming' });
        /* No Twilio in the test environment, so the refusal is 503 from the
           unavailable texter -- the point is that it is not a 200. */
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.body.error).toBeTruthy();

        const [row] = await rows('SELECT handled_at FROM patient_replies WHERE id = ?', [id]);
        /* AND IT IS NOT MARKED DEALT WITH. Answering clears the card; a
           failed answer must leave it on the screen. */
        expect(row.handled_at).toBeNull();
    });

    it('audits the attempt even when the carrier refused it', async () => {
        await admin.patch('/api/projects/uh/settings').send(REPLY_ON);
        const id = await reply();
        await admin.post(`${REPLIES}/${id}/reply`).send({ reply: 'still_coming' });
        const audit = await rows(
            "SELECT action, detail FROM audit_events WHERE action = 'patient.reply.send_failed' AND entity_id = ?",
            [String(id)],
        );
        expect(audit).toHaveLength(1);
        /* The id of the sentence, never the sentence and never the number. */
        expect(JSON.stringify(audit[0])).toContain('still_coming');
        expect(JSON.stringify(audit[0])).not.toContain('2105559876');
    });
});
