/* ── THE TEST THAT WAS MISSING, 18 December 2026.
 *
 * core/podEmail/deps.ts is the one piece of the POD email module that
 * touches the database, and it was the one piece with no test -- by
 * design: "nothing here makes a decision; it fetches." Every service test
 * handed in a stub `db`, and SQL a stub answers is SQL that is never
 * parsed. So loadPodOrders named two columns the orders table does not
 * have, 3,474 tests passed, and every press of "Email PODs to UH" since
 * the feature shipped failed in under ten seconds with "Internal server
 * error".
 *
 * These run the real statements against the real schema. That is the only
 * check that can catch a column name, and it is cheap: one server, one
 * order, one file row.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { createPodEmailDeps } from '../src/core/podEmail/deps.ts';

const UH = '/api/projects/uh/uh';
let srv, admin, deps, projectId, siteId;

const sql = (s, args = []) => srv.core.client.execute({ sql: s, args });

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    projectId = Number((await sql(`SELECT id FROM projects WHERE code = 'uh'`)).rows[0].id);
    siteId = (await admin.get(`${UH}/sites`)).body[0].id;
    deps = createPodEmailDeps({
        client: srv.core.client,
        /* A bucket is not what is under test; presignGet is never called
           here. The real FileStorage throws FilesUnavailableError without
           one, which is the behaviour every other caller gets. */
        storage: { presignDownload: () => ({ url: 'https://bucket.example/unused' }) },
        sendMail: async () => ({ messageId: 'unused' }),
        log: { info() {}, warn() {} },
    });
});
afterAll(async () => { await srv?.stop(); });

/** One order on the site, finished in the given state, on the given day. */
async function finished(status, serviceDate, over = {}) {
    const made = await admin.post(`${UH}/orders`).send({
        siteId,
        serviceType: 'adhoc',
        recipientName: 'Rehearsal Patient',
        recipientPhone: '(210) 555-0100',
        addressLine: '3177 Stagecraft Ln',
        city: 'San Antonio',
        state: 'TX',
        zip: '78215',
        externalRef: 'ZZ-REF-7',
        ...over,
    });
    expect(made.status, made.text).toBe(201);
    const id = made.body.id;
    await sql(
        `UPDATE orders SET status = ?, service_date = ?, delivered_at = ?, failure_reason = ?,
                           assigned_to_username = 'admin' WHERE id = ?`,
        [status, serviceDate,
         status === 'delivered' ? '2026-12-18T20:15:00.000Z' : null,
         status === 'failed' ? 'Nobody home after two attempts' : '',
         id],
    );
    return id;
}

describe('loadPodOrders runs against the real schema', () => {
    it('selects a delivered order with the columns the document needs', async () => {
        /* THE ASSERTION THAT MATTERS IS THAT THIS DOES NOT THROW. Everything
           after it is the shape; the throw was the bug. */
        const id = await finished('delivered', '2026-12-01');
        const rows = await deps.loadPodOrders(projectId, siteId, '2026-12-01');
        const mine = rows.find((r) => r.id === id);
        expect(mine, JSON.stringify(rows)).toBeDefined();
        expect(mine).toMatchObject({
            status: 'delivered',
            recipientName: 'Rehearsal Patient',
            reference: 'ZZ-REF-7',
            failureReason: '',
            files: [],
        });
        expect(mine.deliveredAt).toBeInstanceOf(Date);
        expect(mine.deliveryAddress).toBe('3177 Stagecraft Ln, San Antonio, 78215');
        /* COALESCE(u.name, username, ''): the admin user has a name. */
        expect(typeof mine.driverName).toBe('string');
    });

    it('selects a failed order and carries its reason', async () => {
        const id = await finished('failed', '2026-12-02');
        const rows = await deps.loadPodOrders(projectId, siteId, '2026-12-02');
        const mine = rows.find((r) => r.id === id);
        expect(mine).toMatchObject({ status: 'failed', failureReason: 'Nobody home after two attempts', deliveredAt: null });
    });

    it('attaches the stored files of fetchable kinds, in order', async () => {
        /* The second statement in that function, also never run before. */
        const id = await finished('delivered', '2026-12-03');
        const seed = (kind, key, status = 'stored') => sql(
            `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
             VALUES (?, ?, ?, ?, 'image/jpeg', 1000, ?, 'admin', '2026-12-03T18:00:00.000Z', '2026-12-03T18:00:01.000Z')`,
            [projectId, id, kind, key, status],
        );
        await seed('courier_form', `uh/order-${id}/courier_form/a.jpg`);
        await seed('doorstep', `uh/order-${id}/doorstep/b.jpg`);
        await seed('signature', `uh/order-${id}/signature/c.png`);   // not a fetchable kind
        await seed('courier_form', `uh/order-${id}/courier_form/d.jpg`, 'pending'); // not stored

        const mine = (await deps.loadPodOrders(projectId, siteId, '2026-12-03')).find((r) => r.id === id);
        expect(mine.files.map((f) => [f.kind, f.ext])).toEqual([['courier_form', 'jpg'], ['doorstep', 'jpg']]);
        expect(mine.files[0]).toMatchObject({ orderId: id, contentType: 'image/jpeg' });
    });

    it('selects exactly the statuses invoicing counts, and no others', async () => {
        /* The comment above the query says the document and the invoice
           must agree on the set. An assigned order is on neither. */
        const gone = await finished('delivered', '2026-12-04');
        const open = await finished('assigned', '2026-12-04');
        const ids = (await deps.loadPodOrders(projectId, siteId, '2026-12-04')).map((r) => r.id);
        expect(ids).toContain(gone);
        expect(ids).not.toContain(open);
    });

    it('returns nothing, not an error, for a day with no finished order', async () => {
        expect(await deps.loadPodOrders(projectId, siteId, '2031-01-01')).toEqual([]);
    });
});

describe('siteName runs against the real schema', () => {
    it('names a site in the project', async () => {
        expect(typeof await deps.siteName(projectId, siteId)).toBe('string');
    });
    it('throws for a site that is not there, rather than returning "undefined"', async () => {
        await expect(deps.siteName(projectId, 999999)).rejects.toThrow(/not found/);
    });
});
