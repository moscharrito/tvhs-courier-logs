import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { requestId } from '../src/core/http/request.ts';
import express from 'express';
import request from 'supertest';
import { createHealthRouter } from '../src/core/http/health.ts';

let srv;
beforeAll(async () => { srv = await startServer(); });
afterAll(async () => { await srv.stop(); });

const requestLogs = () => srv.logs.filter((l) => l.msg === 'request');

describe('the POD email part size it reports', () => {
    /* ── WHY THIS IS ON /health AT ALL, 18 December 2026.
     *
     * MAIL_MAX_MESSAGE_MB is set in a dashboard, and there was no way to
     * confirm from outside that it had landed. A mistyped KEY is not an
     * error -- it is an absent variable, and an absent variable is the
     * default -- so a correct setting and a typo looked identical.
     *
     * That matters more here than for most settings because of WHEN the
     * cap is used: too high and the day is fetched from the bucket,
     * compressed, zipped and attached, and only THEN refused by the SMTP
     * server, with nothing sent and a minute of work thrown away. */
    const keep = process.env['MAIL_MAX_MESSAGE_MB'];
    afterEach(() => {
        if (keep === undefined) delete process.env['MAIL_MAX_MESSAGE_MB'];
        else process.env['MAIL_MAX_MESSAGE_MB'] = keep;
    });

    const health = async () => {
        const app = express();
        app.use(createHealthRouter({ client: srv.core.client }));
        return request(app).get('/health');
    };

    it('says the number is the default when nobody set one', async () => {
        delete process.env['MAIL_MAX_MESSAGE_MB'];
        const res = await health();
        expect(res.body.podEmailPartMb).toMatch(/^25 \(default;/);
        expect(res.body.podEmailPartMb).toContain('MAIL_MAX_MESSAGE_MB');
    });

    it('reports the figure a person typed, not the bytes underneath', async () => {
        /* 32 is Hostinger Email on a Business plan: 35 MB a message and 25
           MB an attachment, so the part is built to fit under both. The
           splitter works in payload bytes; nobody reads a support page in
           payload bytes. */
        process.env['MAIL_MAX_MESSAGE_MB'] = '32';
        const res = await health();
        expect(res.body.podEmailPartMb).toBe('32');
    });

    it('SAYS SO when a value was set and could not be used', async () => {
        /* The case that looks exactly like success in a dashboard: the
           variable is there, it is wrong, and maxPartBytesFromEnv falls
           back rather than refusing to boot -- which is right, because a
           server down over a typo is worse, but it must not be silent. */
        process.env['MAIL_MAX_MESSAGE_MB'] = '900';
        const res = await health();
        expect(res.body.podEmailPartMb).toContain('was not usable');
        expect(res.body.podEmailPartMb).toContain('900');
    });

    it('never says what the mailbox or its password are', async () => {
        process.env['MAIL_MAX_MESSAGE_MB'] = '32';
        const res = await health();
        expect(JSON.stringify(res.body)).not.toMatch(/secret|token|password|@/i);
    });
});

describe('GET /health', () => {
    it('is public and reports the database, migrations, uptime and version', async () => {
        const res = await srv.agent().get('/health');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ status: 'ok', db: 'ok' });
        expect(res.body.migrations).toBeGreaterThanOrEqual(5);
        expect(typeof res.body.uptimeSeconds).toBe('number');
        expect(res.body.version).toMatch(/^\d+\.\d+\.\d+/);
        expect(JSON.stringify(res.body)).not.toMatch(/secret|token|password|file:/i);
    });

    it('says whether the background timers are running', async () => {
        /* "Is unclaimed work actually being escalated" could previously only
           be answered by scrolling a host's log for one boot line, and an
           environment variable that silently failed to arrive is exactly the
           kind of fault that stays undetected for weeks. The thing it
           switches off is a promise made to a hospital. */
        const res = await srv.agent().get('/health');
        expect(res.body.scheduler).toBeTruthy();
        // Tests start without an interval, so it reports the honest answer.
        expect(res.body.scheduler.sweep).toBe('off');
        expect(res.body.scheduler.mail).toBe('off');
        /* Texting was reported nowhere but the boot log, so "are patients
           being told anything" could not be answered without the Render
           dashboard open. */
        expect(res.body.scheduler.sms).toBe('off');
        /* Off means a doorstep delivery is refused outright rather than
           recorded without its photograph. The blueprint no longer records
           whether this is on, so this endpoint is where it is answered. */
        expect(res.body.files).toBe('off');
    });

    it('reports the interval when the sweep is switched on', async () => {
        /* The router directly rather than a second booted server: the test
           helper allows one per file, and the thing worth pinning here is the
           mapping from configuration to the word somebody reads over curl. */
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client,
            version: '1.2.3',
            sweepIntervalSeconds: 120,
            mailConfigured: true,
            filesConfigured: true,
            smsConfigured: true,
        }));
        const res = await request(app).get('/health');
        expect(res.body.scheduler).toEqual({ sweep: 'every 120s', mail: 'configured', sms: 'configured' });
        expect(res.body.files).toBe('configured');
    });

    /* ─────────────────────────────────────────────────────────────────────
     * "configured" IS NOT AN ANSWER, AND IT COST A SECOND EVENING.
     *
     * It is the third time this endpoint has had this exact fault. `files`
     * read "configured" for weeks against a bucket refusing every upload.
     * `mail` read "configured, nothing sent yet" for a day while SES
     * answered 403 to everything. Then on 22 November the first real test of
     * patient texting sent nothing at all and this field said "configured"
     * -- true, and meaning only that three Twilio values were present.
     *
     * What was actually stopping it was patientSms.paused, which defaults to
     * TRUE and lives in the database. Nothing on this endpoint, in any log
     * or on any screen distinguished that from a quiet afternoon.
     * ───────────────────────────────────────────────────────────────────── */
    it('lets the sms queue answer for itself, the way mail does', async () => {
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client,
            version: '1.2.3',
            smsConfigured: true,
            smsRecent: async () => 'PAUSED for every project -- nothing is queued and nothing will send: 0 sent, 0 waiting',
        }));
        const res = await request(app).get('/health');
        expect(res.body.scheduler.sms).toContain('PAUSED');
    });

    it('still says configured when nothing can tell it more', async () => {
        /* The callers that predate the field, and the test fixtures written
           as literals. Without this they would publish the word "undefined"
           on an unauthenticated endpoint -- the trap mailAttempts already
           has a note about. */
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', smsConfigured: true,
        }));
        expect((await request(app).get('/health')).body.scheduler.sms).toBe('configured');
    });

    it('does not fail the endpoint when the queue cannot be read', async () => {
        /* Same contract as mailState. A health check that 500s because one
           extra query was slow is worse than one that says less -- and on
           Render a 500 here is what takes the instance out of rotation. */
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client,
            version: '1.2.3',
            smsConfigured: true,
            smsRecent: async () => { throw new Error('libsql is having a moment'); },
        }));
        const res = await request(app).get('/health');
        expect(res.status).toBe(200);
        expect(res.body.scheduler.sms).toBe('configured');
        expect(JSON.stringify(res.body)).not.toContain('having a moment');
    });

    /* ─────────────────────────────────────────────────────────────────────
     * WHICH CODE IS ACTUALLY RUNNING.
     *
     * `version` is package.json's, and it has read 1.0.0 across every deploy
     * this year. So confirming that a push had gone out meant arguing from
     * uptime -- the process restarted ninety seconds after it, so it is
     * probably it -- which is circumstantial exactly when it matters, on a
     * change with no visible effect in the browser.
     * ───────────────────────────────────────────────────────────────────── */

    it('names the commit it was built from', async () => {
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', commit: 'abc123def456',
        }));
        const res = await request(app).get('/health');
        expect(res.body.commit).toBe('abc123def456');
    });

    it('says unknown rather than leaving the field out when nothing said', async () => {
        /* A deploy that lost the variable must look different from an older
           build of this endpoint that never had the field. Absent, the two
           read identically and the wrong one gets believed. */
        const app = express();
        app.use(createHealthRouter({ client: srv.core.client, version: '1.2.3' }));
        const res = await request(app).get('/health');
        expect(res.body).toHaveProperty('commit');
        expect(res.body.commit).toBe('unknown');

        const blank = express();
        blank.use(createHealthRouter({ client: srv.core.client, version: '1.2.3', commit: '' }));
        expect((await request(blank).get('/health')).body.commit).toBe('unknown');
    });

    it('carries no more than a commit id, which names nothing about the host', async () => {
        /* The endpoint's own rule: facts about this process, never a
           hostname, a bucket, a region, an address or anything from a row.
           A bare hash passes it; a branch name or a repository URL would
           not, so neither is read. */
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', commit: 'abc123def456',
        }));
        const body = JSON.stringify((await request(app).get('/health')).body);
        expect(body).not.toMatch(/github|git@|https?:\/\/|refs\/|branch/i);
    });

    /* ─────────────────────────────────────────────────────────────────────
     * THE DAY A DEAD MAILER LOOKED LIKE A QUIET SUNDAY.
     *
     * Production ran with SES answering 403 to every send -- the credentials
     * were refused, so no password reset code could reach anybody -- and
     * this endpoint said "configured, nothing sent yet" the whole time.
     * mailConfigured only means the values are present; mailRecent counts
     * notification rows that FINISHED and a refused send leaves its row
     * pending; and a reset code is not a notification row at all.
     *
     * What found it was somebody testing the reset form, which is the "one
     * line in a log" problem the sms and tracking fields exist to end.
     * ───────────────────────────────────────────────────────────────────── */
    const withMail = (attempts, recent = 'configured, nothing sent yet', configured = true) => {
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client,
            version: '1.2.3',
            mailConfigured: configured,
            mailRecent: async () => recent,
            mailAttempts: () => attempts,
        }));
        return request(app).get('/health');
    };

    it('says a mailer SES is refusing is refusing, not quiet', async () => {
        const res = await withMail({ attempted: 2, failing: 2, lastError: '403 AccessDeniedException', lastAttemptAt: new Date().toISOString() });
        expect(res.body.scheduler.mail).toMatch(/^REFUSING EVERY SEND/);
        /* The error TYPE, because it names the job: a wrong key id, a wrong
           secret and a missing ses:SendEmail are all 403 and all different
           work. The precedent is the files field reporting S3's own code. */
        expect(res.body.scheduler.mail).toContain('403 AccessDeniedException');
        expect(res.body.scheduler.mail).toContain('2 in a row');
    });

    it('puts the refusal ahead of the row count, which cannot know about it', async () => {
        /* A reset code is not a notification row, so outbox.ts would answer
           "nothing sent yet" however many resets SES had just thrown out. */
        const res = await withMail(
            { attempted: 9, failing: 9, lastError: '403 SignatureDoesNotMatch', lastAttemptAt: new Date().toISOString() },
            'configured, nothing sent yet',
        );
        expect(res.body.scheduler.mail).not.toContain('nothing sent yet');
        expect(res.body.scheduler.mail).toContain('SignatureDoesNotMatch');
    });

    it('stops describing a cleared-away failure in the present tense', async () => {
        /* `failing` only returns to zero when a send SUCCEEDS. Clear away
           the queue that was failing and nothing is attempted at all, so
           the count freezes and this line went on announcing "REFUSING
           EVERY SEND: 25 in a row" over a mailer nobody was asking to send
           anything. That happened, and the obvious reading was that the
           clearing had not worked. */
        const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const res = await withMail({
            attempted: 25, failing: 25, lastError: '400 MessageRejected', lastAttemptAt: anHourAgo,
        });
        expect(res.body.scheduler.mail).not.toMatch(/REFUSING EVERY SEND/);
        expect(res.body.scheduler.mail).toMatch(/last send refused 60 minutes ago/);
        expect(res.body.scheduler.mail, 'still says what it was').toContain('400 MessageRejected');
        expect(res.body.scheduler.mail, 'and that nothing has been tried since').toContain('nothing tried since');
    });

    it('still shouts while the refusals are actually happening', async () => {
        /* The other half. A mailer failing right now must not be softened
           into a historical note, which would be the same mistake wearing
           the opposite hat. */
        const justNow = new Date(Date.now() - 60 * 1000).toISOString();
        const res = await withMail({
            attempted: 25, failing: 25, lastError: '400 MessageRejected', lastAttemptAt: justNow,
        });
        expect(res.body.scheduler.mail).toMatch(/^REFUSING EVERY SEND/);
    });

    /* ──────── AND WHAT THE TYPE DOES NOT SAY, WHICH COST DAYS ───────────
     *
     * Production spent days reporting `400 MessageRejected` and nothing
     * else, reaching 9,550 consecutive refusals. That one string is an
     * unverified sender, OR the sandbox refusing a recipient, OR a custom
     * MAIL FROM domain with no MX record -- three faults, three different
     * places to go, and the field named none of them. SES says which in a
     * sentence the mailer was discarding on every attempt.
     */
    it('prints what the provider actually said, after the type', async () => {
        const res = await withMail({
            attempted: 9550,
            failing: 9550,
            lastError: '400 MessageRejected',
            lastDetail: 'MAIL FROM domain is not verified.',
            lastAttemptAt: new Date(Date.now() - 60 * 1000).toISOString(),
        });
        /* The type still leads: it is the stable handle somebody greps for
           and it is what every earlier report was written against. */
        expect(res.body.scheduler.mail).toMatch(/^REFUSING EVERY SEND: 400 MessageRejected/);
        expect(res.body.scheduler.mail).toContain('MAIL FROM domain is not verified.');
    });

    it('says the same thing on a refusal that has gone cold', async () => {
        const res = await withMail({
            attempted: 25,
            failing: 25,
            lastError: '400 MessageRejected',
            lastDetail: 'Email address is not verified: <the sender>',
            lastAttemptAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        });
        expect(res.body.scheduler.mail).toMatch(/last send refused 60 minutes ago/);
        expect(res.body.scheduler.mail).toContain('<the sender>');
    });

    it('prints nothing rather than the word undefined when there is no sentence', async () => {
        /* mailAttempts is a function the caller supplies, so a mailer from
           before this field existed hands back undefined for it -- as every
           fixture above this line still does, deliberately. A `!== null`
           check would have published the word "undefined" on an endpoint
           that needs no password. */
        const res = await withMail({
            attempted: 25, failing: 25, lastError: '400 MessageRejected',
            lastAttemptAt: new Date(Date.now() - 60 * 1000).toISOString(),
        });
        expect(res.body.scheduler.mail).not.toContain('undefined');
        expect(res.body.scheduler.mail).toBe('REFUSING EVERY SEND: 400 MessageRejected (25 in a row)');
    });

    it('stops saying it the moment one send works', async () => {
        const res = await withMail({ attempted: 4, failing: 0, lastError: null, lastAttemptAt: new Date().toISOString() });
        expect(res.body.scheduler.mail).not.toMatch(/REFUSING/);
        /* And "nothing sent yet" would now be false: this process has put
           four through and they were accepted. */
        expect(res.body.scheduler.mail).toBe('configured, 4 sent this boot');
    });

    it('leaves "nothing sent yet" alone when nothing has in fact been tried', async () => {
        /* A quiet Sunday is still a real answer and must not read as a
           fault. The whole point is telling the two apart. */
        const res = await withMail({ attempted: 0, failing: 0, lastError: null, lastAttemptAt: null });
        expect(res.body.scheduler.mail).toBe('configured, nothing sent yet');
    });

    it('does not contradict itself when the sweep has sent something recently', async () => {
        const res = await withMail({ attempted: 3, failing: 0, lastError: null, lastAttemptAt: new Date().toISOString() }, 'sending');
        expect(res.body.scheduler.mail).toBe('sending');
    });

    it('still says off when email is not configured at all', async () => {
        /* available is checked first and nothing below can override it: a
           mailer with no credentials has not been refused, it has not been
           asked. */
        const res = await withMail({ attempted: 0, failing: 0, lastError: null, lastAttemptAt: null }, 'sending', false);
        expect(res.body.scheduler.mail).toBe('off');
    });

    it('names the fault without naming the endpoint, the key or the recipient', async () => {
        /* The rule at the top of health.ts. An AWS error type is a fixed
           string from a published list; a hostname, a region, an address and
           a key id are not allowed on a public endpoint at any time. */
        const res = await withMail({ attempted: 1, failing: 1, lastError: 'could not reach SES', lastAttemptAt: new Date().toISOString() });
        const body = JSON.stringify(res.body);
        expect(res.body.scheduler.mail).toContain('could not reach SES');
        expect(body).not.toMatch(/amazonaws|\.com|@|us-[a-z]+-\d|AKIA/i);
    });

    it('says whether the query planner has the statistics it needs', async () => {
        /* Those statistics decide whether the order detail page reads four
           custody rows or walks every event in the project: 0.5 ms against
           84 ms on a month of volume. PRAGMA optimize is allowed to fail on a
           hosted database and does so silently, so the only answer to "is the
           planner guessing?" was one line in a boot log, which is no answer
           at all to anybody without the dashboard. Same reason sms is here. */
        const res = await srv.agent().get('/health');
        expect(['ok', 'missing', 'unknown']).toContain(res.body.statistics);
    });

    it('reports unknown rather than ok before the first optimise has run', async () => {
        /* The boot ordering: the health router is built before the first
           optimise reports, so there is a window with no answer. Saying "ok"
           in it would be a guess, and a guess is what this field exists to
           remove. */
        const app = express();
        app.use(createHealthRouter({ client: srv.core.client, version: '1.2.3' }));
        const res = await request(app).get('/health');
        expect(res.body.statistics).toBe('unknown');
    });

    it('reports what the last optimise found, not what it hopes', async () => {
        const app = express();
        let state = 'ok';
        app.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', statistics: () => state,
        }));
        expect((await request(app).get('/health')).body.statistics).toBe('ok');
        state = 'missing';
        expect((await request(app).get('/health')).body.statistics).toBe('missing');
    });

    it('says whether a courier can be tracked at all, because off is silent', async () => {
        /* The failure this closes. With no retention period the ingest
           endpoint refuses every batch with 503 tracking.retentionUndecided,
           and trace.ts treats that as a PERMANENT stop -- so tracking does
           not degrade, it silently does not exist. render.yaml declaring the
           variable is not proof the running process received it, and the only
           thing that said otherwise was a line in the boot log. */
        const app = express();
        app.use(createHealthRouter({ client: srv.core.client, version: '1.2.3' }));
        expect((await request(app).get('/health')).body.tracking).toMatch(/^off/);

        const on = express();
        on.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', trackingRetentionDays: 7,
        }));
        const body = (await request(on).get('/health')).body;
        expect(body.tracking).toMatch(/^on/);
        /* The number matters: "on" without it would be the same empty
           reassurance that files: "configured" gave for weeks. */
        expect(body.tracking).toMatch(/7 days/);
    });

    it('says only the one word, never which tables', async () => {
        /* The rule at the top of health.ts forbids a count of anything in the
           database or any word that came from a row. Which tables lack
           statistics is both: a count, and a map of the schema. The boot log
           keeps that detail for whoever holds the log. */
        const app = express();
        app.use(createHealthRouter({
            client: srv.core.client, version: '1.2.3', statistics: () => 'missing',
        }));
        const body = JSON.stringify((await request(app).get('/health')).body);
        for (const table of ['custody_events', 'run_stops', 'orders', 'packages']) {
            expect(body).not.toContain(table);
        }
    });

    it('never puts a hostname, a region or an address on a public endpoint', async () => {
        /* The rule for this endpoint is not "is it secret" but "would I be
           content to see this in a pastebin". A service name plus a region is
           a map for somebody. */
        const res = await srv.agent().get('/health');
        const body = JSON.stringify(res.body);
        expect(body).not.toMatch(/amazonaws|\.com|@|us-[a-z]+-\d|bucket|AKIA/i);
    });

    it('answers 503 degraded when the database is unreachable', async () => {
        const client = srv.core.client;
        const original = client.execute.bind(client);
        client.execute = async () => { throw new Error('connection lost'); };
        try {
            const res = await srv.agent().get('/health');
            expect(res.status).toBe(503);
            expect(res.body).toMatchObject({ status: 'degraded', db: 'error', migrations: null });
        } finally {
            client.execute = original;
        }
        expect((await srv.agent().get('/health')).status).toBe(200);
    });

    it('is not redirected or caught by the shell fallback', async () => {
        const res = await srv.agent().get('/health').redirects(0);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/json/);
    });
});

