/* What a billing partner can and cannot do.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS IS ITS OWN FILE RATHER THAN MORE CASES IN uh-invoices.test.mjs.
 *
 * That file tests what an invoice COMES TO: a delivery billed twice, a zone
 * priced wrong, a total that moves after it was sent. This one tests who may
 * look at it, which is a different kind of failure with a different cost. An
 * invoice that is a dollar out is an argument; an invoice router that shows
 * a draft, an unbilled range or somebody else's delivery to an accounts
 * department is a disclosure, and it would be found by the client rather
 * than by us.
 *
 * test/access-matrix.test.mjs already proves who may KNOCK on every route in
 * the application, this one included, and it is the better place for that
 * question because it asks it of every route at once. What it cannot ask is
 * what the handler then does, and almost everything below is that: a 404 on
 * a draft rather than a 403, a list that is short rather than filtered in
 * the browser, a proof of delivery that is reachable through the invoice
 * that bills it and through no other number.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { readZip } from './helpers/zip.mjs';

const INVOICES = '/api/projects/uh/uh/invoices';
const ORDERS = '/api/projects/uh/uh/orders';
const RUNS = '/api/projects/uh/uh/runs';

/* A closed period well inside the contract term, so a price schedule is in
   effect and the period can never include today. */
const FROM = '2026-06-01';
const TO = '2026-06-07';

let srv;
let admin;
let finance;
let discharge;

/** supertest needs telling that an archive is binary. */
const binary = (res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
};

const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

let seq = 0;
/** A billable, delivered order inside the period. Same shape as the one in
 *  uh-invoices.test.mjs: created as a STAT because the manual endpoint takes
 *  nothing else, then moved onto the service date the period covers. */
async function billable(over = {}) {
    seq += 1;
    const { serviceDate = FROM, zip = '78215' } = over;
    const created = await admin.post(ORDERS).send({
        siteId: discharge.id, serviceType: 'stat', recipientName: `Recipient ${seq}`,
        addressLine: `${seq} Rehearsal Way`, zip, description: 'Oral solids',
        quantity: 1, externalRef: `FIN-${7000 + seq}`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const order = created.body;
    await admin.post(RUNS).send({ courierUsername: 'fin.courier', label: 'Run', orderIds: [order.id] });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Pharmacy Tech' });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'arrived' });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'delivered', signedName: 'Recipient' });
    await sql(
        `UPDATE orders SET service_date = ?, service_type = 'scheduled', received_at = ?,
             pickup_at = ?, arrived_at = ?, delivered_at = ?
         WHERE id = ?`,
        [
            serviceDate, `${serviceDate}T15:00:00.000Z`, `${serviceDate}T16:00:00.000Z`,
            `${serviceDate}T17:00:00.000Z`, `${serviceDate}T17:05:00.000Z`, order.id,
        ],
    );
    return order;
}

/** A draft over the whole period, issued. Returns the invoice as issued. */
async function issuedInvoice() {
    const opened = await admin.post(INVOICES).send({ from: FROM, to: TO });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const res = await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
}

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    discharge = (await admin.get('/api/projects/uh/uh/sites')).body.find((s) => s.code === 'discharge');

    await admin.post('/api/users').send({
        username: 'fin.courier', name: 'Fin Courier', password: 'courier-pass-1', role: 'driver',
    });
    await admin.put('/api/users/fin.courier/memberships/uh').send({ role: 'courier', settings: {} });

    /* The billing partner. `staff` at the platform level, which grants
       nothing on its own, and `finance` on the project, which is the whole
       of what they are. */
    await admin.post('/api/users').send({
        username: 'ap.partner', name: 'Accounts Payable', password: 'finance-pass-1', role: 'staff',
    });
    const member = await admin.put('/api/users/ap.partner/memberships/uh').send({ role: 'finance', settings: {} });
    expect(member.status, member.text).toBe(200);

    finance = srv.agent();
    const signedIn = await finance.post('/api/login').send({ username: 'ap.partner', password: 'finance-pass-1' });
    expect(signedIn.status, signedIn.text).toBe(200);
});
afterAll(async () => { await srv.stop(); });

