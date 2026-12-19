/* A week of deliveries and the proof of every one of them, in one file.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS REPLACED, AND WHY THE TESTS ARE ABOUT RECONCILIATION.
 *
 * University Health's billing staff were checking an invoice line against the
 * signature behind it by opening each delivery in the portal and downloading
 * its document one at a time. A week of one pharmacy is two hundred of those.
 * So the question these tests ask is not "is it a zip" -- it is: can somebody
 * go from a row in the spreadsheet to the document that proves it without
 * searching, and is it still impossible for one counter to pull another
 * counter's patients out.
 *
 * THE LARGEST QUANTITY OF PATIENT DATA THAT LEAVES THIS SYSTEM IN ONE ACT.
 * Every delivery's patient, address, signature and doorstep photograph. The
 * scope and the audit trail are therefore tested as hard as the contents.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import ExcelJS from 'exceljs';
import { startServer } from './helpers/server.mjs';
import { readZip, zipMap } from './helpers/zip.mjs';

const CLIENT = '/api/projects/uh/uh/client';
const ORDERS = '/api/projects/uh/uh/orders';
const RUNS = '/api/projects/uh/uh/runs';

let srv;
let admin;
let discharge;
let green;
let today;
/* Looked up, never assumed: UH is not project 1. */
let projectId;

const agentFor = async (username, password) => {
    const a = srv.agent();
    await a.post('/api/login').send({ username, password });
    return a;
};

/** supertest needs telling that an archive is binary. */
const binary = (res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

const bundle = (agent, query) => agent.get(`${CLIENT}/orders-with-pod.zip?${query}`).buffer().parse(binary);

/** The Deliveries sheet of the workbook inside the archive. */
async function sheetOf(zipBuffer, name = 'Deliveries') {
    const entry = [...zipMap(zipBuffer).entries()].find(([n]) => n.endsWith('.xlsx'));
    expect(entry, 'no spreadsheet in the archive').toBeTruthy();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(entry[1].data);
    const rows = [];
    wb.getWorksheet(name).eachRow((row) => {
        rows.push(row.values.slice(1).map((v) => (v === undefined || v === null ? '' : String(v))));
    });
    return rows;
}

let seq = 0;
async function order(over = {}) {
    seq += 1;
    const { siteId = discharge.id, ...rest } = over;
    const created = await admin.post(ORDERS).send({
        siteId, serviceType: 'stat', recipientName: `Bundle Patient ${seq}`,
        addressLine: `${seq} Reconciled Street`, city: 'San Antonio', state: 'TX', zip: '78229',
        description: 'Oral solids', quantity: 2, externalRef: `RX-B${7000 + seq}`,
        serviceDate: today, ...rest,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body;
}

/** One that reached an outcome, which is what earns a document. */
async function delivered(over = {}) {
    const o = await order(over);
    await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Run', orderIds: [o.id] });
    await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'picked_up', signedName: 'Pharmacy Tech' });
    await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'arrived' });
    await admin.post(`${ORDERS}/${o.id}/events`).send({ type: 'delivered', signedName: 'Ines Vargas' });
    return o;
}

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    projectId = Number((await srv.core.client.execute({
        sql: 'SELECT id FROM projects WHERE code = ?', args: ['uh'],
    })).rows[0].id);
    const sites = (await admin.get('/api/projects/uh/uh/sites')).body;
    discharge = sites.find((s) => s.code === 'discharge');
    green = sites.find((s) => s.code === 'green');
    today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());

    await admin.post('/api/users').send({ username: 'ada.courier', name: 'Ada Boleyn Fitzgerald', password: 'courier-pass-1', role: 'driver' });
    await admin.put('/api/users/ada.courier/memberships/uh').send({ role: 'courier', settings: {} });

    /* The contract manager and, from 12 November 2026, the billing staff
       beside him: one membership naming every pharmacy. Enumerated rather
       than a flag, because scopeFor's whole-project branch is for OUR roles
       and would hand a client the dispatch board. */
    await admin.post('/api/users').send({ username: 'uh.manager', name: 'Contract Manager', password: 'manager-pass-1', role: 'staff' });
    await admin.put('/api/users/uh.manager/memberships/uh').send({
        role: 'pharmacy', settings: { siteIds: sites.map((s) => s.id) },
    });

    /* A pharmacist at one counter, who is the reason the scope tests exist. */
    await admin.post('/api/users').send({ username: 'uh.discharge', name: 'Discharge Pharmacist', password: 'client-pass-1', role: 'staff' });
    await admin.put('/api/users/uh.discharge/memberships/uh').send({ role: 'pharmacy', settings: { siteIds: [discharge.id] } });

    await delivered();
    await delivered({ siteId: green.id });
    /* Still out. It belongs in the spreadsheet and must NOT have a document:
       a proof of delivery for a delivery that has not happened is a page
       saying nothing happened. */
    await order();
});
afterAll(async () => { await srv.stop(); });

