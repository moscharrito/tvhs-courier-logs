/* The screen that shows what we texted patients.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE BUG THIS FILE IS MOSTLY ABOUT IS THE DAY BOUNDARY.
 *
 * The command-line audit groups sends with substr(sent_at, 1, 10), which is
 * UTC and perfectly adequate for a coarse history. A screen whose entire
 * purpose is the word "today" cannot do that. San Antonio is six hours
 * behind UTC, so every text sent after six in the evening local time
 * already carries tomorrow's UTC date -- and an evening round would land on
 * a page the dispatcher has not opened yet, under a heading that says
 * today, having apparently sent nothing.
 *
 * It would also be invisible in development, where the machine and the
 * database agree, and invisible in a morning demo, and wrong only in the
 * evening on a real contract.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE OTHER TWO.
 *
 * A FAILURE MUST NOT READ AS A SUCCESS. Twilio accepting a message sets
 * sent_at; the carrier refusing it later sets provider_error and leaves
 * sent_at where it is. A row can therefore be both at once, and whichever
 * of the two the code checks first is what the page says. Checking "sent"
 * first prints the reassuring half of a contradiction.
 *
 * THE TOTALS MUST NOT COME FROM THE LIST. The list is capped and may be
 * narrowed to problems; the summary is the whole day either way. A summary
 * added up from the rows on screen would under-report on exactly the days
 * anybody looks at it.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';
const TEXTS = `${UH}/patient-texts`;

let srv;
let client;
let admin;
let projectId;
let siteId;
/** Several, because patient_messages is unique on (order_id, kind). */
const orderIds = [];

const rows = async (sql, args = []) => (await client.execute({ sql, args })).rows;

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60 * 1000;

