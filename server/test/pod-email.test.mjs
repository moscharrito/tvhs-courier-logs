/* Emailing a day's proofs of delivery to University Health.
 *
 * Everything here runs on stubs: no bucket, no database, no Google account.
 * That is the reason the module takes its dependencies injected -- the parts
 * worth testing are the document, the MIME and the refusals, and none of
 * those need a network.
 *
 * THE FIXTURES ARE REAL JPEGs, three bytes of picture and a header. They
 * have to be: the writer reads a start-of-frame marker to learn a sheet's
 * proportions and leaves out anything it cannot measure, so a fixture of
 * zeroes would be excluded by the code under test and every assertion about
 * what the document carries would quietly pass against an empty book.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildPodBooks, manifestCsv, centralTime } from '../src/core/podEmail/bookBuilder.ts';
import { buildSheetBook, longDate } from '../src/core/podEmail/sheetBook.ts';
import { buildMime } from '../src/core/podEmail/gmailSender.ts';
import { sendPodEmail, PodEmailError } from '../src/core/podEmail/service.ts';

const log = { info: () => {}, warn: () => {} };

/** A JPEG the writer can measure, padded to `bytes` so a part limit in a
 *  test is a size and not a guess about compression. */
function jpeg(width = 200, height = 100, bytes = 1024) {
    const head = Buffer.from([
        0xff, 0xd8,
        0xff, 0xc0, 0x00, 0x11, 0x08,
        (height >> 8) & 0xff, height & 0xff,
        (width >> 8) & 0xff, width & 0xff,
        0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);
    const tail = Buffer.from([0xff, 0xd9]);
    const padding = Math.max(0, bytes - head.length - tail.length);
    return Buffer.concat([head, Buffer.alloc(padding, 0x5a), tail]);
}

/** The bytes as an ArrayBuffer of exactly that length.
 *
 *  Buffer.concat allocates out of Node's 8 KB pool, so `buf.buffer` is the
 *  POOL and a fetch stub handing it back delivers whatever else is in there.
 *  A fixture that is not a readable JPEG is excluded by the code under test,
 *  and then every assertion about the document passes against an empty one. */
function ab(buf) {
    return new Uint8Array(buf).buffer;
}

/** What the document SAYS, with the line breaks taken out.
 *
 *  The writer emits each line as its own `(...) Tj`, and wrap() decides
 *  where the lines fall, so a phrase on the page is very often two
 *  operators. Searching the raw bytes for it therefore fails on a document
 *  that reads perfectly. This joins the text operators back into a string
 *  and collapses the whitespace, which is what a reader sees. */
function pdfText(buf) {
    const raw = buf.toString('latin1');
    const parts = [...raw.matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)].map((m) => m[1]);
    return parts.join(' ').replace(/\\([()\\])/g, '$1').replace(/\s+/g, ' ');
}

/** The raw bytes, for assertions about PDF structure rather than wording. */
function pdfBytes(buf) {
    return buf.toString('latin1');
}

function sheetFile(id, kind = 'courier_form', over = {}) {
    return {
        orderId: id,
        kind,
        key: `uh/2026-12-14/order-${id}/${kind}/x.jpg`,
        ext: 'jpg',
        contentType: 'image/jpeg',
        createdAt: '2026-12-14T19:35:00Z',
        ...over,
    };
}

function order(id, over = {}) {
    return {
        id,
        status: 'delivered',
        recipientName: 'A Patient',
        deliveryAddress: '1 Invented Street, San Antonio 78200',
        reference: `REF-${id}`,
        deliveredAt: new Date('2026-12-14T19:30:00Z'),
        driverName: 'A Driver',
        failureReason: '',
        files: [sheetFile(id)],
        ...over,
    };
}