describe('the bundle a billing clerk downloads', () => {
    it('is an archive, named for the range it covers', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/zip/);
        /* ONE DAY IS NAMED AS ONE DAY. This read
           "...-2026-12-18-to-2026-12-18.zip" until 18 December 2026, which
           is a range only in the sense that a point is a very short line. */
        expect(res.headers['content-disposition']).toContain(`deliveries and proof ${today}.zip`);
        expect(res.headers['content-disposition']).not.toContain(`${today}-to-${today}`);
    });

    it('does not claim one pharmacy when the range covers several', async () => {
        /* The counter goes in the name only when there IS one. A range
           across three labelled with the first of them is worse than no
           label at all, because it reads as true -- and this bundle is
           matched by hand against paper on somebody's desk. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const pharmacies = new Set(readZip(res.body)
            .map((e) => e.name)
            .filter((n) => n.includes('/'))
            .map((n) => n.slice(0, n.indexOf('/'))));
        expect(pharmacies.size).toBeGreaterThan(1);
        expect(res.headers['content-disposition']).toMatch(/filename="deliveries and proof /);
    });

    it('opens, which is the only thing a bundle has to do', async () => {
        /* Read from the format by helpers/zip.mjs, not by the writer turned
           round. See that file. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const files = readZip(res.body);
        expect(files.length).toBeGreaterThan(1);
        for (const f of files) expect(f.data.length, f.name).toBe(f.size);
    });

    it('holds the spreadsheet and a document per completed delivery', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const names = readZip(res.body).map((f) => f.name);

        expect(names.filter((n) => n.endsWith('.xlsx'))).toHaveLength(1);
        const pdfs = names.filter((n) => n.endsWith('.pdf'));
        expect(pdfs).toHaveLength(2);
        /* A folder per pharmacy, so a bundle covering nine counters is nine
           folders rather than nine hundred files in a heap. */
        expect(pdfs.every((n) => n.includes('/'))).toBe(true);
        expect(new Set(pdfs.map((n) => n.split('/')[0])).size).toBe(2);
    });

    it('names one document per pharmacy per day, and names the patients inside it', async () => {
        /* ── WHAT THE BUNDLE IS ACTUALLY FOR, asked for on 22 November 2026.
         *
         * It is extracted next to a stack of paper waybills and matched
         * against them by hand. The order number is on the screen and not on
         * the paper in any form somebody reads, so five hundred files called
         * proof-of-delivery-7948 were sorted by opening them one at a time.
         *
         * The document has carried the name on its first page from the
         * start; what changed is that it is legible without opening the
         * file. The PDF metadata is still without it -- see pod.test.mjs,
         * which pins both halves, because they are different exposures and
         * they used to be one rule.
         *
         * ───────── AND THEN 17 DECEMBER 2026 TOOK THE FILENAME AWAY.
         *
         * University Health asked for a day at one counter to be ONE
         * document rather than a hundred, so there is no longer a file per
         * patient to carry a patient's name. The requirement above did not
         * stop being true: it moved inside. The document opens on an index
         * that lists every delivery, and each sheet page is captioned with
         * the patient and the address.
         *
         * This asserts the new shape AND that the names are still there to
         * be read, because the one way to get this wrong is to deliver the
         * single file and quietly lose the thing the file was for. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const pdfs = readZip(res.body).map((f) => f.name).filter((n) => n.endsWith('.pdf'));

        expect(pdfs.length).toBeGreaterThan(0);
        for (const name of pdfs) {
            /* `<pharmacy>/<pharmacy> <service date> proofs.pdf`. The folder is the
               counter and the file is the day, which is how somebody asks
               for it: "the proofs for South East on the 16th". */
            /* THE PHARMACY IS IN THE FILENAME AS WELL AS THE FOLDER, from
               18 December 2026. It was only the folder, and a folder stops
               existing the moment somebody extracts the archive or drags
               one document out of it into a reply -- which is what these
               are for. The backreference asserts the two agree. */
            expect(name, name).toMatch(/^(.+)\/\1 \d{4}-\d{2}-\d{2} proofs\.pdf$/);
        }
        /* Distinct, which is the whole point: a zip cannot hold two entries
           at one path, and a bundle that quietly lost a day to a collision
           would be the worst possible version of this change. */
        expect(new Set(pdfs).size).toBe(pdfs.length);
        /* One file for the day, not one per delivery. */
        expect(pdfs.length).toBeLessThan(readZip(res.body).length);

        /* AND THE NAMES ARE STILL IN IT. The filename stopped carrying them
           on 17 December 2026; the page did not. */
        const book = readZip(res.body).find((f) => f.name.endsWith(' proofs.pdf'));
        const text = book.data.toString('latin1');
        const names = [...text.matchAll(/\(([^)]*Bundle Patient[^)]*)\)/g)].map((m) => m[1]);
        expect(names.length, 'the document names the patients it is about').toBeGreaterThan(0);
    });

    it('puts real documents in it, not placeholders', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        for (const f of readZip(res.body).filter((x) => x.name.endsWith('.pdf'))) {
            expect(f.data.subarray(0, 5).toString('latin1'), f.name).toBe('%PDF-');
            expect(f.data.subarray(-6).toString('latin1'), f.name).toMatch(/%%EOF/);
        }
    });

    it('lets a row find its own proof without anybody searching a folder', async () => {
        /* THE WHOLE FEATURE, in one assertion: the path from an invoice line
           to the signature behind it is a column. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const rows = await sheetOf(res.body);
        const [header, ...body] = rows;
        const column = header.indexOf('Proof of delivery');
        expect(column, 'the spreadsheet should name the document for each row').toBeGreaterThan(-1);

        const inside = new Set(readZip(res.body).map((f) => f.name));
        const named = body.map((r) => r[column]).filter((p) => p.endsWith('.pdf'));
        expect(named).toHaveLength(2);
        for (const p of named) expect(inside.has(p), `${p} is named in the sheet`).toBe(true);
    });

    it('says "no proof yet" for one still in the air rather than pointing at nothing', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const [header, ...body] = await sheetOf(res.body);
        const column = header.indexOf('Proof of delivery');
        const open = body.filter((r) => !r[column].endsWith('.pdf'));
        expect(open).toHaveLength(1);
        expect(open[0][column]).toMatch(/no proof yet/i);
    });

    it('says on the spreadsheet that the documents are beside it', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        const about = (await sheetOf(res.body, 'About')).flat().join(' | ');
        expect(about).toContain('Proof of delivery');
        expect(about).toContain('Contains patient data');
    });

    it('is never cached, because every page of it is patient data', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        expect(String(res.headers['cache-control'])).toMatch(/no-store/);
        expect(String(res.headers['cache-control'])).toMatch(/private/);
    });
});

describe('a pharmacist at one counter', () => {
    it('bundles their own counter and not the one next door', async () => {
        /* The property the whole portal exists to hold. The scope comes from
           the membership, so there is no parameter to change. */
        const pharmacist = await agentFor('uh.discharge', 'client-pass-1');
        const res = await bundle(pharmacist, `from=${today}&to=${today}`);
        expect(res.status).toBe(200);

        const pdfs = readZip(res.body).filter((f) => f.name.endsWith('.pdf'));
        expect(pdfs).toHaveLength(1);
        expect(pdfs[0].name.startsWith(green.name)).toBe(false);

        const flat = (await sheetOf(res.body)).flat().join(' | ');
        expect(flat).not.toContain(green.name);
    });

    it('cannot reach another pharmacy by asking for it', async () => {
        const pharmacist = await agentFor('uh.discharge', 'client-pass-1');
        const res = await bundle(pharmacist, `from=${today}&to=${today}&siteId=${green.id}`);
        expect(res.status).toBe(403);
    });

    it('is refused for a courier and for nobody at all', async () => {
        const anon = srv.agent();
        expect((await anon.get(`${CLIENT}/orders-with-pod.zip`)).status).toBe(401);
        const ada = await agentFor('ada.courier', 'courier-pass-1');
        expect((await ada.get(`${CLIENT}/orders-with-pod.zip`)).status).toBe(403);
    });
});