describe('request id', () => {
    it('generates a UUID and echoes it on the response', async () => {
        const res = await srv.agent().get('/api/config');
        expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('honours a sane client-supplied X-Request-Id and rejects a hostile one', async () => {
        const ok = await srv.agent().get('/api/config').set('X-Request-Id', 'trace-abc-123456');
        expect(ok.headers['x-request-id']).toBe('trace-abc-123456');
        const bad = await srv.agent().get('/api/config').set('X-Request-Id', '<script>alert(1)</script>');
        expect(bad.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
        expect(requestId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
        expect(requestId('short')).toMatch(/^[0-9a-f-]{36}$/);
        expect(requestId('a'.repeat(200))).toMatch(/^[0-9a-f-]{36}$/);
    });
});

describe('structured request log', () => {
    it('writes one JSON record per request with method, path, status, duration, actor and id, but never the query string', async () => {
        const admin = await srv.login('admin');
        const before = requestLogs().length;
        const res = await admin.get('/api/audit?username=secret.person&limit=1');
        const line = requestLogs().slice(before).find((l) => l.path === '/api/audit');
        expect(line).toBeTruthy();
        expect(line).toMatchObject({ level: 'info', msg: 'request', method: 'GET', path: '/api/audit', status: 200, user: 'admin', app: 'izy-ops', env: 'test' });
        expect(line.req).toBe(res.headers['x-request-id']);
        expect(typeof line.ms).toBe('number');
        expect(line.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(JSON.stringify(line)).not.toContain('secret.person');
    });

    it('logs the full path of a mounted module route, not the path inside the router', async () => {
        // Express rewrites req.url as it descends into a mounted router, so a
        // path read on finish would say "/" for every module endpoint.
        const admin = await srv.login('admin');
        const before = requestLogs().length;
        await admin.get('/api/projects/uh/uh/sites');
        const line = requestLogs().slice(before).find((l) => l.method === 'GET' && l.status === 200 && l.path.includes('/uh/sites'));
        expect(line, 'no log line carried the full mounted path').toBeTruthy();
        expect(line.path).toBe('/api/projects/uh/uh/sites');
    });

    it('logs 4xx as warn, 5xx as error, and /health at debug', async () => {
        await srv.agent().get('/api/session');           // 401
        await srv.agent().get('/api/_test/error');       // 500
        await srv.agent().get('/health');
        const lines = requestLogs();
        expect(lines.find((l) => l.path === '/api/session' && l.status === 401).level).toBe('warn');
        expect(lines.find((l) => l.path === '/api/_test/error').level).toBe('error');
        expect(lines.find((l) => l.path === '/health').level).toBe('debug');
    });
});

describe('what /health says about driving-distance routing', () => {
    it('reports it off on a server with no credentials, which is this one', async () => {
        /* THROUGH THE BOOTED SERVER, not a router assembled here, because
           what could break is the wiring: the optimizer is built in
           legacy.ts and had to move ABOVE the health router to be reported
           by it. A hand-built router would pass whatever this test handed
           it and prove nothing about that. */
        const res = await srv.agent().get('/health');
        expect(res.status).toBe(200);
        /* ── AND IT SAYS WHICH WAY IT IS OFF, SINCE 28 NOVEMBER 2026.
         *
         * It read exactly "off" before, which is true of four different
         * situations and distinguishes none of them -- and the one that
         * actually happened in production, a variable name that did not
         * match so nothing was set at all, is also the one the config
         * warning stays silent about. An evening went into reading logs
         * that had nothing in them. */
        expect(res.body.routing).toMatch(/^off -- /);
        /* The names, so somebody can compare them against the dashboard
           without holding this repository open. */
        expect(res.body.routing).toContain('GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID');
        expect(res.body.routing).toContain('GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY');
    });

    it('puts no credential on an endpoint that needs no login', async () => {
        /* /health is unauthenticated. The routing line can carry Google's
           own refusal text, which is why it is worth saying out loud that
           nothing from the service account may travel with it. */
        const body = JSON.stringify((await srv.agent().get('/health')).body);
        for (const leak of ['PRIVATE KEY', 'iam.gserviceaccount', 'oauth2.googleapis']) {
            expect(body, `${leak} reached an unauthenticated endpoint`).not.toContain(leak);
        }
        /* THE NAMES ARE PUBLIC AND THE VALUES ARE NOT, which is the whole
           line this endpoint walks now that it names variables. render.yaml
           is in a public repository, so the names below give nothing away;
           a project id, a service account or a key would. Asserted rather
           than trusted, because the obvious next edit to that message is to
           name the project or the service account alongside the variable
           and be helpful. */
        expect(body).not.toMatch(/BEGIN [A-Z ]*PRIVATE/);
        expect(body).not.toMatch(/"routing":"[^"]*@/);
    });
});