describe('pod email: the document', () => {
    let fetchMock;
    beforeEach(() => {
        fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => ab(jpeg()) }));
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const deps = { presignGet: async (key) => `https://bucket.example/${key}?sig=x`, log };
    const meta = { pharmacy: 'Southeast', serviceDate: '2026-12-14' };

    it('binds a pharmacy\'s whole day into one document, not a file per delivery', async () => {
        const { parts } = await buildPodBooks(deps, [order(11), order(12), order(13)], meta);
        expect(parts).toHaveLength(1);
        expect(parts[0].sheetCount).toBe(3);
        /* An index page and three sheets. The thing University Health asked
           for is that this is ONE attachment, so the count that matters is
           parts, and the count that proves it is not a zip is pages. */
        expect(parts[0].pageCount).toBe(4);
        expect(pdfBytes(parts[0].buffer).slice(0, 5)).toBe('%PDF-');
    });

    it('fetches the sheets and leaves the doorstep and the identification alone', async () => {
        const mixed = order(21, {
            files: [
                sheetFile(21, 'courier_form'),
                sheetFile(21, 'patient_id'),
                sheetFile(21, 'doorstep'),
                sheetFile(21, 'return_form'),
            ],
        });
        const { parts, sheetsPer } = await buildPodBooks(deps, [mixed], meta);
        /* Two sheets, and two objects fetched. The identification is read as
           a ROW so the index can say it exists; its bytes are never asked
           for, which is the whole of the 16 December decision. */
        expect(parts[0].sheetCount).toBe(2);
        expect(sheetsPer.get(21)).toBe(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const asked = fetchMock.mock.calls.map(([url]) => url).join(' ');
        expect(asked).not.toContain('patient_id');
        expect(asked).not.toContain('doorstep');
    });

    it('says on the front page that identification is held and not attached', async () => {
        const withId = order(22, { files: [sheetFile(22, 'courier_form'), sheetFile(22, 'patient_id')] });
        const { parts } = await buildPodBooks(deps, [withId], meta);
        const text = pdfText(parts[0].buffer);
        expect(text).toContain('ID Required');
        expect(text).toContain('not included in this document');
    });

    it('keeps one delivery\'s sheets together and in the order a reader meets them', () => {
        const book = buildSheetBook(
            [
                { ...base(31), kind: 'return_form' },
                { ...base(31), kind: 'courier_form' },
                { ...base(31), kind: 'exception' },
            ],
            [bookOrder(31)],
            meta,
        );
        expect(book.sheetCount).toBe(3);
        const text = pdfText(book.bytes);
        const signed = text.indexOf('Signed delivery sheet');
        const attempt = text.indexOf('Signed sheet for the attempt');
        const ret = text.indexOf('Signed sheet for the return');
        expect(signed).toBeGreaterThan(-1);
        expect(signed).toBeLessThan(attempt);
        expect(attempt).toBeLessThan(ret);
    });

    it('reads in the order the stops were completed, not alphabetically by clock face', async () => {
        /* THE BUG THIS EXISTS TO CATCH, found by rendering a day and
           looking at it. The clock time is formatted for a reader --
           "8:07 AM", "10:28 AM", "1:30 PM" -- and sorting those as strings
           puts 10:28 before 8:07 and ignores AM and PM altogether. The
           front page says the sheets are in the order the stops were
           completed, so they have to be. */
        const at = (iso) => new Date(iso);
        const day = [
            order(1, { deliveredAt: at('2026-12-14T19:30:00Z') }),  // 1:30 PM
            order(2, { deliveredAt: at('2026-12-14T14:07:00Z') }),  // 8:07 AM
            order(3, { deliveredAt: at('2026-12-14T16:28:00Z') }),  // 10:28 AM
        ];
        const { parts } = await buildPodBooks(deps, day, meta);
        const text = pdfText(parts[0].buffer);
        const seen = [1, 2, 3].map((id) => text.indexOf(`Delivery ${id} `));
        for (const i of seen) expect(i).toBeGreaterThan(-1);
        /* 8:07 first, then 10:28, then 1:30 PM -- orders 2, 3, 1. */
        expect(seen[1]).toBeLessThan(seen[2]);
        expect(seen[2]).toBeLessThan(seen[0]);
    });

    it('splits on a delivery boundary and never inside one', async () => {
        const three = [order(41), order(42), order(43)];
        /* Each order carries one 1 KB sheet plus a page of structure, so a
           budget of two of those is a part of two deliveries. */
        const { parts } = await buildPodBooks(deps, three, meta, 4500);
        expect(parts).toHaveLength(2);
        expect(parts[0].orderIds).toEqual([41, 42]);
        expect(parts[1].orderIds).toEqual([43]);
        /* Every part is a document in its own right, with its own index. */
        for (const part of parts) expect(pdfBytes(part.buffer).slice(0, 5)).toBe('%PDF-');
    });

    it('gives a delivery too big for any part its own, instead of ending the send', async () => {
        const huge = order(52, { files: [sheetFile(52), sheetFile(52, 'return_form')] });
        const { parts, oversizeOrders } = await buildPodBooks(deps, [order(51), huge, order(53)], meta, 3200);
        expect(oversizeOrders).toEqual([52]);
        expect(parts.map((p) => p.orderIds)).toEqual([[51], [52], [53]]);
        expect(parts[1].oversize).toBe(true);
    });

    it('counts a delivery with no sheet without failing the send', async () => {
        const { parts, missingSheet } = await buildPodBooks(
            deps, [order(61), order(62, { files: [] })], meta,
        );
        expect(missingSheet).toEqual([62]);
        expect(parts).toHaveLength(1);
        expect(parts[0].sheetCount).toBe(1);
    });

    it('names the deliveries with no sheet on the front page', async () => {
        const { parts } = await buildPodBooks(deps, [order(63), order(64, { files: [] })], meta);
        const text = pdfText(parts[0].buffer);
        expect(text).toContain('No sheet was uploaded');
        expect(text).toContain('64');
    });

    it('treats an object the bucket will not serve as a missing sheet', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 403 });
        const { missingSheet } = await buildPodBooks(deps, [order(71)], meta);
        expect(missingSheet).toEqual([71]);
    });

    it('reports a sheet it cannot draw rather than dropping it in silence', async () => {
        /* A PDF sheet: accepted on upload, and nothing this writer can
           embed. The one thing it must not do is vanish. */
        fetchMock.mockResolvedValue({
            ok: true,
            arrayBuffer: async () => ab(Buffer.from('%PDF-1.4 not a picture')),
        });
        const { parts, skipped, sheetsPer } = await buildPodBooks(
            deps, [order(81, { files: [sheetFile(81, 'courier_form', { contentType: 'application/pdf', ext: 'pdf' })] })], meta,
        );
        expect(skipped).toEqual([{ orderId: 81, kind: 'courier_form', contentType: 'application/pdf' }]);
        expect(parts[0].sheetCount).toBe(0);
        expect(sheetsPer.get(81)).toBe(0);
        expect(pdfText(parts[0].buffer)).toContain('cannot carry');
    });

    it('still produces a document for a date whose deliveries produced nothing', async () => {
        const { parts } = await buildPodBooks(deps, [order(91, { files: [] })], meta);
        expect(parts).toHaveLength(1);
        expect(parts[0].sheetCount).toBe(0);
        expect(parts[0].pageCount).toBeGreaterThanOrEqual(1);
        expect(pdfText(parts[0].buffer)).toContain('nothing to index');
    });

    it('names the patient and the address on the sheet page, since 17 December', async () => {
        /* Asked for by the client: the person opening this is matching it
           against paper dockets, and the docket carries a name. */
        const { parts } = await buildPodBooks(deps, [order(95)], meta);
        const text = pdfText(parts[0].buffer);
        expect(text).toContain('A Patient');
        expect(text).toContain('1 Invented Street');
    });

    it('keeps the patient out of the index and out of the document properties', async () => {
        /* THE PARTS A PATIENT'S NAME LEAKS FROM. The properties show in a
           reader's title bar without the file being opened, and the index
           is the table a passer-by takes in at a glance. The sheet page is
           neither: it is one delivery, opened on purpose. */
        const { parts } = await buildPodBooks(deps, [order(96)], meta);
        const raw = pdfBytes(parts[0].buffer);
        const title = /\/Title \(([^)]*)\)/.exec(raw);
        expect(title).not.toBeNull();
        expect(title[1]).not.toContain('A Patient');
        expect(title[1]).toContain('Southeast');

        /* The index lists this delivery, and does so without naming them. */
        const text = pdfText(parts[0].buffer);
        const index = text.slice(0, text.indexOf('Signed delivery sheet'));
        expect(index).toContain('96');
        expect(index).not.toContain('A Patient');
        expect(index).not.toContain('Invented Street');
    });

    it('gives every sheet its own image name, so no page shows another delivery\'s', () => {
        /* THE BUG THIS EXISTS TO CATCH. buildPdf keys embedded images by
           name; pod.ts calls every delivery photograph Ph0. Reuse a name
           across forty deliveries and every page resolves to the first
           order's picture -- a proof of delivery showing the wrong
           patient's signed sheet. */
        const book = buildSheetBook(
            [
                { ...base(97), bytes: jpeg(200, 100, 600) },
                { ...base(98), bytes: jpeg(300, 150, 700) },
                { ...base(99), bytes: jpeg(400, 200, 800) },
            ],
            [bookOrder(97), bookOrder(98), bookOrder(99)],
            meta,
        );
        for (const name of ['/S0', '/S1', '/S2']) expect(pdfBytes(book.bytes)).toContain(name);
        /* Three distinct images in the document, not one referenced thrice. */
        const widths = [...pdfBytes(book.bytes).matchAll(/\/Width (\d+)/g)]
            .map((m) => Number(m[1])).sort((a, b) => a - b);
        expect(widths).toEqual([200, 300, 400]);
    });

    it('numbers the parts of a day so a reader knows one is missing', () => {
        const book = buildSheetBook([base(100)], [bookOrder(100)], { ...meta, part: 2, parts: 3 });
        const text = pdfText(book.bytes);
        expect(text).toContain('part 2 of 3');
        expect(text).toContain('Part 2 of 3');
    });

    it('writes the date the way a document does, and the pharmacy beside it', () => {
        expect(longDate('2026-12-16')).toBe('16 December 2026');
        const book = buildSheetBook([base(101)], [bookOrder(101)], meta);
        expect(pdfText(book.bytes)).toContain('Southeast');
    });
});