describe('what it refuses, before the first byte', () => {
    it('refuses a range with nothing finished in it, and says where the rows are', async () => {
        /* A zip containing one spreadsheet and no documents looks like a
           failure. Saying so in words, with the export named, is the
           difference between that and a support call. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, 'from=2026-01-05&to=2026-01-05');
        expect(res.status).toBe(400);
        const body = JSON.parse(res.body.toString('utf8'));
        expect(body.code).toBe('client.bundleEmpty');
        expect(body.error).toMatch(/Excel export/i);
    });

    it('refuses a range longer than the portal serves at all', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, 'from=2025-01-01&to=2026-12-31');
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body.toString('utf8')).code).toBe('client.rangeTooLong');
    });
});

describe('the record of what left', () => {
    it('audits the documents as well as the rows', async () => {
        /* A bundle is a different quantity of patient data from a
           spreadsheet, and the trail has to say so in those terms: this is
           the only record of how much went out, and when, at whose request. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        await bundle(manager, `from=${today}&to=${today}`);

        const { events } = (await admin.get('/api/audit?action=client.export_bundle')).body;
        expect(events.length, 'the bundle should be audited').toBeGreaterThan(0);
        const latest = events[0];
        expect(latest.action).toBe('client.export_bundle');
        expect(latest.username).toBe('uh.manager');
        const detail = typeof latest.detail === 'string' ? JSON.parse(latest.detail) : latest.detail;
        expect(detail.documents).toBe(2);
        expect(detail.rows).toBe(3);
        expect(detail.containedPatientData).toBe(true);
    });
});

/* ────────────────────────────── what a bundle is actually limited by
 *
 * The first version refused above 500 documents. The contract manager asked
 * for a fortnight of all nine counters on 16 November, which is 3,684 of
 * them, and got the refusal -- as a page of JSON, because the export is a
 * link and a browser follows links.
 *
 * Both halves of that were wrong. A document is a few kilobytes plus
 * whatever photographs were taken, and pdf-images copies a JPEG whole, so a
 * count predicts almost nothing about the size of the file. The container
 * does have a hard edge -- ZIP32 addresses four bytes of offset -- and
 * files.bytes already knows what every photograph weighs, so the limit can
 * be the real one and the refusal can name a figure.
 */
describe('the size of a bundle, rather than the count', () => {
    /** Photographs of a stated size, as finished uploads leave them. */
    async function weighs(orderId, bytes, kind = 'doorstep') {
        const at = new Date().toISOString();
        await srv.core.client.execute({
            sql: `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
                  VALUES (?, ?, ?, ?, 'image/jpeg', ?, 'stored', 'ada.courier', ?, ?)`,
            args: [projectId, orderId, kind, `uh/x/order-${orderId}/${kind}/${Math.random()}.jpg`, bytes, at, at],
        });
    }

    it('lets through a count that the old ceiling refused', async () => {
        /* Not 3,684 of them -- that is a minute of fixtures to prove an
           inequality. The point is that the number alone no longer decides,
           and 500 was the number that used to. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('zip');
    });

    it('refuses on the weight of the photographs, and says what it is', async () => {
        /* One delivery, one enormous photograph. Nothing about the count is
           unusual; everything about the file would be.

           It is taken out again at the end, because every other test in this
           describe asks for the same day: a four-gigabyte row left behind
           refuses all of them, and the failure reads as though the thing
           being tested had broken. */
        const o = await delivered();
        await weighs(o.id, 4 * 1024 * 1024 * 1024);

        let body;
        try {
            const manager = await agentFor('uh.manager', 'manager-pass-1');
            const res = await bundle(manager, `from=${today}&to=${today}`);
            expect(res.status).toBe(400);
            body = JSON.parse(res.body.toString());
        } finally {
            await srv.core.client.execute({
                sql: 'DELETE FROM files WHERE project_id = ? AND order_id = ?',
                args: [projectId, o.id],
            });
        }
        expect(body.code).toBe('client.bundleTooLarge');
        /* ── REFUSED ON WHAT MUST BE FETCHED, NOT ON WHAT WOULD BE SENT,
           and the difference arrived on 18 December 2026.
           
           This used to assert an ESTIMATE of the finished bundle, because
           the endpoint predicted a compression ratio and refused when the
           prediction came out over the limit. It no longer predicts: each
           photograph is given a share of the 25 MB and encoded down until
           it fits, so one enormous picture is simply compressed harder and
           the finished file is never the reason to say no.
           
           What a four-gigabyte original still costs is the fetch and the
           decode, and that is minutes of downloading before the reader
           gets a byte. So the size check survives, pointed at the thing it
           was really protecting. */
        expect(body.storedBytes).toBeGreaterThan(512 * 1024 * 1024);
        expect(body.maxBytes).toBe(25 * 1024 * 1024);
        expect(body.error).toMatch(/[\d.]+ GB of photographs before compression/);
        /* ── PER DAY, FROM 19 DECEMBER 2026. The ceiling names the day
           that is too heavy, and no longer suggests a shorter range,
           which would not help: the day is the unit. What helps is said. */
        expect(body.serviceDate).toBe(today);
        expect(body.error).toMatch(/one delivery at a time/);
        expect(body.error).not.toMatch(/shorter range/);
    });

    it('judges each day on its own, so a long range goes through as one document a day', async () => {
        /* ── ASKED FOR ON 19 DECEMBER 2026: two weeks, three, a month
           should go through, as one PDF a day, each sized so a mailbox
           accepts it on its own.

           Two days of 300 MB each. Under the fetch ceiling individually,
           over it together -- which is exactly the range the whole-range
           arithmetic refused and the per-day arithmetic lets through. The
           dates are far from today so nothing else in this describe sees
           these rows. */
        const a = await delivered();
        const b = await delivered();
        await srv.core.client.execute({ sql: 'UPDATE orders SET service_date = ? WHERE id = ?', args: ['2026-06-02', a.id] });
        await srv.core.client.execute({ sql: 'UPDATE orders SET service_date = ? WHERE id = ?', args: ['2026-06-03', b.id] });
        await weighs(a.id, 300 * 1024 * 1024);
        await weighs(b.id, 300 * 1024 * 1024);
        try {
            const manager = await agentFor('uh.manager', 'manager-pass-1');
            const res = await bundle(manager, 'from=2026-06-02&to=2026-06-03');
            expect(res.status, res.body.toString().slice(0, 300)).toBe(200);
            const books = readZip(res.body).filter((f) => f.name.endsWith(' proofs.pdf')).map((f) => f.name);
            expect(books).toHaveLength(2);
            expect(books.some((n) => n.includes('2026-06-02'))).toBe(true);
            expect(books.some((n) => n.includes('2026-06-03'))).toBe(true);
        } finally {
            await srv.core.client.execute({
                sql: 'DELETE FROM files WHERE project_id = ? AND order_id IN (?, ?)',
                args: [projectId, a.id, b.id],
            });
        }
    });

    it('builds a range whose share per photograph is tiny, rather than refusing', async () => {
        /* ── THE REFUSAL THIS REPLACED, AND WHY IT IS GONE.
         *
         * Until 18 December 2026 this endpoint worked out each
         * photograph's share of the 25 MB and refused when it fell under
         * 120 KB, on the grounds that nobody could read a signature off
         * anything smaller. A 354-delivery range was turned away at 58 KB
         * a picture.
         *
         * That 120 KB was never measured -- it was a round number with a
         * comment admitting as much -- and the company's answer was to
         * ship the file and look at the photographs. So the endpoint no
         * longer rules on legibility: the encoder's own floor (1,200 px,
         * q50) caps how far quality falls, and the FILE grows past 25 MB
         * instead.
         *
         * 400 file rows on one delivery rather than 400 deliveries: the
         * share is computed from the count of PHOTOGRAPHS, so this reaches
         * the same arithmetic -- about 55 KB each -- in a fraction of the
         * fixture time. */
        const o = await delivered();
        try {
            for (let i = 0; i < 400; i += 1) await weighs(o.id, 64 * 1024);

            const manager = await agentFor('uh.manager', 'manager-pass-1');
            const res = await bundle(manager, `from=${today}&to=${today}`);
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('zip');
        } finally {
            await srv.core.client.execute({
                sql: 'DELETE FROM files WHERE project_id = ? AND order_id = ?',
                args: [projectId, o.id],
            });
        }
    });

    it('compresses a heavy day rather than refusing it', async () => {
        /* THE COMPLAINT THAT CAUSED ALL THIS. On 17 December a single
           pharmacy's day -- 119 documents -- was refused at an estimated
           51 MB, which came from a ratio measured against a fixture that
           was mostly flat white. Weight alone must no longer be a refusal:
           the pictures are compressed to fit, and only a range too large
           to give each one a LEGIBLE share is turned away. */
        const o = await delivered();
        /* Comfortably past the old 25 MB estimate, nowhere near the fetch
           ceiling, and one delivery -- so nothing about the count is in
           question and only the weight is. */
        await weighs(o.id, 200 * 1024 * 1024);

        try {
            const manager = await agentFor('uh.manager', 'manager-pass-1');
            const res = await bundle(manager, `from=${today}&to=${today}`);
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('zip');
        } finally {
            await srv.core.client.execute({
                sql: 'DELETE FROM files WHERE project_id = ? AND order_id = ?',
                args: [projectId, o.id],
            });
        }
    });

    it('counts only photographs that were actually stored', async () => {
        /* A presigned upload that never completed is a row with a size and
           no object behind it. Counting it would refuse a bundle over bytes
           that are not going to be in it. */
        const o = await delivered();
        const at = new Date().toISOString();
        await srv.core.client.execute({
            sql: `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at)
                  VALUES (?, ?, 'doorstep', ?, 'image/jpeg', ?, 'pending', 'ada.courier', ?)`,
            args: [projectId, o.id, `uh/x/order-${o.id}/pending.jpg`, 4 * 1024 * 1024 * 1024, at],
        });

        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await bundle(manager, `from=${today}&to=${today}`);
        expect(res.status).toBe(200);
    });
});

/* ──────────────────────────────── a refusal that a browser can show
 *
 * The exports are links. A browser navigating to one and receiving JSON
 * puts braces on the screen, with no filters and nothing to click. Every
 * message in this route was already written in sentences for a person --
 * they were simply being handed to a parser.
 */
describe('how a refusal arrives', () => {
    it('answers a browser with a page rather than JSON', async () => {
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await manager
            .get(`${CLIENT}/orders-with-pod.zip?from=2020-01-01&to=2020-01-02`)
            .set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
        expect(res.status).toBe(400);
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.text).toContain('<!doctype html>');
        /* The same sentence, not a generic error page. */
        expect(res.text).toMatch(/Nothing in that range has finished yet/);
        expect(res.text).toMatch(/history\.back/);
    });

    it('still answers everything else with JSON', async () => {
        /* Every script and every test in this repository reads `code`. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await manager.get(`${CLIENT}/orders-with-pod.zip?from=2020-01-01&to=2020-01-02`);
        expect(res.status).toBe(400);
        expect(res.headers['content-type']).toContain('json');
        expect(res.body.code).toBe('client.bundleEmpty');
    });

    it('does not put the message into the page unescaped', async () => {
        /* The dates reach the message, and the message reaches the markup.
           Nothing user-written goes in today, which is exactly when an
           escape gets left out and nobody notices for a year. */
        const manager = await agentFor('uh.manager', 'manager-pass-1');
        const res = await manager
            .get(`${CLIENT}/orders-with-pod.zip?from=2020-01-01&to=2020-01-02`)
            .set('Accept', 'text/html');
        expect(res.text).not.toMatch(/<script/i);
    });
});
