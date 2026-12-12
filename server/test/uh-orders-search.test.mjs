/* Finding an order: by the courier who has it, and by who it is for.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE COURIER BOX RETURNED NOTHING AND LOOKED LIKE AN ANSWER.
 *
 * Reported on 10 November: "the search input boxes don't produce what's on
 * the list". The list prints a courier's NAME -- "Rosa Delacroix", resolved
 * through people.ts because the column only holds a username -- and the box
 * under it matched `assigned_to_username = ?`, exactly and case sensitively.
 * So the one thing a dispatcher can actually read off the row was the one
 * thing the filter could not accept, and an empty table is indistinguishable
 * from a courier with nothing on.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * AND A PATIENT'S NAME, WHICH MAY NOT BE IN A URL.
 *
 * Dispatch take calls from patients who give a name and not a prescription
 * number, so the filter is wanted. The reason the screen refused it is still
 * true and is still printed on the screen: a GET puts its filters in the
 * address bar, and an address reaches browser history, the referrer sent to
 * anything the page loads, proxies and access logs. Nothing about wanting
 * the feature makes a name safe to put there.
 *
 * So it arrives in a body and only in a body. The last two tests in this
 * file are that fence: a ?recipientName= on the GET does nothing at all, and
 * the audit trail records that the filter was used without recording whom it
 * was used on.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';

const ORDERS = '/api/projects/uh/uh/orders';
const RUNS = '/api/projects/uh/uh/runs';

let srv, admin, siteId;

/* Invented people. The courier's name differs from their username in both
   case and shape, which is the whole point of the first group. */
const COURIER = { username: 'rosa', name: 'Rosa Delacroix' };
const OTHER = { username: 'tobias', name: 'Tobias Marchetti' };

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    siteId = (await admin.get('/api/projects/uh/uh/sites')).body.find((s) => s.code === 'discharge').id;

    for (const who of [COURIER, OTHER]) {
        await admin.post('/api/users').send({
            username: who.username, name: who.name, password: 'courier-pass-123', role: 'driver',
        });
        await admin.put(`/api/users/${who.username}/memberships/uh`).send({ role: 'courier', settings: {} });
    }

    let seq = 0;
    const make = async (recipientName, assignTo) => {
        seq += 1;
        const created = await admin.post(ORDERS).send({
            siteId, serviceType: 'stat', externalRef: `RX-FIND-${seq}`,
            recipientName, addressLine: `${seq} Example Street`, zip: '78229',
            description: 'Prescription', quantity: 1, signatureRequired: false,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const order = created.body;
        if (assignTo) {
            const run = await admin.post(RUNS).send({
                courierUsername: assignTo, label: `Run ${seq}`, orderIds: [order.id],
            });
            expect(run.status, JSON.stringify(run.body)).toBe(201);
        }
        return order.id;
    };

    await make('Dorothy Ashby', COURIER.username);
    await make('Alice Coltrane', COURIER.username);
    await make('Dorothy Donegan', OTHER.username);
    await make('Mary Lou Williams', null);
});
afterAll(async () => { await srv.stop(); });

const idsOf = (body) => body.orders.map((o) => o.recipientName).sort();