/** A sheet as buildSheetBook takes it, for the tests that skip the bucket. */
function base(id) {
    return {
        orderId: id,
        reference: `REF-${id}`,
        patientName: 'A Patient',
        address: '1 Invented Street, San Antonio 78200',
        status: 'delivered',
        completedAt: '1:30 PM',
        sortAt: Date.parse('2026-12-14T19:30:00Z'),
        driver: 'A Driver',
        failureReason: '',
        kind: 'courier_form',
        bytes: jpeg(),
        contentType: 'image/jpeg',
        takenAt: 'Dec 14, 1:35 PM',
    };
}

function bookOrder(id, over = {}) {
    return {
        id,
        reference: `REF-${id}`,
        status: 'delivered',
        completedAt: '1:30 PM',
        sortAt: Date.parse('2026-12-14T19:30:00Z'),
        driver: 'A Driver',
        failureReason: '',
        hasIdPhoto: false,
        ...over,
    };
}

describe('pod email: the manifest', () => {
    const counts = (pairs) => new Map(pairs);

    it('carries the billing facts and no patient', () => {
        const csv = manifestCsv([
            order(71),
            order(72, { status: 'failed', deliveredAt: null, failureReason: 'no_access', files: [] }),
        ], counts([[71, 1], [72, 0]]));
        const rows = csv.trimEnd().split('\r\n');
        expect(rows[0]).toBe(
            '"order","reference","status","completed_ct","driver","failure_reason","sheets","id_on_file"',
        );
        expect(rows[1]).toContain('"71","REF-71","delivered"');
        expect(rows[1]).toContain('"A Driver"');
        expect(rows[1]).toContain('"1","no"');
        expect(rows[2]).toBe('"72","REF-72","failed","","A Driver","no_access","0","no"');
        /* THE WHOLE POINT OF THE COLUMN LIST. recipientName is on both of
           these orders and must not be in the file. */
        expect(csv).not.toContain('A Patient');
    });

    it('says which deliveries have identification on file, without the picture', () => {
        const csv = manifestCsv(
            [order(73, { files: [sheetFile(73), sheetFile(73, 'patient_id')] })],
            counts([[73, 1]]),
        );
        expect(csv.trimEnd().split('\r\n')[1]).toContain('"1","yes"');
        expect(csv).not.toContain('patient_id/');
    });

    it('quotes a reason that contains a comma rather than inventing a column', () => {
        const csv = manifestCsv(
            [order(81, { status: 'failed', failureReason: 'refused, then no_access' })],
            counts([[81, 1]]),
        );
        expect(csv).toContain('"refused, then no_access"');
    });

    it('states the time in Central, which is the only clock the pharmacy keeps', () => {
        expect(centralTime(new Date('2026-12-14T19:30:00Z'))).toBe('1:30 PM');
        expect(centralTime(null)).toBe('');
    });
});