/* ------------------------------------------------------------- the role */

describe('creating the login at all', () => {
    it('is a role the memberships endpoint accepts, so no script is needed', async () => {
        /* The CHECK constraint in drizzle/0073 and the zod enum are two
           separate spellings of the same list. A role that passes validation
           and then fails the insert is the failure this catches. */
        const rs = await sql("SELECT role FROM memberships WHERE role = 'finance'");
        expect(rs.rows.length).toBeGreaterThan(0);
    });

    it('is not an admin wearing a different hat', async () => {
        const me = await finance.get('/api/me/projects');
        expect(me.status).toBe(200);
        const uh = me.body.find((p) => p.code === 'uh');
        expect(uh.role).toBe('finance');
    });
});

/* ------------------------------------------------------- what they see */

describe('the list of billing periods', () => {
    let issued;
    let draftId;

    beforeAll(async () => {
        await billable();
        await billable();
        issued = await issuedInvoice();
        /* A second period, left as a draft. Distinct from the first so the
           two cannot be confused by number. */
        const opened = await admin.post(INVOICES).send({ from: '2026-06-08', to: '2026-06-14' });
        expect(opened.status, JSON.stringify(opened.body)).toBe(201);
        draftId = opened.body.id;
    });

    it('holds the invoice we sent them', async () => {
        const res = await finance.get(INVOICES);
        expect(res.status, res.text).toBe(200);
        const numbers = res.body.invoices.map((i) => i.number);
        expect(numbers).toContain(issued.number);
    });

    it('does not hold a draft, which is a number still moving', async () => {
        /* The reason is in the router: present() re-prices a draft on every
           read, so showing one to the people who pay it is showing them a
           total that will not match the document that arrives. */
        const res = await finance.get(INVOICES);
        expect(res.body.invoices.every((i) => i.status !== 'draft')).toBe(true);
    });

    it('still holds the draft for an administrator, who is preparing it', async () => {
        const res = await admin.get(INVOICES);
        expect(res.body.invoices.some((i) => i.id === draftId && i.status === 'draft')).toBe(true);
    });

    it('answers 404 on a draft opened by id, not 403', async () => {
        /* A 403 would confirm that a draft exists for that id and roughly
           when we are preparing it. The invoices they may read are listed
           for them; everything else is a number that does not resolve. */
        const res = await finance.get(`${INVOICES}/${draftId}`);
        expect(res.status).toBe(404);
    });

    it('opens the issued invoice with its lines and its total', async () => {
        const res = await finance.get(`${INVOICES}/${issued.id}`);
        expect(res.status, res.text).toBe(200);
        expect(res.body.number).toBe(issued.number);
        expect(res.body.status).toBe('issued');
        expect(res.body.lines.length).toBe(2);
        expect(res.body.total).toBe(issued.total);
        /* The count on the screen beside the summary: "4044 deliveries". */
        expect(res.body.lineCount ?? res.body.lines.length).toBe(2);
    });

    it('serves the two documents', async () => {
        const pdf = await finance.get(`${INVOICES}/${issued.id}/invoice.pdf`).buffer().parse(binary);
        expect(pdf.status).toBe(200);
        expect(pdf.headers['content-type']).toMatch(/pdf/);
        const xlsx = await finance.get(`${INVOICES}/${issued.id}/invoice.xlsx`).buffer().parse(binary);
        expect(xlsx.status).toBe(200);
    });
});

/* ------------------------------------------------- the end of its life */

