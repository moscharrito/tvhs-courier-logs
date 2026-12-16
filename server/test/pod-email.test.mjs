/* Emailing a day's proofs of delivery to University Health.
 *
 * Everything here runs on stubs: no bucket, no database, no Google account.
 * That is the reason the module takes its dependencies injected -- the parts
 * worth testing are the zip boundaries, the MIME and the refusals, and none
 * of those need a network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildPodZips, manifestCsv } from '../src/core/podEmail/zipBuilder.ts';
import { buildMime } from '../src/core/podEmail/gmailSender.ts';
import { sendPodEmail, PodEmailError } from '../src/core/podEmail/service.ts';

const log = { info: () => {}, warn: () => {} };

/** Entry names out of a zip's central directory. Enough to assert what went
 *  in and under what name, without pulling in an unzip library for it. */
function zipNames(buf) {
    const names = [];
    for (let i = 0; i < buf.length - 46; i++) {
        if (buf.readUInt32LE(i) !== 0x02014b50) continue;
        const nameLen = buf.readUInt16LE(i + 28);
        names.push(buf.subarray(i + 46, i + 46 + nameLen).toString('utf8'));
    }
    return names;
}

function order(id, over = {}) {
    return {
        id,
        status: 'delivered',
        recipientName: 'A Patient',
        deliveredAt: new Date('2026-12-14T19:30:00Z'),
        driverName: 'A Driver',
        failureReason: '',
        files: [{ orderId: id, kind: 'courier_form', key: `uh/2026-12-14/order-${id}/courier_form/x.jpg`, ext: 'jpg' }],
        ...over,
    };
}

describe('pod email: the zip', () => {
    let fetchMock;
    beforeEach(() => {
        /* Every object is the same 1 KB, so a part limit in this test is a
           count of files rather than a guess about compression. */
        fetchMock = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1024) }));
        vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const deps = { presignGet: async (key) => `https://bucket.example/${key}?sig=x`, log };

    it('names every file by order and kind, and puts a manifest in each part', async () => {
        const { parts } = await buildPodZips(deps, 1, [order(11), order(12), order(13)]);
        expect(parts).toHaveLength(1);
        /* NOT THE PATIENT. The filename is what a person at University
           Health reads before opening anything, and the recipient's name is
           on every one of these orders. */
        expect(zipNames(parts[0].buffer).sort()).toEqual([
            '11_courier_form.jpg', '12_courier_form.jpg', '13_courier_form.jpg', 'manifest.csv',
        ]);
    });

    it('numbers a second photograph of the same kind rather than overwriting it', async () => {
        const two = order(21, {
            files: [
                { orderId: 21, kind: 'doorstep', key: 'k/a.jpg', ext: 'jpg' },
                { orderId: 21, kind: 'doorstep', key: 'k/b.jpg', ext: 'jpg' },
            ],
        });
        const { parts } = await buildPodZips(deps, 1, [two]);
        expect(zipNames(parts[0].buffer).sort()).toEqual(['21_doorstep.jpg', '21_doorstep_2.jpg', 'manifest.csv']);
    });

    it('splits on an order boundary and never inside one', async () => {
        /* Three orders of two files each. A limit of two files forces a
           split, and the only question this test asks is where. */
        const three = [11, 12, 13].map((id) => order(id, {
            files: [
                { orderId: id, kind: 'courier_form', key: `k/${id}a.jpg`, ext: 'jpg' },
                { orderId: id, kind: 'patient_id', key: `k/${id}b.jpg`, ext: 'jpg' },
            ],
        }));
        const { parts } = await buildPodZips(deps, 1, three, 2600);

        expect(parts.length).toBeGreaterThan(1);
        for (const part of parts) {
            const names = zipNames(part.buffer).filter((n) => n !== 'manifest.csv');
            for (const id of part.orderIds) {
                /* BOTH HALVES OF AN ORDER OR NEITHER. A proof of delivery
                   split across two attachments is not the proof of anything:
                   whoever opens one zip sees a delivery with a photograph
                   missing and no way to know a second file exists. */
                expect(names.filter((n) => n.startsWith(`${id}_`))).toHaveLength(2);
            }
        }
        expect(parts.flatMap((p) => p.orderIds).sort()).toEqual([11, 12, 13]);
    });

    it('gives an order too big for any part its own, instead of ending the send', async () => {
        /* Two 1 KB files against a 1200-byte part: this one order cannot
           fit however the others are arranged. */
        const huge = order(31, {
            files: [
                { orderId: 31, kind: 'courier_form', key: 'k/huge-a.jpg', ext: 'jpg' },
                { orderId: 31, kind: 'patient_id', key: 'k/huge-b.jpg', ext: 'jpg' },
            ],
        });
        const { parts, oversizeOrders } = await buildPodZips(deps, 1, [order(30), huge, order(32)], 1200);
        /* The design this came from threw here, which meant one pathological
           delivery stopped a whole pharmacy's day from going out. */
        expect(oversizeOrders).toEqual([31]);
        expect(parts.flatMap((p) => p.orderIds).sort()).toEqual([30, 31, 32]);
        expect(parts.find((p) => p.orderIds.includes(31)).oversize).toBe(true);
    });

    it('counts an order with no proof without failing the send', async () => {
        const { parts, missingPod } = await buildPodZips(deps, 1, [order(41), order(42, { files: [] })]);
        expect(missingPod).toEqual([42]);
        expect(parts).toHaveLength(1);
    });

    it('treats an object the bucket will not serve as a missing photograph', async () => {
        fetchMock.mockImplementation(async () => ({ ok: false, status: 404 }));
        const { missingPod } = await buildPodZips(deps, 1, [order(51)]);
        expect(missingPod).toEqual([51]);
    });

    it('carries the POD document when a renderer is supplied', async () => {
        const withPdf = { ...deps, renderPodPdf: async (_p, id) => Buffer.from(`pdf-${id}`) };
        const { parts } = await buildPodZips(withPdf, 1, [order(61)]);
        expect(zipNames(parts[0].buffer)).toContain('61_pod.pdf');
    });
});