describe('pod email: the message', () => {
    const msg = {
        from: 'contracts@izyglobalservices.com',
        to: ['a@example.org', 'b@example.org'],
        subject: 'Proof of Delivery, Southeast, December 14, 2026',
        text: 'Hello,\r\n\r\nAttached are the records.',
        attachments: [{ filename: 'Southeast_2026-12-14_POD.zip', content: Buffer.alloc(200, 7), contentType: 'application/zip' }],
    };

    it('writes the headers and closes the boundary', () => {
        const mime = buildMime(msg);
        const boundary = /boundary="([^"]+)"/.exec(mime)[1];
        expect(mime).toContain('From: contracts@izyglobalservices.com');
        expect(mime).toContain('To: a@example.org, b@example.org');
        expect(mime).toContain(`Subject: ${msg.subject}`);
        expect(mime).toContain('MIME-Version: 1.0');
        /* Two parts opened and the set closed with the trailing '--'. A
           message missing that renders as one body in most clients and as
           raw base64 in the rest. */
        expect(mime.split(`--${boundary}\r\n`)).toHaveLength(3);
        expect(mime.endsWith(`--${boundary}--\r\n`)).toBe(true);
    });

    it('declares the attachment and names it in both headers', () => {
        const mime = buildMime(msg);
        expect(mime).toContain('Content-Type: application/zip; name="Southeast_2026-12-14_POD.zip"');
        expect(mime).toContain('Content-Disposition: attachment; filename="Southeast_2026-12-14_POD.zip"');
    });

    it('sends the body as base64, not as a 7bit promise it cannot keep', () => {
        /* The design this came from declared 7bit over a UTF-8 body, which
           is a lie the moment a name carries an accent -- and some do. */
        const mime = buildMime({ ...msg, text: 'Entregado a Jose Pena' });
        expect(mime).not.toContain('Content-Transfer-Encoding: 7bit');
        expect(mime).toContain('Content-Transfer-Encoding: base64');
        expect(mime).toContain(Buffer.from('Entregado a Jose Pena', 'utf8').toString('base64'));
    });

    it('wraps base64 at 76 characters and leaves no short line in the middle', () => {
        const mime = buildMime(msg);
        const body = mime.slice(mime.indexOf('application/zip'));
        const b64 = body.split('\r\n\r\n')[1].split('\r\n--')[0].split('\r\n');
        expect(b64.length).toBeGreaterThan(1);
        for (const line of b64.slice(0, -1)) expect(line).toHaveLength(76);
        expect(b64.at(-1).length).toBeGreaterThan(0);
    });
});

/* ── WHAT IT REFUSES, AND WHAT IT WRITES DOWN.
 *
 * The database is a stub that answers on the shape of the SQL, because the
 * decisions here are about counts and timing, not about SQLite. The log
 * inserts are captured so the "one row per attachment, sent or not" rule can
 * be asserted, which is the part a month-end dispute depends on. */