describe('an invoice that has been settled or withdrawn', () => {
    it('is still readable once it is paid, by the people who paid it', async () => {
        await billable({ serviceDate: '2026-06-15' });
        const opened = await admin.post(INVOICES).send({ from: '2026-06-15', to: '2026-06-16' });
        const inv = (await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true })).body;
        const paid = await admin.post(`${INVOICES}/${inv.id}/paid`).send({});
        expect(paid.status, paid.text).toBe(200);

        const res = await finance.get(`${INVOICES}/${inv.id}`);
        expect(res.status, res.text).toBe(200);
        expect(res.body.status).toBe('paid');
        const list = await finance.get(INVOICES);
        expect(list.body.invoices.some((i) => i.id === inv.id)).toBe(true);
    });

    it('goes away when it is voided, because a withdrawn invoice is withdrawn', async () => {
        await billable({ serviceDate: '2026-06-17' });
        const opened = await admin.post(INVOICES).send({ from: '2026-06-17', to: '2026-06-18' });
        const inv = (await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true })).body;

        /* Visible first, so the assertion after the void is about the void
           and not about a fixture that never worked. */
        expect((await finance.get(`${INVOICES}/${inv.id}`)).status).toBe(200);

        const voided = await admin.post(`${INVOICES}/${inv.id}/void`).send({ reason: 'Issued against the wrong period' });
        expect(voided.status, voided.text).toBe(200);

        expect((await finance.get(`${INVOICES}/${inv.id}`)).status).toBe(404);
        const list = await finance.get(INVOICES);
        expect(list.body.invoices.some((i) => i.id === inv.id)).toBe(false);
        /* And the administrator keeps it, with the reason against it. */
        expect((await admin.get(`${INVOICES}/${inv.id}`)).status).toBe(200);
    });
});

/* --------------------------------------------------- what they cannot do */

describe('the buttons a billing partner is not shown', () => {
    let issued;
    beforeAll(async () => {
        await billable({ serviceDate: '2026-06-20' });
        const opened = await admin.post(INVOICES).send({ from: '2026-06-20', to: '2026-06-21' });
        issued = (await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true })).body;
    });

    /* The matrix proves every route in the application refuses this role.
       These four are here because they are the four on the screen, and a
       screen that hides a button is not a permission. */
    it('cannot mark one paid', async () => {
        expect((await finance.post(`${INVOICES}/${issued.id}/paid`).send({})).status).toBe(403);
    });
    it('cannot void one', async () => {
        const res = await finance.post(`${INVOICES}/${issued.id}/void`).send({ reason: 'Not mine to say' });
        expect(res.status).toBe(403);
    });
    it('cannot delete one', async () => {
        expect((await finance.delete(`${INVOICES}/${issued.id}`).send({})).status).toBe(403);
    });
    it('cannot open a draft for a period', async () => {
        const res = await finance.post(INVOICES).send({ from: '2026-06-22', to: '2026-06-23' });
        expect(res.status).toBe(403);
    });
    it('cannot put an adjustment on one', async () => {
        const res = await finance.post(`${INVOICES}/${issued.id}/adjustments`)
            .send({ description: 'Credit', amount: -10, reason: 'Because I said so' });
        expect(res.status).toBe(403);
    });

    it('cannot price a range nobody has billed', async () => {
        /* "Export without billing" prices any span of days at all, today
           included, over deliveries no invoice covers. It shared a gate with
           the documents above while that gate meant `admin`; see
           priceAnyRange in modules/uh/invoices.ts. */
        const res = await finance.get(`${INVOICES}/export.xlsx?from=${FROM}&to=${TO}`);
        expect(res.status).toBe(403);
    });

    it('cannot read the conversation about a delivery', async () => {
        /* Not a money route, and here rather than in the thread's own tests
           because this role is why the gate was written. A thread about a
           delivery is clinical. */
        const order = await billable({ serviceDate: '2026-06-24' });
        const res = await finance.get(`/api/projects/uh/uh/threads/${order.id}`);
        expect(res.status).toBe(403);
    });
});

/* ------------------------------------------------------ proof of delivery */