describe('the Courier box, filtering a list that prints names', () => {
    it('still takes the username exactly, as it always did', async () => {
        const res = await admin.get(`${ORDERS}?assignedTo=rosa`);
        expect(res.status).toBe(200);
        expect(idsOf(res.body)).toEqual(['Alice Coltrane', 'Dorothy Ashby']);
    });

    /* ── THE REPORTED FAULT. This is what a dispatcher types, because it is
     * what the row beside the box says. */
    it('takes the name printed on the row', async () => {
        const res = await admin.get(`${ORDERS}?assignedTo=${encodeURIComponent('Rosa Delacroix')}`);
        expect(idsOf(res.body)).toEqual(['Alice Coltrane', 'Dorothy Ashby']);
    });

    it('takes part of a name, and does not care about case', async () => {
        for (const typed of ['rosa delacroix', 'Delacroix', 'ROSA', 'Delac']) {
            const res = await admin.get(`${ORDERS}?assignedTo=${encodeURIComponent(typed)}`);
            expect(idsOf(res.body), `typed: ${typed}`).toEqual(['Alice Coltrane', 'Dorothy Ashby']);
        }
    });

    /* ── AN EXACT USERNAME STILL MEANS THAT ONE ACCOUNT. Otherwise a
     * username that happens to be a substring of somebody else's name would
     * quietly widen a filter somebody used to settle a pay query. */
    it('prefers an exact username over anybody it is a substring of', async () => {
        await admin.post('/api/users').send({
            username: 'mar', name: 'Mar Okonkwo', password: 'courier-pass-123', role: 'driver',
        });
        await admin.put('/api/users/mar/memberships/uh').send({ role: 'courier', settings: {} });

        const res = await admin.get(`${ORDERS}?assignedTo=mar`);
        /* 'mar' is also inside 'Mary Lou Williams', but that is a recipient
           and not a courier, and inside no courier's name here. The point is
           that the exact account wins and the query does not fall through to
           the substring branch at all. */
        expect(res.status).toBe(200);
        expect(res.body.orders).toEqual([]);
    });

    /* ── NOBODY MATCHING IS NOT NO FILTER, which is the dangerous failure:
     * a mistyped courier returning all 2962 orders reads as an answer. */
    it('returns nothing for a courier who does not exist', async () => {
        const res = await admin.get(`${ORDERS}?assignedTo=${encodeURIComponent('Nobody At All')}`);
        expect(res.status).toBe(200);
        expect(res.body.orders).toEqual([]);
        expect(res.body.total).toBe(0);
    });

    /* ── A TWO LETTER PREFIX, WHICH IS WHAT SOMEBODY ACTUALLY TYPES ─────
     * Reported from production as "Courier produced nothing" with `Mo` in
     * the box. The cause there was a forgotten name search ANDed with it,
     * but the matcher itself is what got blamed, so it is pinned here: a
     * short prefix of a name finds that courier and nothing else is needed
     * alongside it. */
    it('finds a courier from the first two letters of their name', async () => {
        await admin.post('/api/users').send({
            username: 'tdomingo', name: 'Mona Okafor', password: 'courier-pass-123', role: 'driver',
        });
        await admin.put('/api/users/tdomingo/memberships/uh').send({ role: 'courier', settings: {} });

        const created = await admin.post(ORDERS).send({
            siteId, serviceType: 'stat', externalRef: 'RX-FIND-MO',
            recipientName: 'Nina Simone', addressLine: '9 Example Street', zip: '78229',
            description: 'Prescription', quantity: 1, signatureRequired: false,
        });
        await admin.post(RUNS).send({
            courierUsername: 'tdomingo', label: 'Run Mo', orderIds: [created.body.id],
        });

        /* The name begins with it; the username does not contain it at all,
           so this can only pass through the name branch. */
        const res = await admin.get(`${ORDERS}?assignedTo=Mo`);
        expect(res.status).toBe(200);
        expect(idsOf(res.body)).toEqual(['Nina Simone']);
    });

    /* ── WHICH KIND OF EMPTY ──────────────────────────────────────────
     *
     * An empty table answers two different questions and the screen could
     * not tell them apart: nobody is called that, or somebody is and has
     * nothing on. The first is a typo, the second is an answer, and reading
     * one as the other is what made this filter look broken three times
     * over. So the resolution comes back with the page. */
    it('says it matched nobody, so an empty table is not a mystery', async () => {
        const res = await admin.get(`${ORDERS}?assignedTo=${encodeURIComponent('Nobody At All')}`);
        expect(res.body.orders).toEqual([]);
        expect(res.body.courierMatch.typed).toBe('Nobody At All');
        expect(res.body.courierMatch.matched).toEqual([]);
    });

    it('names who it matched when they simply have nothing on', async () => {
        await admin.post('/api/users').send({
            username: 'idle.courier', name: 'Idle Courier', password: 'courier-pass-123', role: 'driver',
        });
        await admin.put('/api/users/idle.courier/memberships/uh').send({ role: 'courier', settings: {} });

        const res = await admin.get(`${ORDERS}?assignedTo=${encodeURIComponent('Idle Courier')}`);
        expect(res.body.orders).toEqual([]);
        /* The NAME, because that is what the screen says back -- a username
           is a thing a dispatcher has to decode. */
        expect(res.body.courierMatch.matched).toEqual([{ username: 'idle.courier', name: 'Idle Courier' }]);
    });

    it('carries no resolution when the box was not used', async () => {
        const res = await admin.get(ORDERS);
        expect(res.body.courierMatch).toBeUndefined();
    });

    it('still understands unassigned', async () => {
        const res = await admin.get(`${ORDERS}?assignedTo=unassigned`);
        expect(idsOf(res.body)).toEqual(['Mary Lou Williams']);
    });
});