/** A queued or sent message, as the sender would have written it. */
async function text(over = {}) {
    const o = {
        order_id: orderIds[0],
        phone: '2105550111',
        kind: 'delivery_today',
        body: 'Izy Global has a delivery for you today.',
        created_at: ago(2 * HOUR),
        sent_at: ago(2 * HOUR),
        provider_id: `SM${Math.random().toString(36).slice(2, 10)}`,
        failed_reason: '',
        provider_status: 'delivered',
        provider_error: '',
        delivered_at: ago(2 * HOUR),
        ...over,
    };
    await client.execute({
        sql: `INSERT INTO patient_messages
                (project_id, order_id, phone, kind, body, created_at, sent_at,
                 provider_id, failed_reason, provider_status, provider_error, delivered_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [projectId, o.order_id, o.phone, o.kind, o.body, o.created_at, o.sent_at,
            o.provider_id, o.failed_reason, o.provider_status, o.provider_error, o.delivered_at],
    });
    const [row] = await rows('SELECT id FROM patient_messages WHERE provider_id = ?', [o.provider_id]);
    return Number(row.id);
}

beforeAll(async () => {
    srv = await startServer();
    client = srv.core.client;
    admin = await srv.login('admin');
    projectId = Number((await rows("SELECT id FROM projects WHERE code = 'uh'"))[0].id);

    const site = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'discharge');
    siteId = site.id;
    for (const [i, who] of ['Wendell Fairbrass', 'Nerissa Peverell', 'Bo Courier'].entries()) {
        const made = await admin.post(`${UH}/orders`).send({
            siteId, serviceType: 'stat', recipientName: who,
            addressLine: `${3177 + i} Rehearsal Way`, zip: '78215',
            description: 'Oral solids', quantity: 1, externalRef: `RX-TEXTS-${i}`,
        });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        orderIds.push(made.body.id);
    }

    /* A counter, to prove it is refused rather than merely shown nothing. */
    await admin.post('/api/users').send({
        username: 'texts.pharmacist', name: 'Counter Staff', password: 'client-pass-7', role: 'staff',
    });
    await admin.put('/api/users/texts.pharmacist/memberships/uh').send({
        role: 'pharmacy', settings: { siteIds: [siteId] },
    });
});
afterAll(async () => { await srv.stop(); });

beforeEach(async () => { await client.execute('DELETE FROM patient_messages'); });

const agentFor = async (username, password) => {
    const a = srv.agent();
    await a.post('/api/login').send({ username, password });
    return a;
};

describe('who may read what we texted a patient', () => {
    it('refuses a pharmacy, because the page is a day of patient phone numbers', async () => {
        await text();
        const counter = await agentFor('texts.pharmacist', 'client-pass-7');
        const res = await counter.get(TEXTS);
        expect(res.status).toBe(403);
        /* Not merely an empty list: no number may be reachable at all. */
        expect(JSON.stringify(res.body)).not.toContain('2105550111');
    });

    it('gives it to dispatch', async () => {
        await text();
        const res = await admin.get(TEXTS);
        expect(res.status).toBe(200);
        expect(res.body.texts).toHaveLength(1);
        expect(res.body.texts[0].phone).toBe('2105550111');
    });

    it('records the read in the audit log without the numbers it just handed over', async () => {
        await text();
        await admin.get(TEXTS);
        const [entry] = await rows(
            "SELECT action, detail FROM audit_events WHERE action = 'patient.texts.read' ORDER BY id DESC LIMIT 1",
        );
        expect(entry).toBeTruthy();
        /* The count, never the recipients. The audit log is exported. */
        expect(String(entry.detail)).not.toContain('2105550111');
        expect(JSON.parse(String(entry.detail)).total).toBe(1);
    });
});

describe('which day a text belongs to', () => {
    /* THE HEART OF THE FILE. America/Chicago, so 19:30 local on the 14th is
       01:30 UTC on the 15th -- a timestamp whose own first ten characters
       name the wrong day. */
    const LOCAL_DAY = '2026-11-14';
    const EVENING_UTC = '2026-11-15T01:30:00.000Z';

    it('files an evening send under the local day, not the UTC one it is stamped with', async () => {
        await text({ created_at: EVENING_UTC, sent_at: EVENING_UTC, delivered_at: EVENING_UTC });

        const mine = await admin.get(`${TEXTS}?day=${LOCAL_DAY}`);
        expect(mine.status).toBe(200);
        expect(mine.body.summary.total).toBe(1);

        /* And it must not ALSO appear on the next day, which is the other
           half of the same mistake and would double every evening. */
        const after = await admin.get(`${TEXTS}?day=2026-11-15`);
        expect(after.body.summary.total).toBe(0);
    });

    it('files one still waiting under the day it was queued, which is the only date it has', async () => {
        await text({
            created_at: EVENING_UTC, sent_at: null, delivered_at: null,
            provider_status: '', provider_id: 'SMWAIT1',
        });
        const res = await admin.get(`${TEXTS}?day=${LOCAL_DAY}`);
        expect(res.body.summary.waiting).toBe(1);
        expect(res.body.texts[0].outcome).toBe('waiting');
    });

    it('keeps a row queued on one day and sent the next on the day it went out', async () => {
        await text({
            created_at: '2026-11-14T15:00:00.000Z',
            sent_at: '2026-11-16T15:00:00.000Z',
            delivered_at: '2026-11-16T15:00:00.000Z',
        });
        expect((await admin.get(`${TEXTS}?day=2026-11-14`)).body.summary.total).toBe(0);
        expect((await admin.get(`${TEXTS}?day=2026-11-16`)).body.summary.total).toBe(1);
    });

    it('defaults to today when no day is asked for', async () => {
        await text();
        const res = await admin.get(TEXTS);
        expect(res.body.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(res.body.summary.total).toBe(1);
    });
});

describe('what became of each one', () => {
    it('calls a message the carrier refused failed, although Twilio accepted it', async () => {
        /* BOTH AT ONCE, which is the real shape of an undelivered message:
           sent_at set because the API took it, provider_error set because
           the handset never got it. "sent" is the reassuring half. */
        await text({
            provider_status: 'undelivered',
            provider_error: 'Unreachable destination handset',
            delivered_at: null,
        });
        const res = await admin.get(TEXTS);
        expect(res.body.texts[0].outcome).toBe('failed');
        expect(res.body.texts[0].problem).toBe('Unreachable destination handset');
        expect(res.body.summary.failed).toBe(1);
        expect(res.body.summary.sent).toBe(0);
    });

    it('separates a receipt from a mere acceptance', async () => {
        await text({ delivered_at: null, provider_status: 'sent' });
        await text({ order_id: orderIds[1], provider_id: 'SMDONE1' });
        const res = await admin.get(TEXTS);
        expect(res.body.summary.sent).toBe(1);
        expect(res.body.summary.delivered).toBe(1);
    });

    it('counts people rather than listing them, and a text is not a person', async () => {
        /* One patient, two deliveries, two texts. The day sent two
           messages to one person and the summary must say both. */
        await text({ order_id: orderIds[0], provider_id: 'SMP1' });
        await text({ order_id: orderIds[1], provider_id: 'SMP2' });
        const res = await admin.get(TEXTS);
        expect(res.body.summary.total).toBe(2);
        expect(res.body.summary.people).toBe(1);
    });
});

describe('narrowing to the problems', () => {
    it('leaves the summary counting the whole day, so the totals do not lie', async () => {
        await text({ provider_id: 'SMOK1' });
        await text({
            order_id: orderIds[1], provider_id: 'SMBAD1',
            provider_status: 'undelivered', provider_error: 'Unknown number', delivered_at: null,
        });

        const res = await admin.get(`${TEXTS}?only=problems`);
        expect(res.body.texts).toHaveLength(1);
        expect(res.body.onlyProblems).toBe(true);
        /* The list is one row. The day is two, and says so. */
        expect(res.body.summary.total).toBe(2);
        expect(res.body.summary.failed).toBe(1);
    });

    it('does not call this morning\'s queue a problem while it is still draining', async () => {
        /* Queued a minute ago and not yet sent is the normal state of a
           row for the couple of minutes before the sweep picks it up.
           Flagging it would make a healthy morning look broken. */
        await text({
            created_at: ago(60 * 1000), sent_at: null, delivered_at: null,
            provider_status: '', provider_id: 'SMFRESH',
        });
        const res = await admin.get(`${TEXTS}?only=problems`);
        expect(res.body.texts).toHaveLength(0);
        expect(res.body.summary.waiting).toBe(1);
    });

    it('does flag one that has sat unsent for hours', async () => {
        await text({
            created_at: ago(5 * HOUR), sent_at: null, delivered_at: null,
            provider_status: '', provider_id: 'SMSTUCK',
        });
        const res = await admin.get(`${TEXTS}?only=problems`);
        expect(res.body.texts).toHaveLength(1);
        expect(res.body.texts[0].outcome).toBe('waiting');
    });
});

describe('narrowing a day, a week, or one counter', () => {
    /* This screen answered exactly one question -- "what went out today" --
       with every row of it at once. A day here is around 450 texts. */

    it('pages, while the summary still describes the whole span', async () => {
        /* A DIFFERENT KIND EACH TIME. patient_messages_once is unique on
           (order_id, kind), so five rows need five distinct pairs -- one
           delivery cannot be told the same thing twice, which is the point
           of that index. */
        const kinds = ['delivery_today', 'picked_up', 'arrived', 'delivered', 'attempted'];
        for (const [i, kind] of kinds.entries()) {
            await text({ kind, phone: `21055501${10 + i}` });
        }

        const first = await admin.get(`${UH}/patient-texts?limit=2`);
        expect(first.status).toBe(200);
        expect(first.body.texts).toHaveLength(2);
        expect(first.body.total).toBe(5);
        expect(first.body.offset).toBe(0);
        /* THE TILES ARE NOT THE PAGE. A summary counting the fifty rows on
           screen would quietly answer a different question from the one
           the screen is for. */
        expect(first.body.summary.total).toBe(5);

        const second = await admin.get(`${UH}/patient-texts?limit=2&offset=2`);
        expect(second.body.texts).toHaveLength(2);
        expect(second.body.summary.total).toBe(5);

        const seen = new Set(first.body.texts.map((t) => t.id));
        for (const t of second.body.texts) expect(seen.has(t.id)).toBe(false);
    });

    it('caps a page asked for in bad faith', async () => {
        await text();
        const res = await admin.get(`${UH}/patient-texts?limit=100000`);
        expect(res.body.limit).toBeLessThanOrEqual(500);
    });

    it('widens from one day to a span', async () => {
        /* Three days apart, so the default single-day view holds one and
           the span holds all three. */
        await text({ order_id: orderIds[0], created_at: ago(2 * HOUR), sent_at: ago(2 * HOUR) });
        await text({
            order_id: orderIds[1], phone: '2105550222',
            created_at: ago(48 * HOUR), sent_at: ago(48 * HOUR),
        });
        await text({
            order_id: orderIds[2], phone: '2105550333',
            created_at: ago(72 * HOUR), sent_at: ago(72 * HOUR),
        });

        const today = await admin.get(`${UH}/patient-texts`);
        expect(today.body.total).toBe(1);

        const day = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 10);
        const span = await admin.get(
            `${UH}/patient-texts?from=${day(96 * HOUR)}&to=${day(0)}`,
        );
        expect(span.body.total).toBe(3);
        expect(span.body.summary.total).toBe(3);
    });

    it('narrows to one pharmacy, summary and all', async () => {
        const other = (await admin.get(`${UH}/sites`)).body.find((x) => x.code !== 'discharge');
        const made = await admin.post(`${UH}/orders`).send({
            siteId: other.id, serviceType: 'stat', recipientName: 'Tamsin Bellwright',
            addressLine: '3180 Rehearsal Way', zip: '78215',
            description: 'Oral solids', quantity: 1, externalRef: 'RX-TEXTS-OTHER',
        });
        expect(made.status, JSON.stringify(made.body)).toBe(201);

        await text({ order_id: orderIds[0], phone: '2105550444' });
        await text({ order_id: made.body.id, phone: '2105550555' });

        expect((await admin.get(`${UH}/patient-texts`)).body.total).toBe(2);

        const narrowed = await admin.get(`${UH}/patient-texts?siteId=${other.id}`);
        expect(narrowed.body.total).toBe(1);
        expect(narrowed.body.siteId).toBe(other.id);
        /* THE TILES MOVE WITH THE TABLE. A summary describing the whole day
           above a table showing one counter is the kind of disagreement
           nobody reports and everybody stops trusting. */
        expect(narrowed.body.summary.total).toBe(1);
        expect(narrowed.body.texts[0].phone).toContain('555');
    });

    it('offers the counters it has texted for, for the picker', async () => {
        await text();
        const res = await admin.get(`${UH}/patient-texts`);
        expect(res.body.pharmacies.length).toBeGreaterThan(0);
        for (const ph of res.body.pharmacies) {
            expect(typeof ph.id).toBe('number');
            expect(typeof ph.name).toBe('string');
        }
    });
});

describe('the stages', () => {
    it('groups by stage and shows one real example of each', async () => {
        await text({ kind: 'delivery_today', body: 'A delivery is coming today.', provider_id: 'SMK1' });
        await text({
            order_id: orderIds[0], kind: 'delivered',
            body: 'Your delivery has arrived.', provider_id: 'SMK2',
        });
        const res = await admin.get(TEXTS);
        const byKind = Object.fromEntries(res.body.byKind.map((k) => [k.kind, k]));
        expect(byKind['delivery_today'].count).toBe(1);
        expect(byKind['delivered'].sample).toBe('Your delivery has arrived.');
    });

    it('sends the exact words of each row, because two patients at one stage were told different things', async () => {
        await text({ body: 'Driver A is on the way.', provider_id: 'SMB1' });
        await text({ order_id: orderIds[1], body: 'Driver B is on the way.', provider_id: 'SMB2' });
        const res = await admin.get(TEXTS);
        const said = res.body.texts.map((t) => t.body).sort();
        expect(said).toEqual(['Driver A is on the way.', 'Driver B is on the way.']);
    });
});