describe('the proof behind a billed line', () => {
    let issued;
    let billedOrder;
    let otherOrder;
    let draftId;

    beforeAll(async () => {
        billedOrder = await billable({ serviceDate: '2026-06-25' });
        const opened = await admin.post(INVOICES).send({ from: '2026-06-25', to: '2026-06-26' });
        issued = (await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true })).body;

        /* A delivery in a different period, billed on nothing this partner
           can open. */
        otherOrder = await billable({ serviceDate: '2026-06-27' });
        const second = await admin.post(INVOICES).send({ from: '2026-06-27', to: '2026-06-28' });
        draftId = second.body.id;
    });

    it('is served for a delivery the invoice charges for', async () => {
        const res = await finance
            .get(`${INVOICES}/${issued.id}/orders/${billedOrder.id}/pod.pdf`)
            .buffer().parse(binary);
        expect(res.status, res.text).toBe(200);
        expect(res.headers['content-type']).toMatch(/pdf/);
        expect(res.body.subarray(0, 4).toString('latin1')).toBe('%PDF');
    });

    it('is named for the reference the invoice billed under', async () => {
        const res = await finance
            .get(`${INVOICES}/${issued.id}/orders/${billedOrder.id}/pod.pdf`)
            .buffer().parse(binary);
        expect(res.headers['content-disposition']).toContain(billedOrder.reference ?? `FIN-${7000 + seq}`.slice(0, 3));
        expect(res.headers['content-disposition']).toContain(`proof-of-delivery-${billedOrder.id}`);
    });

    it('is not served for a delivery on some other invoice', async () => {
        /* THE CONTAINMENT, which is the reason these routes hang off the
           invoice rather than off the orders router. The set of proofs a
           billing login can reach is exactly the set we charged them for. */
        const res = await finance.get(`${INVOICES}/${issued.id}/orders/${otherOrder.id}/pod.pdf`);
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('That delivery is not on this invoice');
    });

    it('answers the same sentence for a delivery that does not exist', async () => {
        /* Three different answers here would let somebody walk the
           contract's order ids from a billing login. */
        const res = await finance.get(`${INVOICES}/${issued.id}/orders/999999/pod.pdf`);
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('That delivery is not on this invoice');
    });

    it('is not reachable through a draft, which has no billed lines', async () => {
        const res = await finance.get(`${INVOICES}/${draftId}/orders/${otherOrder.id}/pod.pdf`);
        expect(res.status).toBe(404);
    });

    it('cannot be reached through the orders router instead', async () => {
        /* The door a billing partner does not have. If this ever answers
           200, the containment above is decoration. */
        const res = await finance.get(`${ORDERS}/${billedOrder.id}/pod.pdf`);
        expect(res.status).toBe(403);
    });

    it('records that patient data left the building', async () => {
        await finance.get(`${INVOICES}/${issued.id}/orders/${billedOrder.id}/pod.pdf`).buffer().parse(binary);
        const rs = await sql(
            `SELECT detail FROM audit_events WHERE action = 'invoice.pod' ORDER BY id DESC LIMIT 1`,
        );
        expect(rs.rows.length).toBe(1);
        expect(String(rs.rows[0].detail)).toContain('containedPatientData');
    });
});

/* ------------------------------------------------------------ the bundle */