describe('searching by a patient name, through a body', () => {
    it('finds the orders for that person', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({ recipientName: 'Dorothy' });
        expect(res.status).toBe(200);
        expect(idsOf(res.body)).toEqual(['Dorothy Ashby', 'Dorothy Donegan']);
    });

    it('does not care about case, and takes part of a name', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({ recipientName: 'coltrane' });
        expect(idsOf(res.body)).toEqual(['Alice Coltrane']);
    });

    /* A wildcard typed by a person is a literal, not a pattern: somebody
       searching for "100%" is searching for that, and an unescaped _ would
       match any character at all. */
    it('treats a wildcard as a character somebody typed', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({ recipientName: '%' });
        expect(res.body.orders).toEqual([]);
    });

    it('combines with the other filters rather than replacing them', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({
            recipientName: 'Dorothy', assignedTo: 'Rosa Delacroix',
        });
        expect(idsOf(res.body)).toEqual(['Dorothy Ashby']);
    });

    /* ── THE HEADER CANNOT DISAGREE WITH THE TABLE. The summary route is a
     * GET and cannot be told the name, so the counts ride with the page. */
    it('returns the counts for the same set it returned', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({ recipientName: 'Dorothy' });
        expect(res.body.summary.total).toBe(2);
        expect(res.body.total).toBe(2);
    });

    /* ── AND THE FENCE ───────────────────────────────────────────────────── */

    it('ignores a patient name on the query string entirely', async () => {
        /* Not an error, not a filtered list: the parameter simply does not
           exist on the GET, so this is every order. If this ever starts
           filtering, a name can be put in a URL, and a URL goes to places
           nobody audits. */
        const all = await admin.get(ORDERS);
        const tried = await admin.get(`${ORDERS}?recipientName=Dorothy`);
        expect(tried.body.total).toBe(all.body.total);
        expect(tried.body.total).toBeGreaterThan(2);
    });

    it('records that the filter was used, never who it was used on', async () => {
        await admin.post(`${ORDERS}/search`).send({ recipientName: 'Dorothy' });
        const audit = await admin.get('/api/audit?action=order.list&limit=5');
        const text = JSON.stringify(audit.body);

        expect(text).toContain('recipientName');
        /* The term itself is a patient's name and is not written down. */
        expect(text).not.toContain('Dorothy');
    });
});

/* ───────────────────────────────── AND THE NUMBER THEY ARE RINGING FROM */

/**
 * The same box, taking a telephone number.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY A SECOND KEY AT ALL.
 *
 * A patient rings dispatch about a delivery. The ones who can give a
 * usable name were already served by the block above; the ones who cannot
 * -- a relative calling for them, a spelling we hold differently, a number
 * that rang in and said nothing -- leave the caller ID as the only key in
 * the room.
 *
 * THE FENCE IS THE SAME FENCE. A telephone number identifies a patient as
 * surely as their name does, so it is body-only for the same reason and
 * the audit records that the filter was used and never its value. The two
 * tests at the end of this block are that fence, and they are deliberately
 * the same two the name has.
 */