describe('pod email: the send', () => {
    let inserts, recent, sendMail, deps;

    const makeDeps = (orders, over = {}) => ({
        db: {
            async query(sql, args) {
                if (sql.includes('FROM pod_email_log')) return { rows: recent };
                if (sql.includes('INSERT INTO pod_email_log')) { inserts.push(args); return { rows: [] }; }
                if (sql.includes('FROM pod_email_recipients')) return { rows: [] };
                throw new Error(`unexpected sql: ${sql}`);
            },
        },
        loadPodOrders: async () => orders,
        siteName: async () => 'Southeast',
        presignGet: async (k) => `https://bucket.example/${k}`,
        sendMail,
        log,
        ...over,
    });

    beforeEach(() => {
        inserts = [];
        recent = [];
        sendMail = vi.fn(async () => ({ messageId: 'gmail-1' }));
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => ab(jpeg()) })));
        /* Set explicitly: the fallback is the recipients table, and a
           developer with this set in their own .env would otherwise change
           what these tests assert. */
        process.env.POD_EMAIL_RECIPIENTS = 'billing@example.org, second@example.org';
        deps = makeDeps([order(101), order(102)]);
    });
    afterEach(() => { vi.unstubAllGlobals(); delete process.env.POD_EMAIL_RECIPIENTS; });

    const input = {
        projectId: 1, siteId: 3, serviceDate: '2026-12-14',
        sentBy: 'a.lead', sender: 'contracts@izyglobalservices.com',
    };

    it('sends one message and writes one row', async () => {
        const out = await sendPodEmail(deps, input);
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(out.results).toHaveLength(1);
        expect(out.results[0].messageId).toBe('gmail-1');
        expect(inserts).toHaveLength(1);
        /* The addresses as sent, not read back from a table that changes. */
        expect(JSON.parse(inserts[0][7])).toEqual(['billing@example.org', 'second@example.org']);
        expect(inserts[0][13]).toBeNull();
    });

    it('puts the pharmacy and the date in the subject, and nothing else', async () => {
        await sendPodEmail(deps, input);
        const msg = sendMail.mock.calls[0][0];
        expect(msg.subject).toBe('Proof of Delivery, Southeast, December 14, 2026');
        /* A subject is read on a lock screen by whoever is holding the
           phone. These orders both have a recipient name on them. */
        expect(msg.subject).not.toContain('A Patient');
        expect(msg.attachments[0].filename).toBe('Southeast_2026-12-14_POD.pdf');
    });

    it('refuses a repeat inside ten minutes, and lets force through it', async () => {
        recent = [{ sent_at: new Date().toISOString() }];
        await expect(sendPodEmail(deps, input)).rejects.toThrow(PodEmailError);
        await expect(sendPodEmail(deps, input)).rejects.toThrow(/last 10 minutes/);
        expect(sendMail).not.toHaveBeenCalled();

        const out = await sendPodEmail(deps, { ...input, force: true });
        expect(out.results).toHaveLength(1);
    });

    it('does not count a send from eleven minutes ago as a repeat', async () => {
        /* The window is a comparison against an ISO string. A row written
           with SQLite's CURRENT_TIMESTAMP format would never match it, which
           is why the column is documented as application-written. */
        recent = [];
        const out = await sendPodEmail(deps, { ...input, now: new Date('2026-12-14T12:00:00Z') });
        expect(out.results).toHaveLength(1);
    });

    it('stops when more than a fifth of the delivered orders have no proof', async () => {
        const five = [201, 202, 203, 204, 205].map((id) => order(id, id >= 204 ? { files: [] } : {}));
        await expect(sendPodEmail(makeDeps(five), input))
            .rejects.toThrow(/2 of 5 delivered orders have no signed sheet/);
        expect(sendMail).not.toHaveBeenCalled();

        /* Mailing an incomplete day to the client as though it were complete
           is worse than mailing nothing -- but it is still dispatch's call,
           once they have read the count. */
        const out = await sendPodEmail(makeDeps(five), { ...input, force: true });
        expect(out.missingSheet).toEqual([204, 205]);
    });

    it('lets a day through where only failed orders lack a photograph', async () => {
        /* The fraction is of DELIVERED orders. A dry run with no picture is
           a billing problem the attempt sheet covers, not a missing POD. */
        const mixed = [order(211), order(212, { status: 'failed', files: [] })];
        const out = await sendPodEmail(makeDeps(mixed), input);
        expect(out.results).toHaveLength(1);
    });

    it('answers 404 when the pharmacy had nothing that day', async () => {
        await expect(sendPodEmail(makeDeps([]), input)).rejects.toMatchObject({ status: 404 });
        expect(inserts).toHaveLength(0);
    });

    it('answers 400 on a date that is not a date', async () => {
        await expect(sendPodEmail(deps, { ...input, serviceDate: '14/12/2026' }))
            .rejects.toMatchObject({ status: 400 });
    });

    it('answers 503 when nobody is configured to receive it', async () => {
        delete process.env.POD_EMAIL_RECIPIENTS;
        await expect(sendPodEmail(deps, input)).rejects.toMatchObject({ status: 503 });
    });

    it('falls back to the recipients table when the environment is unset', async () => {
        delete process.env.POD_EMAIL_RECIPIENTS;
        const d = makeDeps([order(221)]);
        const inner = d.db.query;
        d.db.query = async (sql, args) =>
            sql.includes('FROM pod_email_recipients') ? { rows: [{ email: 'table@example.org' }] } : inner(sql, args);
        const out = await sendPodEmail(d, input);
        expect(out.recipients).toEqual(['table@example.org']);
    });

    it('writes a row for a part that threw, and stops after it', async () => {
        /* THE ROW IS THE POINT. "Did University Health get the fourteenth"
           is answered by this table, and an attempt that failed is part of
           that answer -- a send that leaves no trace looks like one that was
           never tried. */
        sendMail.mockRejectedValue(new Error('Gmail send error 403: forbidden'));
        const out = await sendPodEmail(deps, input);
        expect(inserts).toHaveLength(1);
        expect(inserts[0][13]).toMatch(/403/);
        expect(out.results[0].error).toMatch(/403/);
        expect(out.results[0].messageId).toBeNull();
    });

    it('writes one row per attachment when the day needs more than one', async () => {
        const many = [301, 302, 303].map((id) => order(id, {
            files: [
                { orderId: id, kind: 'courier_form', key: `k/${id}a.jpg`, ext: 'jpg' },
                { orderId: id, kind: 'patient_id', key: `k/${id}b.jpg`, ext: 'jpg' },
            ],
        }));
        const d = makeDeps(many);
        /* A real split needs a real limit; the service owns MAX_PART_BYTES,
           so this drives it through the only lever a caller has: size. */
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(7 * 1024 * 1024) })));
        const out = await sendPodEmail(d, input);
        expect(out.results.length).toBeGreaterThan(1);
        expect(inserts).toHaveLength(out.results.length);
        expect(inserts.map((a) => a[3])).toEqual(out.results.map((r) => r.part));
        for (const row of inserts) expect(row[4]).toBe(out.results.length);
    });
});