describe('every proof on one invoice', () => {
    let issued;
    let orders;
    let draftId;

    beforeAll(async () => {
        orders = [await billable({ serviceDate: '2026-07-01' }), await billable({ serviceDate: '2026-07-01' })];
        const opened = await admin.post(INVOICES).send({ from: '2026-07-01', to: '2026-07-02' });
        issued = (await admin.post(`${INVOICES}/${opened.body.id}/issue`).send({ excludeUnpriceable: true })).body;

        const second = await admin.post(INVOICES).send({ from: '2026-07-03', to: '2026-07-04' });
        draftId = second.body.id;
    });

    it('is an archive named for the invoice', async () => {
        const res = await finance.get(`${INVOICES}/${issued.id}/proofs.zip`).buffer().parse(binary);
        expect(res.status, res.text).toBe(200);
        expect(res.headers['content-type']).toMatch(/zip/);
        expect(res.headers['content-disposition']).toContain(`${issued.number}-proof-of-delivery.zip`);
    });

    it('opens, which is the only thing a bundle has to do', async () => {
        const res = await finance.get(`${INVOICES}/${issued.id}/proofs.zip`).buffer().parse(binary);
        const files = readZip(res.body);
        expect(files.length).toBeGreaterThan(0);
        for (const f of files) expect(f.data.length, f.name).toBe(f.size);
    });

    it('holds one document per billed line, foldered by pharmacy', async () => {
        const res = await finance.get(`${INVOICES}/${issued.id}/proofs.zip`).buffer().parse(binary);
        const names = readZip(res.body).map((f) => f.name);
        const pdfs = names.filter((n) => n.endsWith('.pdf'));
        expect(pdfs).toHaveLength(orders.length);
        for (const o of orders) {
            expect(pdfs.some((n) => n.includes(`proof-of-delivery-${o.id}`)), `no proof for ${o.id}`).toBe(true);
        }
        for (const n of pdfs) expect(n).toContain('/');
    });

    it('is not reachable at all on a draft, for the billing partner', async () => {
        /* They never get as far as "no lines": a draft does not resolve for
           them, which is the rule in loadOr404 and is tested above. */
        const res = await finance.get(`${INVOICES}/${draftId}/proofs.zip`);
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('Invoice not found');
    });

    it('tells an administrator on a draft what is actually wrong', async () => {
        /* The other half of the same 404. An admin CAN open the draft, so
           the refusal they get is about the bundle rather than about the
           invoice, and it says which: a draft has no billed lines because
           its lines are recomputed on every read. */
        const res = await admin.get(`${INVOICES}/${draftId}/proofs.zip`);
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('invoice.bundleEmpty');
        expect(res.body.error).toContain('Issue it first');
    });

    it('records the bundle, and how many documents were in it', async () => {
        await finance.get(`${INVOICES}/${issued.id}/proofs.zip`).buffer().parse(binary);
        const rs = await sql(
            `SELECT detail FROM audit_events WHERE action = 'invoice.proofBundle' ORDER BY id DESC LIMIT 1`,
        );
        expect(rs.rows.length).toBe(1);
        const detail = String(rs.rows[0].detail);
        expect(detail).toContain('containedPatientData');
        expect(detail).toContain(`"documents":${orders.length}`);
    });
});