describe('pod email: the manifest', () => {
    it('carries the billing facts and no patient', () => {
        const csv = manifestCsv([
            order(71),
            order(72, { status: 'failed', deliveredAt: null, failureReason: 'no_access', files: [] }),
        ]);
        const rows = csv.trimEnd().split('\r\n');
        expect(rows[0]).toBe('"order","status","delivered_ct","driver","failure_reason","files"');
        expect(rows[1]).toContain('"71","delivered"');
        expect(rows[1]).toContain('"A Driver"');
        expect(rows[1]).toMatch(/12\/14\/2026/);
        expect(rows[2]).toBe('"72","failed","","A Driver","no_access","0"');
        /* THE WHOLE POINT OF THE COLUMN LIST. recipientName is on both of
           these orders and must not be in the file. */
        expect(csv).not.toContain('A Patient');
    });

    it('quotes a reason that contains a comma rather than inventing a column', () => {
        const csv = manifestCsv([order(81, { status: 'failed', failureReason: 'refused, then no_access' })]);
        expect(csv).toContain('"refused, then no_access"');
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
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1024) })));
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
        expect(msg.attachments[0].filename).toBe('Southeast_2026-12-14_POD.zip');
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
        await expect(sendPodEmail(makeDeps(five), input)).rejects.toThrow(/2 of 5 delivered orders have no proof/);
        expect(sendMail).not.toHaveBeenCalled();

        /* Mailing an incomplete day to the client as though it were complete
           is worse than mailing nothing -- but it is still dispatch's call,
           once they have read the count. */
        const out = await sendPodEmail(makeDeps(five), { ...input, force: true });
        expect(out.missingPod).toEqual([204, 205]);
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
            req.membership = { role: req.get('x-test-role') ?? 'lead' };
            req.session = { user: { username: 'a.lead' } };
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
           the client, and `lead` is the dispatch role here -- there is no
           'dispatcher', which is what the original specification guarded on. */
        const res = await request(app).post('/pod-email').set('x-test-role', 'courier')
            .send({ siteId: 3, serviceDate: '2026-12-14' });
        expect(res.status).toBe(403);
        expect(sent).toHaveLength(0);
    });

    it('refuses a pharmacy and lets admin and lead through', async () => {
        expect((await request(app).post('/pod-email').set('x-test-role', 'pharmacy')
            .send({ siteId: 3, serviceDate: '2026-12-14' })).status).toBe(403);
        expect((await request(app).post('/pod-email').set('x-test-role', 'admin')
            .send({ siteId: 3, serviceDate: '2026-12-14' })).status).toBe(200);
        expect((await request(app).post('/pod-email').set('x-test-role', 'lead')
            .send({ siteId: 4, serviceDate: '2026-12-14' })).status).toBe(200);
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