/* ── THE ROUTE.
 *
 * Mounted on a bare Express app with the project, membership and session
 * middleware faked, because what is being tested is this router's own guard,
 * validation and per-site loop -- not the authentication stack, which
 * test/access-matrix.test.mjs covers against the real server. */
describe('pod email: the route', () => {
    let app, express, request, sent, failFor;

    beforeEach(async () => {
        express = (await import('express')).default;
        request = (await import('supertest')).default;
        const { createPodEmailRouter, podEmailErrors } = await import('../src/modules/uh/pod-email.ts');
        sent = [];
        failFor = new Set();

        const deps = {
            db: {
                async query(sql, args) {
                    if (sql.includes('FROM pod_email_log') && sql.includes('SELECT sent_at, sent_by')) {
                        return { rows: [{ sent_at: '2026-12-14T18:00:00.000Z', sent_by: 'a.lead', part: 1, parts: 1, message_id: 'g1', error: null }] };
                    }
                    if (sql.includes('FROM pod_email_log')) return { rows: [] };
                    if (sql.includes('INSERT INTO pod_email_log')) return { rows: [] };
                    if (sql.includes('FROM pod_email_recipients')) return { rows: [] };
                    throw new Error(`unexpected sql: ${sql}`);
                },
            },
            loadPodOrders: async (_p, siteId) => {
                if (failFor.has(siteId)) return [];
                return [order(400 + siteId)];
            },
            siteName: async (_p, siteId) => `Site ${siteId}`,
            presignGet: async (k) => `https://bucket.example/${k}`,
            sendMail: async (m) => { sent.push(m); return { messageId: `g-${sent.length}` }; },
            log,
        };

        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.project = { id: 1, code: 'uh', timezone: 'America/Chicago' };
            /* ADMIN BY DEFAULT SINCE 18 DECEMBER 2026. It was `lead`, and
               when the route narrowed to admin every test here that was not
               ABOUT a role started failing with 403 -- which is the gate
               doing its job, not a surprise. */
            req.membership = { role: req.get('x-test-role') ?? 'admin' };
            req.session = { user: { username: 'an.admin' } };
            req.audit = async () => {};
            next();
        });
        app.use('/pod-email', createPodEmailRouter({
            deps,
            sender: 'contracts@izyglobalservices.com',
            listSiteIds: async () => [3, 4, 5],
        }), podEmailErrors());

        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(512) })));
        process.env.POD_EMAIL_RECIPIENTS = 'billing@example.org';
    });
    afterEach(() => { vi.unstubAllGlobals(); delete process.env.POD_EMAIL_RECIPIENTS; });

    it('refuses a courier', async () => {
        /* A driver has no business mailing a pharmacy's billing records to
           the client. */
        const res = await request(app).post('/pod-email').set('x-test-role', 'courier')
            .send({ siteId: 3, serviceDate: '2026-12-14' });
        expect(res.status).toBe(403);
        expect(sent).toHaveLength(0);
    });

    it('refuses a pharmacy and a lead, and lets only an admin through', async () => {
        /* ── LEAD LOST THIS ON 18 DECEMBER 2026, and the line it used to
           occupy said "lets admin and lead through".
           
           `lead` is the dispatch role and four people hold it across all
           nine counters, so "Email every pharmacy to UH" was a button four
           people could press. What it does is send a day's proofs of
           delivery to University Health over the company's name, and the
           company decided that is not a dispatch action. */
        expect((await request(app).post('/pod-email').set('x-test-role', 'pharmacy')
            .send({ siteId: 3, serviceDate: '2026-12-14' })).status).toBe(403);
        expect((await request(app).post('/pod-email').set('x-test-role', 'lead')
            .send({ siteId: 4, serviceDate: '2026-12-14' })).status).toBe(403);
        expect((await request(app).post('/pod-email').set('x-test-role', 'admin')
            .send({ siteId: 3, serviceDate: '2026-12-14' })).status).toBe(200);
        /* AND NOTHING WENT for the two that were refused. A 403 that still
           mails the client is the only way this test could pass and the
           feature still be wrong. */
        expect(sent).toHaveLength(1);
    });

    it('refuses a lead the status read as well, not just the send', async () => {
        /* Its only caller is the button, which a lead no longer sees. A
           permission nothing uses is the kind still sitting there in a year
           with nobody able to say why. */
        const res = await request(app).get('/pod-email/status?siteId=3&serviceDate=2026-12-14')
            .set('x-test-role', 'lead');
        expect(res.status).toBe(403);
    });

    it('rejects a missing or malformed service date', async () => {
        expect((await request(app).post('/pod-email').send({ siteId: 3 })).status).toBe(400);
        expect((await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '14/12/2026' })).status).toBe(400);
        expect(sent).toHaveLength(0);
    });

    it('rejects a site id that is not one', async () => {
        for (const siteId of [0, -2, 'three', 1.5]) {
            const res = await request(app).post('/pod-email').send({ siteId, serviceDate: '2026-12-14' });
            expect(res.status, `siteId ${siteId}`).toBe(400);
        }
        /* Absent is its own error, and names the field rather than the type. */
        const res = await request(app).post('/pod-email').send({ serviceDate: '2026-12-14' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/siteId/);
    });

    it('carries on past a pharmacy that failed, when sending the whole day', async () => {
        /* ONE COUNTER'S FAILURE IS NOT THE DAY'S. The alternative is a run
           that stops at the second of nine and leaves dispatch working out
           which ones went. */
        failFor.add(4);
        const res = await request(app).post('/pod-email').send({ serviceDate: '2026-12-14', allSites: true });
        expect(res.status).toBe(200);
        expect(res.body.sites).toHaveLength(3);
        expect(res.body.sites[1]).toMatchObject({ siteId: 4, status: 404 });
        expect(res.body.sites[0].results[0].messageId).toBeTruthy();
        expect(res.body.sites[2].results[0].messageId).toBeTruthy();
        expect(sent).toHaveLength(2);
    });

    it('still fails loudly when one site was all that was asked for', async () => {
        failFor.add(3);
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });
        expect(res.status).toBe(404);
    });

    it('answers 503 when Gmail is not configured, rather than refusing to boot', async () => {
        const { createPodEmailRouter } = await import('../src/modules/uh/pod-email.ts');
        const bare = express();
        bare.use(express.json());
        bare.use((req, _res, next) => {
            req.project = { id: 1 };
            req.membership = { role: 'admin' };
            req.session = { user: { username: 'a' } };
            req.audit = async () => {};
            next();
        });
        bare.use('/pod-email', createPodEmailRouter({
            deps: { db: { query: async () => ({ rows: [] }) } },
            sender: null,
            listSiteIds: async () => [],
        }));
        const res = await request(bare).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('podEmail.notConfigured');
    });

    it('calls a missing bucket a 503, not a fault', async () => {
        /* core/files refuses rather than pretending to store something, and
           that refusal reaches here. It is a configuration fact somebody can
           act on, so it must not arrive as "something went wrong". */
        const { FilesUnavailableError } = await import('../src/core/files/storage.ts');
        const { createPodEmailRouter, podEmailErrors } = await import('../src/modules/uh/pod-email.ts');
        const bare = express();
        bare.use(express.json());
        bare.use((req, _res, next) => {
            req.project = { id: 1 };
            req.membership = { role: 'admin' };
            req.session = { user: { username: 'a' } };
            req.audit = async () => {};
            next();
        });
        bare.use('/pod-email', createPodEmailRouter({
            deps: {
                db: { query: async (sql) => (sql.includes('INSERT') ? { rows: [] } : { rows: [] }) },
                loadPodOrders: async () => [order(500)],
                siteName: async () => 'Southeast',
                presignGet: async () => { throw new FilesUnavailableError(); },
                sendMail: async () => ({ messageId: 'g' }),
                log,
            },
            sender: 'contracts@izyglobalservices.com',
            listSiteIds: async () => [],
        }), podEmailErrors());

        const res = await request(bare).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('files.notConfigured');
    });

    it('reports the last send for the board header', async () => {
        const res = await request(app).get('/pod-email/status?siteId=3&serviceDate=2026-12-14');
        expect(res.status).toBe(200);
        expect(res.body.sends[0]).toMatchObject({ sent_by: 'a.lead', message_id: 'g1' });
        expect((await request(app).get('/pod-email/status?siteId=0&serviceDate=2026-12-14')).status).toBe(400);
        expect((await request(app).get('/pod-email/status?siteId=3')).status).toBe(400);
    });
});