describe('an invoice whose proofs do not fit in one file', () => {
    /* ── WHY THIS IS DIVIDED AND THE CLIENT BUNDLE IS REFUSED.
     *
     * University Health said the exports were incredibly large, 17 December
     * 2026, and every export is now held under 25 MB. A date range can be
     * narrowed, so the client bundle refuses and says how much to ask for.
     * An invoice cannot -- it bills what it bills -- so it is divided.
     *
     * The failure this guards against is not a large file. It is a SMALL
     * one: somebody receiving part 1 of 3, seeing a complete-looking folder
     * of proofs, and filing it as the invoice's evidence. */
    let heavy;
    let heavyOrders;
    let projectId;

    const DAY = '2026-07-05';

    beforeAll(async () => {
        heavyOrders = [
            await billable({ serviceDate: DAY }),
            await billable({ serviceDate: DAY }),
            await billable({ serviceDate: DAY }),
        ];
        projectId = Number((await sql(
            'SELECT project_id AS p FROM orders WHERE id = ?', [heavyOrders[0].id],
        )).rows[0].p);

        /* 20 MB of photographs each. The estimate takes 40% off for the
           shrinker, so each delivery weighs about 12 MB against a 25 MB
           part: two fit, the third cannot, and three deliveries become two
           parts. Chosen so the arithmetic is readable rather than so the
           fixtures are large. */
        for (const o of heavyOrders) {
            const at = new Date().toISOString();
            await sql(
                `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes,
                                    status, uploaded_by, created_at, stored_at)
                 VALUES (?, ?, 'courier_form', ?, 'image/jpeg', ?, 'stored', 'fin.courier', ?, ?)`,
                [projectId, o.id, `uh/x/order-${o.id}/courier_form/a.jpg`, 20 * 1024 * 1024, at, at],
            );
        }

        const opened = await admin.post(INVOICES).send({ from: DAY, to: '2026-07-06' });
        heavy = (await admin.post(`${INVOICES}/${opened.body.id}/issue`)
            .send({ excludeUnpriceable: true })).body;
    });

    it('says how many parts there are instead of handing over the first', async () => {
        const res = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip`);
        expect(res.status, res.text).toBe(400);
        expect(res.body.code).toBe('invoice.bundleInParts');
        expect(res.body.parts).toBeGreaterThan(1);
        expect(res.body.maxBytes).toBe(25 * 1024 * 1024);
        /* The reader has to be able to act on this without asking us. */
        expect(res.body.error).toMatch(/available in \d+ parts/);
        expect(res.body.error).toMatch(/part 1 to part \d+/);
        /* And it has to say the parts are the whole thing, or somebody
           concludes that deliveries are missing from the invoice. */
        expect(res.body.error).toMatch(/together they are the whole invoice/);
    });

    it('serves a part, named for which part it is', async () => {
        const res = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip?part=1`)
            .buffer().parse(binary);
        expect(res.status, res.text).toBe(200);
        expect(res.headers['content-disposition']).toMatch(/-part1of\d+\.zip/);
        const files = readZip(res.body);
        expect(files.length).toBeGreaterThan(0);
        for (const f of files) expect(f.data.length, f.name).toBe(f.size);
    });

    it('says inside the file which part it is, because a filename does not survive extraction', async () => {
        const res = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip?part=1`)
            .buffer().parse(binary);
        const note = readZip(res.body).find((f) => f.name === 'about-this-part.txt');
        expect(note, 'a part must carry its own note').toBeTruthy();
        const text = note.data.toString('utf8');
        expect(text).toMatch(/This is part 1 of \d+/);
        expect(text).toContain(heavy.number);
        /* The count it holds against the count the invoice bills, so the
           reader can see for themselves that nothing was dropped. */
        expect(text).toMatch(/holds \d+ of the \d+ deliveries billed/);
        expect(text).toMatch(/parts together are the whole of it/);
    });

    it('loses no delivery across the parts, and repeats none', async () => {
        /* THE ONE THAT MATTERS. Everything else here is wording; this is
           whether the invoice's evidence is still complete after being cut
           up. A split that drops a delivery is an invoice line with no
           proof behind it, found by the client and not by us. */
        const first = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip?part=1`)
            .buffer().parse(binary);
        const refusal = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip`);
        const parts = refusal.body.parts;

        const seen = [];
        for (let p = 1; p <= parts; p += 1) {
            const res = p === 1 ? first : await finance
                .get(`${INVOICES}/${heavy.id}/proofs.zip?part=${p}`).buffer().parse(binary);
            expect(res.status, `part ${p}`).toBe(200);
            for (const f of readZip(res.body)) {
                if (f.name.endsWith('.pdf')) seen.push(f.name);
            }
        }
        expect(new Set(seen).size, 'a delivery appears in two parts').toBe(seen.length);
        expect(seen).toHaveLength(heavyOrders.length);
        for (const o of heavyOrders) {
            expect(
                seen.some((n) => n.includes(`proof-of-delivery-${o.id}`)),
                `delivery ${o.id} is in no part`,
            ).toBe(true);
        }
    });

    it('refuses a part that does not exist rather than serving an empty one', async () => {
        const res = await finance.get(`${INVOICES}/${heavy.id}/proofs.zip?part=99`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invoice.bundleNoSuchPart');
        expect(res.body.parts).toBeGreaterThan(1);
    });

    it('records which part was taken, not just that a bundle was', async () => {
        /* The audit row is the record of how much patient data left here.
           "documents: 3" on a part that held one would misstate that. */
        await finance.get(`${INVOICES}/${heavy.id}/proofs.zip?part=1`).buffer().parse(binary);
        const rs = await sql(
            `SELECT detail FROM audit_events WHERE action = 'invoice.proofBundle'
              ORDER BY id DESC LIMIT 1`,
        );
        const detail = String(rs.rows[0].detail);
        expect(detail).toContain('"part":1');
        expect(detail).toMatch(/"parts":[2-9]/);
    });
});