describe('the same box, taking a telephone number', () => {
    let both;
    beforeAll(async () => {
        let n = 0;
        const withPhone = async (recipientName, recipientPhone) => {
            n += 1;
            const created = await admin.post(ORDERS).send({
                siteId, serviceType: 'stat', externalRef: `RX-PHONE-${n}`,
                recipientName, recipientPhone,
                addressLine: `${n} Telephone Row`, zip: '78229',
                description: 'Prescription', quantity: 1, signatureRequired: false,
            });
            expect(created.status, JSON.stringify(created.body)).toBe(201);
            return created.body.id;
        };

        await withPhone('Nerissa Quillane', '210-555-0147');
        await withPhone('Bellwright Fennimore', '(210) 555-0183');
        /* THE CELL THAT HELD TWO NUMBERS. University Health's form has a
           Mobile and a Home box, and a spreadsheet cell carrying both is
           stored as twenty digits once the punctuation is stripped. An
           equality match can never find either half, which is the whole
           reason phone-match.ts has a second branch. */
        both = await withPhone('Tamsin Ridley', '210-555-0161 / 210-555-0194');
    });

    const named = (body) => body.orders.map((o) => o.recipientName).sort();

    it('finds the delivery from the whole number, however it was typed', async () => {
        for (const typed of ['2105550147', '210-555-0147', '(210) 555-0147', '+1 210 555 0147']) {
            const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: typed });
            expect(res.status, `${typed}: ${JSON.stringify(res.body)}`).toBe(200);
            expect(named(res.body), `typed as ${typed}`).toEqual(['Nerissa Quillane']);
        }
    });

    it('finds it from the last four, which is what a caller confirms', async () => {
        const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: '0183' });
        expect(res.status).toBe(200);
        expect(named(res.body)).toEqual(['Bellwright Fennimore']);
    });

    it('finds the patient whose record holds two numbers, on either of them', async () => {
        for (const typed of ['2105550161', '2105550194']) {
            const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: typed });
            expect(res.status).toBe(200);
            expect(named(res.body), `typed as ${typed}`).toEqual(['Tamsin Ridley']);
            expect(res.body.orders[0].id).toBe(both);
        }
    });

    it('does not answer with a number lying across the seam between two', async () => {
        /* '0161' and '2105' are adjacent in the stored twenty digits:
           ...5550161 2105550194... A substring match would find
           "01612105" in there and hand back somebody else's delivery.
           Ten digits are only a number when they start on a ten-digit
           boundary, which is the condition that makes the branch sound. */
        const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: '0161210555' });
        expect(res.status).toBe(200);
        expect(res.body.orders.map((o) => o.id)).not.toContain(both);
    });

    it('matches the end of a number and never the middle of one', async () => {
        /* A "contains" on four digits would match an area code and hand
           back half a pharmacy's day. The tail is what somebody reads out;
           the middle is not a thing anybody says. */
        const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: '5550' });
        expect(res.status).toBe(200);
        expect(named(res.body)).toEqual([]);
    });

    it('answers a number too short to ask with by matching nothing', async () => {
        /* NOT by dropping the filter, which would hand back the whole day
           under a heading saying a number was being matched -- and every
           row would look like an answer. The screen refuses to send one
           this short, so this is the backstop behind that. */
        const res = await admin.post(`${ORDERS}/search`).send({ recipientPhone: '55' });
        expect(res.status).toBe(200);
        expect(res.body.orders).toEqual([]);
        expect(res.body.total).toBe(0);
    });

    it('ignores a telephone number on the query string entirely', async () => {
        const all = await admin.get(ORDERS);
        const tried = await admin.get(`${ORDERS}?recipientPhone=2105550147`);
        expect(tried.body.total).toBe(all.body.total);
        expect(tried.body.total).toBeGreaterThan(2);
    });

    it('records that the filter was used, never the number it was used on', async () => {
        await admin.post(`${ORDERS}/search`).send({ recipientPhone: '2105550147' });
        const audit = await admin.get('/api/audit?action=order.list&limit=5');
        const text = JSON.stringify(audit.body);

        expect(text).toContain('recipientPhone');
        /* The number itself identifies a patient and is not written down. */
        expect(text).not.toContain('2105550147');
        expect(text).not.toContain('5550147');
    });
});