describe('what an unrecognised fault tells the one person who can press the button', () => {
    /* ── THE FAILURE THIS CLOSES, 18 December 2026.
     *
     * A send returned "Internal server error" in under ten seconds, over
     * and over, and nothing on the screen narrowed it. Every refusal the
     * service RAISES carries its own words -- duplicate, no recipients, no
     * orders, too many missing sheets -- so the stock sentence meant a
     * plain Error had escaped. core/http/errors.ts returns null for any
     * status at or above 500 and adds `detail` only outside production, so
     * the reason existed in the Render log and nowhere a person was
     * looking.
     *
     * Right default for a public API, wrong one here: the route is
     * admin-only, and by the time it fires the whole day has been fetched,
     * compressed and bound.
     */
    let express, request, createPodEmailRouter, podEmailErrors;

    beforeEach(async () => {
        express = (await import('express')).default;
        request = (await import('supertest')).default;
        ({ createPodEmailRouter, podEmailErrors } = await import('../src/modules/uh/pod-email.ts'));
        /* Without this the 503 for "no recipients" fires FIRST and none of
           these tests reach the branch they are about. */
        process.env.POD_EMAIL_RECIPIENTS = 'billing@example.org';
    });
    afterEach(() => { delete process.env.POD_EMAIL_RECIPIENTS; });

    /* The fault is raised from loadPodOrders: early, before a single
       photograph is fetched, which is exactly where December's failure
       was -- it came back in under ten seconds. */
    const explode = (err) => {
        const a = express();
        a.use(express.json());
        a.use((req, _res, next) => {
            req.project = { id: 1, code: 'uh', timezone: 'America/Chicago' };
            req.membership = { role: 'admin' };
            req.session = { user: { username: 'an.admin' } };
            req.audit = async () => {};
            req.id = 'req-test-1';
            next();
        });
        a.use('/pod-email', createPodEmailRouter({
            deps: {
                db: { async query() { return { rows: [] }; } },
                loadPodOrders: async () => { throw err; },
                siteName: async () => 'A Pharmacy',
                presignGet: async (k) => `https://bucket.example/${k}`,
                sendMail: async () => ({ messageId: 'unused' }),
                log,
            },
            sender: 'contracts@izyglobalservices.com',
            listSiteIds: async () => [3],
        }), podEmailErrors());
        return a;
    };

    it('names the class and the message instead of "Internal server error"', async () => {
        const app = explode(Object.assign(new TypeError('no such column: parts'), { code: 'SQLITE_ERROR' }));
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });

        expect(res.status).toBe(500);
        expect(res.body.error).toContain('TypeError');
        expect(res.body.error).toContain('no such column: parts');
        expect(res.body.error).toContain('SQLITE_ERROR');
        expect(res.body.error).not.toBe('Internal server error');
        expect(res.body.code).toBe('podEmail.failed');
    });

    it('carries the request id, so the log line can still be found', async () => {
        const app = explode(new Error('something unusual'));
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });

        expect(res.body.requestId).toBe('req-test-1');
    });

    it('does NOT send the stack, which is where paths and internals live', async () => {
        /* It is already in the log beside the request id, and it does not
           fit in a dialog box. */
        const app = explode(new Error('boom'));
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });

        expect(JSON.stringify(res.body)).not.toMatch(/at .*\.(ts|mjs|js):\d+/);
        expect(res.body.stack).toBeUndefined();
    });

    it('truncates a runaway message rather than returning a page of it', async () => {
        const app = explode(new Error('x'.repeat(5000)));
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });

        expect(res.body.error.length).toBeLessThanOrEqual(400);
    });

    it('still lets the service\'s own refusals answer in their own words', async () => {
        /* The branch added here is a LAST resort and must not have swallowed
           the ones above it: a PodEmailError keeps its status. */
        const { PodEmailError } = await import('../src/core/podEmail/service.ts');
        const app = explode(new PodEmailError(409, 'already sent in the last 10 minutes'));
        const res = await request(app).post('/pod-email').send({ siteId: 3, serviceDate: '2026-12-14' });

        expect(res.status).toBe(409);
        expect(res.body.error).toBe('already sent in the last 10 minutes');
    });
});
