/* Boots the legacy TVHS server (server/server.js) with core services injected.
 *
 * Shared by src/index.ts and the test harness so both wire the legacy app the
 * same way:
 *   1. register the session middleware on the legacy bridge,
 *   2. require server.js (which pulls the middleware from the bridge at load
 *      and kicks off its bootstrap-user sync),
 *   3. mount the core routers on the legacy app.
 *
 * Migrations must already have run against `database`. */

import path from 'node:path';
import fs from 'node:fs';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { Server } from 'http';
import type { Client } from '@libsql/client';
import type { Config } from './config';
import type { Database } from './db/client';
import { createSessionMiddleware, type SessionStore } from './core/auth/sessions';
import { createCoreAuthRouter } from './core/auth/routes';
import { createUsersRouter } from './core/users/routes';
import { createDevicesRouter } from './core/auth/devices';
import { createAuditMiddleware, type AuditLog } from './core/audit/audit';
import { createAuditRouter } from './core/audit/routes';
import { Logger } from './core/http/logger';
import { createRequestMiddleware } from './core/http/request';
import { errorFields } from './core/http/logger';
import { securityHeadersFor } from './core/http/security';
import { createCompressionMiddleware } from './core/http/compress';
import { createAuthThrottles, tooManyAttempts } from './core/auth/throttle';
import { createRetentionRouter } from './core/retention/routes';
import { startRetentionSweep } from './core/retention/sweep';
import { startScheduler, type Scheduler } from './core/scheduler';
import { createMailer } from './core/notify/ses';
import { createTexter } from './core/notify/twilio';
import { createSesWebhookRouter } from './core/notify/suppressions';
import { createTwilioWebhookRouter } from './core/notify/twilio-webhooks';
import { startOptimize } from './db/optimize';
import { createGoogleProvider } from './core/geo/google';
import { createAwsLocationProvider } from './core/geo/aws-location';
import { scopedTo, unavailableProvider, type GeoScope } from './core/geo/provider';
import { createGeoLookup } from './core/geo/lookup';
import { createGeocodeRouter } from './modules/uh/geocode';
import { createDiscrepancyRouter } from './modules/uh/discrepancies';
import { createGoLiveRouter } from './modules/uh/go-live';
import { createOrderMessagesRouter } from './modules/uh/order-messages';
import { MIGRATIONS_FOLDER } from './db/migrate';
import { todayIn } from './core/dates';
import { createHealthRouter, type StatisticsState } from './core/http/health';
import { createPrivacyRouter } from './core/http/privacy';
import { apiNotFound, createErrorHandler } from './core/http/errors';
import { createRequireProject } from './core/projects/middleware';
import { createProjectSettingsRouter } from './core/projects/settings-routes';
import { createSitesRouter } from './modules/uh/sites';
import { createPricingRouter } from './modules/uh/pricing-routes';
import { createImportsRouter, MAX_UPLOAD_BYTES } from './modules/uh/imports';
import { createListDropsRouter, MAX_DROP_BYTES } from './modules/uh/list-drops';
import { createPatientRepliesRouter } from './modules/uh/patient-replies';
import { createPatientTextsRouter } from './modules/uh/patient-texts';
import { createOrdersRouter } from './modules/uh/orders';
import { createReattemptRouter } from './modules/uh/reattempt';
import { createStopRouter } from './modules/uh/stop';
import { createPodEmailRouter, podEmailErrors } from './modules/uh/pod-email';
import { createPodEmailDeps } from './core/podEmail/deps';
import { createGmailSender, gmailSenderFromEnv } from './core/podEmail/gmailSender';
import { createSmtpSender, smtpSenderFromEnv } from './core/podEmail/smtpSender';
import { createRunsRouter } from './modules/uh/runs';
import { createOptimizer, unavailableOptimizer } from './core/routing/google-route-optimization';
import { createSortRouter } from './modules/uh/sort';
import { createDriverRecordsRouter } from './modules/uh/driver-records';
import { createReturnsRouter } from './modules/uh/returns';
import { createFilesRouter } from './core/files/routes';
import { createApplicationsRouter, createPublicApplicationsRouter } from './core/onboarding/routes';
import { createPasswordResetRouter } from './core/auth/password-reset';
import { createHttpMailer } from './core/notify/http-mail';
import { createShiftsRouter } from './modules/uh/shifts';
import { createTermsRouter } from './modules/uh/terms';
import { createRosterRouter } from './modules/uh/roster';
import { createEscalationRouter } from './modules/uh/escalation';
import { createTrackingRouter } from './modules/uh/tracking';
import { createNotificationsRouter, createPushDevicesRouter } from './core/notify/routes';
import { createActivityRouter } from './modules/uh/activity';
import { createIdempotency } from './core/http/idempotency';
import { createFileStorage } from './core/files/storage';
import { createFilesProbe } from './core/files/probe';
import { recentMailState } from './core/notify/outbox';
import { recentSmsState } from './modules/uh/patient-sms';
import { createMailQueueRouter } from './core/notify/queue';
import { createBoardRouter } from './modules/uh/board';
import { createClientPortalRouter } from './modules/uh/client-portal';
import { createPortalResetRouter } from './modules/uh/portal-reset';
import { createReportsRouter } from './modules/uh/reports';
import { createInvoicesRouter } from './modules/uh/invoices';

export interface LegacyServer {
    app: Express;
    ready: Promise<void>;
    start: (port?: number | string) => Promise<Server>;
    db: Client;
}

interface Bridge {
    set(name: string, value: unknown): void;
    get<T>(name: string): T;
    has(name: string): boolean;
}

export interface BootedLegacy {
    legacy: LegacyServer;
    sessions: SessionStore;
    /** Exposed so tests can start each case from a clean slate. */
    throttles: ReturnType<typeof createAuthThrottles>;
    audit: AuditLog;
    logger: Logger;
    /** The unclaimed sweep and the mail queue. Exposed so a test can stop the
     *  timer it started: an interval left running keeps a process that should
     *  have exited alive. */
    scheduler: Scheduler;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const VERSION: string = (require('../package.json') as { version: string }).version;

/** The commit this build came from, short, or '' when nothing said.
 *
 *  RENDER_GIT_COMMIT is set by the platform on every build. The two
 *  alternatives are read first so the same field works elsewhere -- a
 *  container build can pass GIT_COMMIT, and nothing has to know which host
 *  it is on. Trimmed to twelve characters: enough to name a commit without
 *  printing forty. */
const COMMIT: string = (process.env['GIT_COMMIT']
    ?? process.env['RENDER_GIT_COMMIT']
    ?? '').trim().slice(0, 12);

export function createLogger(config: Config): Logger {
    return new Logger({ level: config.log.level, format: config.log.format }, { app: 'izy-ops', env: config.nodeEnv });
}

export function bootLegacy(config: Config, database: Database, logger: Logger = createLogger(config)): BootedLegacy {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bridge = require('../legacy-bridge.js') as Bridge;

    // Order inside server.js: security headers, request id + log, json body,
    // static, sessions, audit, routes.
    bridge.set('securityHeaders', securityHeadersFor(config));
    /* One set of counters for the process, shared by the legacy password and
     * PIN endpoints and by the enrolled-device ones in core/auth/devices. */
    const throttles = createAuthThrottles();
    bridge.set('authThrottles', throttles);
    bridge.set('tooManyAttempts', tooManyAttempts);
    bridge.set('trustProxy', config.trustProxy);
    bridge.set('requestMiddleware', createRequestMiddleware(logger));
    /* Wraps res.json so the big documents leave compressed. Mounted straight
       after the request logger and before everything that answers, so that
       every route is covered by it rather than whichever ones remembered. */
    bridge.set('compressionMiddleware', createCompressionMiddleware());
    const { middleware, store } = createSessionMiddleware({ client: database.client, config });
    bridge.set('sessionMiddleware', middleware);
    const { middleware: auditMiddleware, log } = createAuditMiddleware({ client: database.client });
    bridge.set('auditMiddleware', auditMiddleware);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const legacy = require('../server.js') as LegacyServer;

    /* Built here rather than beside the scheduler below, because /health
       reports whether email is configured and is mounted first. One
       mailer, so what the health endpoint says and what actually sends
       cannot drift apart. */
    const mailer = createMailer(config);
    const texter = createTexter(config);
    /* Hoisted for the same reason as the mailer: /health reports whether
       file storage is usable, and the blueprint no longer records it. One
       instance, so what /health says and what the stop screen does cannot
       disagree. */
    const fileStorage = createFileStorage(config);
    const filesProbe = createFilesProbe(fileStorage);

    /* Bounces and complaints from SES. Public by necessity and verified in
       code: see core/notify/sns.ts. Mounted beside health, before any
       session middleware, because SNS carries no session. */
    /* SNS POSTS AS text/plain, AND express.json() SKIPS IT.
     *
     * Amazon sends bounce notifications with Content-Type
     * "text/plain; charset=UTF-8" and the message type in an x-amz-sns-*
     * header. server.js installs express.json() with default options, which
     * parses application/json and nothing else, so req.body arrived empty,
     * the handler answered 400 "Not an SNS message", and the subscription
     * could never confirm. Every test passed, because supertest sends JSON.
     *
     * Found by subscribing a real topic and watching it sit at "pending
     * confirmation".
     *
     * Scoped to this one path rather than widening the global parser: making
     * every route accept JSON under any content type is a much larger change
     * than this needs, and body-parser leaves the stream alone when the type
     * does not match, so a second parser here still reads it. */
    legacy.app.use('/api/webhooks/ses', express.json({ type: () => true, limit: '256kb' }));
    legacy.app.use(createSesWebhookRouter({
        client: database.client,
        logger,
        topicArn: config.mail.snsTopicArn,
    }));

    /* Delivery receipts and patient replies from Twilio. Public for the same
       reason the SES hook above is, verified the same way in code, and
       mounted in the same place and for the same reason: before any session
       middleware, because a carrier carries no session.
       See core/notify/twilio-webhooks.ts. It installs its own form parser --
       Twilio posts urlencoded, which express.json() leaves alone. */
    legacy.app.use(createTwilioWebhookRouter({
        client: database.client,
        logger,
        authToken: config.sms.twilio?.authToken,
        publicBaseUrl: config.sms.publicBaseUrl,
    }));

    /* The planner's statistics, as of the last optimise.
     *
     * Held in a variable because of an ordering problem worth naming: the
     * health router is built here and the first optimise runs further down,
     * so at this moment the honest answer is "unknown" and it stays that way
     * until the optimise reports. Asking the database inside the handler
     * instead would put five queries on an endpoint the platform hits every
     * few seconds, to answer a question whose answer changes twice a day. */
    let statisticsState: StatisticsState = 'unknown';

    /* DRIVING ORDER AND DRIVING-DISTANCE CLUSTERING, WHEN THEY ARE
       CONFIGURED, AND REFUSING CLEARLY WHEN THEY ARE NOT.
       config.routing.google is undefined unless all three values are
       present, so a deployment without them keeps the ZIP split and the
       straight-line sequencing, and each button says why rather than
       erroring.

       BUILT HERE, ABOVE THE HEALTH ROUTER, because /health reports what it
       has actually done. It was created down beside the runs router, which
       is where it is used, and that is the wrong side of the one endpoint
       that answers "is this working" for anybody without the dashboard. */
    const routeOptimizer = config.routing.google
        ? createOptimizer(config.routing.google, { logger })
        : unavailableOptimizer(
            'Google Route Optimization is not configured on this server '
            + '(GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID, _CLIENT_EMAIL, _PRIVATE_KEY).',
            /* AND THE SHORT FORM GOES TO /health, which is the only place
               anybody looks when the Cluster button has quietly gone back
               to splitting by postcode. config.ts knows which of the four
               ways this can be off actually happened. */
            `off -- ${config.routing.off ?? 'reason unknown'}`,
        );

    legacy.app.use(createHealthRouter({
        client: database.client,
        version: VERSION,
        /* So "is this commit live?" is one request, rather than an argument
           from how long the process has been up. */
        commit: COMMIT,
        sweepIntervalSeconds: config.sweepIntervalSeconds,
        mailConfigured: mailer.available,
        /* What the sweep actually did with the last batch, rather than
           whether the SES values are filled in. See outbox.ts. */
        mailRecent: () => recentMailState(database.client),
        /* And what SES did with every send, including the password reset
           codes that are not notification rows and so were invisible to
           the line above while SES refused all of them. See ses.ts. */
        mailAttempts: mailer.attempts,
        filesConfigured: fileStorage.available,
        /* The probe starts here, so a bucket that refuses writes is in the
           boot log and on /health rather than waiting for somebody to run
           a dry run against production. */
        filesHealth: filesProbe.state,
        smsConfigured: texter.available,
        smsRecent: () => recentSmsState(database.client),
        routing: () => routeOptimizer.describe(),
        /* So "is tracking actually on in production" is a curl rather than a
           line in a boot log nobody outside the Render dashboard can read. */
        trackingRetentionDays: config.retention.locationTraceDays,
        statistics: () => statisticsState,
    }));
    /* The privacy policy, rendered from docs/privacy-policy.md. Public and
       unauthenticated: both app stores require a URL a reviewer can open
       without an account, and it has to stay reachable for as long as the app
       is listed. Mounted beside /health because it is the same kind of thing,
       a public fact about this service rather than a feature of it. */
    legacy.app.use(createPrivacyRouter());
    legacy.app.use(createCoreAuthRouter({ client: database.client, store }));
    legacy.app.use(createUsersRouter({ client: database.client, store }));
    legacy.app.use(createDevicesRouter({ client: database.client, config, throttles }));
    legacy.app.use(createAuditRouter({ log }));
    /* What is waiting to go out by email, and what would happen to it.
       Beside the audit router because it is the same kind of thing: a
       question an administrator has to be able to answer without the
       database credentials and a SQL prompt. See core/notify/queue.ts for
       the day it was missing. */
    legacy.app.use(createMailQueueRouter({ client: database.client, mailer }));

    // Project settings are core: every contract has operating parameters.
    // UH Pharmacy Courier module below. Project scoping is enforced here
    // rather than in server.js, so a module has no dependency on the legacy app.
    const requireProject = createRequireProject(database.client);
    /* Every route a courier's phone writes to goes through this. A phone that
       loses signal mid-request retries with the same id, and the retry is
       answered rather than applied a second time (ticket 2.7). Read-only
       routes and the staff screens do not need it: nobody replays a GET, and
       a dispatcher watching a reply arrive is not an unreliable network. */
    const idempotent = createIdempotency({ client: database.client });
    /* Retention (ticket 4.6): counts what is past its period on a schedule
     * and never deletes without an approval that names an exact number. */
    legacy.app.use(createRetentionRouter({ client: database.client, storage: fileStorage }));
    startRetentionSweep(database.client, (err) => logger.error('retention sweep failed', errorFields(err)));

    /* The unclaimed sweep and the mail queue.
     *
     * THIS CALL DID NOT EXIST. startScheduler was written, tested and never
     * wired into a running server, so SWEEP_INTERVAL_SECONDS switched on
     * nothing and the promise that an unclaimed STAT is never nobody's
     * problem was held up entirely by somebody remembering to call the
     * endpoint. A rule enforced by a person remembering is not enforced, and
     * a scheduler with no caller is worse than none, because the environment
     * variable and the tests both suggest it is running.
     *
     * Still off unless SWEEP_INTERVAL_SECONDS is set, which is deliberate:
     * a timer that hands deliveries to couriers should be switched on in an
     * environment somebody chose. But it is now a switch that does something. */
    const scheduler = startScheduler({
        client: database.client,
        logger,
        intervalSeconds: config.sweepIntervalSeconds,
        mailer,
        texter,
        portalUrl: config.mail.portalUrl,
    });
    logger.info('scheduler', {
        sweep: config.sweepIntervalSeconds === undefined ? 'off' : `every ${config.sweepIntervalSeconds}s`,
        mail: mailer.available ? 'on' : (mailer.reason ?? 'off'),
        sms: texter.available ? 'on' : (texter.reason ?? 'off'),
    });
    /* Query planner statistics, refreshed at boot and daily (ticket 4.8).
     * Without them the pickup manifest walks every stop in the project, and
     * the order detail page walks every custody event in it: measured at
     * 84 ms against 0.5 ms on a month of University Health volume.
     *
     * Logged, because PRAGMA optimize is allowed to fail here. A database
     * that does not expose it leaves the planner guessing forever, and
     * without this line that looks exactly like a healthy boot. */
    startOptimize(database.client, (report) => {
        /* `missing` is the only thing that makes this not ok. A refused
           pragma with nothing missing is fine: it means every table that
           needs statistics has them, which is the question being asked. */
        statisticsState = report.missing.length > 0 ? 'missing' : 'ok';
        logger.info('db.statistics', {
            pragma: report.pragma ? 'ran' : 'refused',
            ...(report.analysed.length > 0 ? { analysed: report.analysed.join(',') } : {}),
            ...(report.missing.length > 0 ? { missingStatistics: report.missing.join(',') } : {}),
            ...(report.error !== undefined ? { error: report.error } : {}),
        });
    });

    legacy.app.use('/api/projects/:pid/settings', requireProject, createProjectSettingsRouter({ client: database.client }));
    /* Address lookup (ticket 1.4). Wrapped in scopedTo so that the provider
     * can only ever be asked about site addresses: a patient's address is PHI
     * and Google Maps is not covered by a BAA. The refusal is code rather
     * than a comment because a comment does not stop a loop.
     *
     * DELIVERY ADDRESSES ARE ADDED ONLY BY A PERMISSION THAT EXPIRES.
     * UH_PATIENT_GEOCODE_UNTIL grants it for a test phase in which every
     * address in the system is invented, so nothing disclosed is PHI. It is a
     * date, capped at ninety days, and when it lapses this list goes back to
     * sites alone with no deploy and nobody remembering. See config.ts.
     *
     * If this is ever live while real University Health data is loaded, that
     * is a disclosure to a processor with no agreement covering it. The
     * go-live check reports it as a blocker for exactly that reason. */
    const geoScopes: GeoScope[] = config.geo.patientGeocodeAllowed ? ['site', 'patient'] : ['site'];

    /* AMAZON LOCATION FIRST WHEN IT IS THERE.
     *
     * Not a preference about quality. It is the only configured provider
     * whose service is named on a signed BAA, so it is the only one that may
     * ever see a delivery address. Google stays wired up because a pharmacy's
     * street address is a business address and there is no reason to stop
     * using it for those, but it can never be the one that carries 'patient':
     * config.ts refuses to boot with the BAA flag set and only Google
     * configured, and scopedTo() refuses again at the call.
     *
     * Both are still passed through scopedTo rather than trusting the
     * provider's own `scopes`. A provider that is allowed to see patient
     * addresses is not the same as a deployment that is permitted to send
     * them, and the second question is config.geo.patientGeocodeAllowed. */
    const geoProvider = config.geo.awsLocation
        ? scopedTo(createAwsLocationProvider(config.geo.awsLocation), geoScopes)
        : config.geo.googleApiKey
            ? scopedTo(createGoogleProvider({ apiKey: config.geo.googleApiKey }), geoScopes)
            : unavailableProvider(
                'No address lookup is configured. Set AWS_LOCATION_* for delivery addresses, '
                + 'or GOOGLE_MAPS_API_KEY for site addresses only (tickets 1.4 and 7.11).',
            );

    if (config.geo.patientGeocodeAllowed) {
        /* At warn, not info. This is a deliberate, temporary relaxation of the
           control this system is most careful about, and it should be visible
           in a log somebody skims. */
        logger.warn('geo.patient_addresses_permitted', {
            until: config.geo.patientGeocodeUntil,
            why: 'Test phase: every address in this system is invented. Must not be renewed once real University Health data is loaded.',
        });
    } else if (config.geo.patientGeocodeUntil) {
        logger.info('geo.patient_addresses_refused', {
            lapsed: config.geo.patientGeocodeUntil,
            note: 'The grant in UH_PATIENT_GEOCODE_UNTIL has expired. Delivery addresses are refused again, which is the intended end state.',
        });
    }
    const geoLookup = createGeoLookup({
        client: database.client,
        provider: geoProvider,
        today: () => todayIn(config.timezone),
        ceiling: config.geo.dailyCeiling,
    });
    legacy.app.use('/api/projects/:pid/uh/geocode', requireProject, createGeocodeRouter({
        client: database.client,
        lookup: geoLookup,
        providerName: geoProvider.name,
        providerReason: geoProvider.reason,
        /* The gate on POST /geocode/orders. Passed rather than read from
           config inside the router so the router stays a pure function of
           its deps and a test can set it either way. */
        patientAddresses: config.geo.patientGeocodeAllowed,
    }));

    /* Which van does this package go in: a telephone number off the
       waybill, back a driver's name. Reads only, writes nothing. */
    legacy.app.use('/api/projects/:pid/uh/sort', requireProject, createSortRouter({ client: database.client }));

    /* The shadow week's log of what did not match (ticket 5.2). */
    legacy.app.use('/api/projects/:pid/uh/discrepancies', requireProject, createDiscrepancyRouter({ client: database.client }));

    /* The conversation about one delivery (7.12).
     *
     * Mounted on its own rather than under /orders or under /client, because
     * both sides of it are the same thread: dispatch reads it from the order
     * page and a pharmacy reads it from the portal, and two routes would be
     * two scope checks that eventually disagree. No role guard here on
     * purpose -- the check is per order, inside, since a pharmacy may see
     * its own deliveries and nobody else's. */
    legacy.app.use(
        '/api/projects/:pid/uh/threads',
        requireProject,
        createOrderMessagesRouter({ client: database.client }),
    );

    /* Go-live readiness, and the daily report as a recorded send (5.3). */
    legacy.app.use('/api/projects/:pid/uh/go-live', requireProject, createGoLiveRouter({
        client: database.client,
        /* The same probe /health reads, so the two cannot disagree about
           whether the bucket works. */
        filesHealth: filesProbe.state,
        deployment: {
            databaseKind: config.db.kind,
            filesEnabled: config.files.enabled,
            geocoderConfigured: config.geo.googleApiKey !== undefined,
            patientGeocodeAllowed: config.geo.patientGeocodeAllowed,
            patientGeocodeUntil: config.geo.patientGeocodeUntil,
            patientGeocodeBasis: config.geo.patientGeocodeBasis,
            trustProxy: config.trustProxy,
            isProduction: config.isProduction,
        },
        expectedMigrations: fs.readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql')).length,
    }));

    legacy.app.use('/api/projects/:pid/uh/sites', requireProject, createSitesRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/pricing', requireProject, createPricingRouter({ client: database.client }));
    // The daily list upload is the raw file body. express.json() in server.js
    // ignores these content types, so the raw parser below is what reads them.
    legacy.app.use(
        '/api/projects/:pid/uh/imports',
        express.raw({
            type: [
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/vnd.ms-excel',
                'application/octet-stream',
                'text/csv',
                'text/plain',
            ],
            limit: MAX_UPLOAD_BYTES,
        }),
        requireProject,
        createImportsRouter({ client: database.client, storage: fileStorage }),
    );
    /* THE DROP BOX, and it takes a raw file body like the import above it
       for the same reason: a browser PUTs the spreadsheet, not a form.
       Mounted on its own path so the import route's parser and guards stay
       exactly as they were -- this accepts files the importer would refuse,
       which is the whole point of it. */
    legacy.app.use(
        '/api/projects/:pid/uh/list-drops',
        express.raw({
            type: [
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'application/vnd.ms-excel',
                'application/octet-stream',
                'text/csv',
                'text/plain',
            ],
            limit: MAX_DROP_BYTES,
        }),
        requireProject,
        createListDropsRouter({ client: database.client, storage: fileStorage }),
    );
    /* What patients have texted back, for dispatch to read and clear. Not
       scoped by site and not offered to a pharmacy: see the header of
       modules/uh/patient-replies.ts. */
    legacy.app.use(
        '/api/projects/:pid/uh/patient-replies',
        requireProject,
        /* The texter, because this router now sends as well as reads: the
           canned-reply buttons go out through the same Twilio path as the
           morning sweep, so there is one place a message to a patient can
           come from. */
        createPatientRepliesRouter({ client: database.client, texter, logger }),
    );
    /* The other direction: what we texted them, and whether it arrived.
       Same roles and the same reasoning, one step narrower -- see the
       header of modules/uh/patient-texts.ts. Registered beside the replies
       router rather than inside it because they are separate tables
       answering separate questions. */
    legacy.app.use(
        '/api/projects/:pid/uh/patient-texts',
        requireProject,
        createPatientTextsRouter({ client: database.client }),
    );
    // Stop flow first: its /:id/arrive and friends must be matched before
    // the orders router's /:id, which would otherwise swallow them.
    legacy.app.use('/api/projects/:pid/uh/orders', requireProject, idempotent, createStopRouter({ client: database.client, storage: fileStorage }));
    /* Before the general orders router, which owns /:id/events and would
       otherwise answer /:id/reattempt with a 404 from its own 404 handler. */
    legacy.app.use('/api/projects/:pid/uh/orders', requireProject, idempotent, createReattemptRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/orders', requireProject, createOrdersRouter({ client: database.client, storage: fileStorage }));

    /* ── MAILING A DAY'S PROOFS OF DELIVERY TO UNIVERSITY HEALTH.
     *
     * Not under /orders: it is not addressed to one, and sitting beside the
     * stop router's /:id would mean "pod-email" had to be matched before an
     * order id for the rest of time.
     *
     * THE MAIL CREDENTIALS ARE READ HERE AND NOT IN config.ts, which is the
     * one departure from how every other service in this application is
     * configured, so it is worth the sentence. SMTP_PASS and
     * GMAIL_SA_PRIVATE_KEY are secrets. The Config object is passed around,
     * held by /health and is the obvious thing to dump when something is
     * wrong, and a secret that is never in it cannot be dumped out of it.
     * Both ...FromEnv functions take their environment as an argument, so
     * this stays testable without one.
     *
     * SMTP FIRST, AND GMAIL ONLY IF SMTP IS UNSET. The Gmail sender was
     * written first and could never have worked for this company: it needs
     * Google Workspace domain-wide delegation and the domain's mail is on
     * Hostinger. See smtpSender.ts. It is kept rather than deleted because
     * nothing about it is wrong -- it is a correct Gmail sender, and a
     * deployment whose mail IS on Workspace would want it -- but it is no
     * longer the one reached for first.
     *
     * A SERVER WITH NO MAIL AT ALL STILL BOOTS. The sender is null, the
     * route answers 503 with a sentence naming the variables, and the board
     * and every other feature are untouched -- the same bargain core/files
     * makes when there is no bucket. */
    const smtp = smtpSenderFromEnv();
    const gmail = smtp ? null : gmailSenderFromEnv();
    /* ONE SMTP SENDER, SHARED. It pools a single connection, and two
       features each opening their own is two logins to the mailbox for
       what is one server. The terms copy below rides the same one. */
    const smtpSend = smtp ? createSmtpSender(smtp) : null;
    legacy.app.use(
        '/api/projects/:pid/uh/pod-email',
        requireProject,
        createPodEmailRouter({
            sender: smtp?.sender ?? gmail?.sender ?? null,
            deps: createPodEmailDeps({
                client: database.client,
                storage: fileStorage,
                sendMail: smtpSend
                    ? smtpSend
                    : gmail
                        ? createGmailSender(gmail)
                        : async () => { throw new Error('No mail transport is configured'); },
            }),
            /* Every pharmacy with something to show that day. The button on
               the date header sends all of them, and a site with no finished
               delivery is not a site with an empty report -- it is a site
               that is not in the run. */
            listSiteIds: async (projectId, serviceDate) => {
                const rs = await database.client.execute({
                    sql: `SELECT DISTINCT site_id FROM orders
                           WHERE project_id = ? AND service_date = ? AND status IN ('delivered', 'failed')
                           ORDER BY site_id`,
                    args: [projectId, serviceDate],
                });
                return rs.rows.map((r) => Number(r['site_id']));
            },
        }),
        podEmailErrors(),
    );
    /* NO PICKUP ROUTER. Drivers stopped recording collections on 3 November:
       the server writes the custody event itself when a courier first acts on
       a delivery (modules/uh/order-events.ts), so the screen that recorded a
       collection at a counter, and the endpoint behind it, no longer have a
       caller. Its note about route order went with it -- there is nothing
       left that has to be matched before the runs router's /:id. */
    /* The clusterer looks delivery addresses up itself, under the same
       deployment permission the button on Pickup locations needs, so that
       a round is in driving order without anybody having to remember a
       step beforehand. */
    legacy.app.use('/api/projects/:pid/uh/runs', requireProject, createRunsRouter({
        client: database.client,
        lookup: geoLookup,
        patientAddresses: config.geo.patientGeocodeAllowed,
        optimizer: routeOptimizer,
    }));
    legacy.app.use('/api/projects/:pid/uh/drivers', requireProject, createDriverRecordsRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/returns', requireProject, idempotent, createReturnsRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/board', requireProject, createBoardRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/client', requireProject, createClientPortalRouter({ client: database.client, storage: fileStorage }));
    /* The contract manager resetting their own counters' passwords. Its own
       mount rather than a branch inside the client portal, because it is the
       one thing in there that writes to a user row and the only thing in the
       project a client account may do to another account. */
    legacy.app.use('/api/projects/:pid/uh/portals', requireProject, createPortalResetRouter({ client: database.client, store }));
    legacy.app.use('/api/projects/:pid/uh/reports', requireProject, createReportsRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/invoices', requireProject, createInvoicesRouter({ client: database.client, storage: fileStorage }));
    legacy.app.use('/api/projects/:pid/uh/files', requireProject, idempotent, createFilesRouter({ client: database.client, storage: fileStorage }));
    legacy.app.use('/api/projects/:pid/uh/shifts', requireProject, createShiftsRouter({ client: database.client }));
    /* The Driver Terms of Service and who has accepted them. Mounted
       beside shifts because going on shift is what it gates. The driver's
       copy goes out through the same SMTP sender as the proofs of
       delivery, or not at all: a server with no mail still records the
       acceptance and says the copy was not sent. See modules/uh/terms.ts. */
    legacy.app.use('/api/projects/:pid/uh/terms', requireProject, createTermsRouter({
        client: database.client,
        sendMail: smtpSend,
        sender: smtp?.sender ?? null,
    }));
    /* Standing driver-to-pharmacy assignments. Mounted beside shifts
       because the planner reads both together: who is on shift, and where
       they normally drive from. See modules/uh/roster.ts. */
    legacy.app.use('/api/projects/:pid/uh/roster', requireProject, createRosterRouter({ client: database.client }));
    /* Asking for work is gone (16 October 2026): dispatch assigns everything.
       What is left is the sweep that refuses to let a delivery sit unassigned
       while its deadline runs out. See modules/uh/escalation.ts. */
    legacy.app.use('/api/projects/:pid/uh/escalation', requireProject, createEscalationRouter({ client: database.client, config }));
    legacy.app.use('/api/projects/:pid/uh/tracking', requireProject, createTrackingRouter({ client: database.client }));
    legacy.app.use('/api/projects/:pid/uh/notifications', requireProject, createNotificationsRouter({ client: database.client }));
    legacy.app.use(createPushDevicesRouter({ client: database.client }));
    /* The feed behind the bell's second tab: what has just happened, written
       by nobody, polled from the app shell. See modules/uh/activity.ts for
       why the volume half of "notify me about new activity" is a feed and
       not a notification. */
    legacy.app.use('/api/projects/:pid/uh/activity', requireProject, createActivityRouter({ client: database.client }));

    /* Driver applications (tickets 6.1 and 6.2). Two mount points, and the
       split is the security property: the public one takes a form from a
       stranger and can only write an application, and the admin one lives
       behind requireProject like everything else. */
    legacy.app.use(createPublicApplicationsRouter({ client: database.client }));

    /* Resetting a forgotten password (see core/auth/password-reset.ts).
       Public and unauthenticated by necessity -- somebody who cannot sign in
       cannot be asked to sign in first -- so it is written to say the same
       thing whether or not an address has an account, and throttled on both
       the address asked about and the caller. */
    /* RESET CODES MAY TAKE A DIFFERENT ROAD OUT, and only reset codes.
    
       SES is in the sandbox, which delivers only to a verified recipient.
       That is no use to a courier whose account carries a gmail address, so
       when a fallback provider is configured the reset router gets it
       instead. Everything else -- delivery notices, the daily summary --
       stays on SES, where the volume and the agreement already are.
    
       Unconfigured, `createHttpMailer` returns an unavailable mailer and
       this falls straight back to SES, which is the right behaviour the day
       AWS grants production access: unset MAIL_FALLBACK_ENABLED and the
       bridge is gone with no other change. See core/notify/http-mail.ts. */
    const fallback = createHttpMailer(config);
    legacy.app.use('/api/password-reset', createPasswordResetRouter({
        client: database.client, mailer: fallback.available ? fallback : mailer, store,
    }));
    legacy.app.use('/api/projects/:pid/driver-applications', requireProject, createApplicationsRouter({ client: database.client }));

    if (config.nodeEnv === 'test') {
        // Lets the test suite exercise the error handler on a real request.
        legacy.app.get('/api/_test/error', () => { throw new Error('synthetic failure with secret detail'); });
        legacy.app.get('/api/_test/exposed', () => { throw Object.assign(new Error('You may see this'), { status: 422, expose: true }); });
    }

    mountShell(legacy.app, config.webDist);

    // Last: JSON 404 for unknown API paths, then the central error handler.
    legacy.app.use(apiNotFound);
    legacy.app.use(createErrorHandler({ logger, isProduction: config.isProduction }));

    /* `scheduler` goes out with the rest so a test can stop the timer it
       started. Without it a suite that builds an app leaves an interval
       behind, and the process that should have exited hangs. */
    return { legacy, sessions: store, audit: log, logger, throttles, scheduler };
}

/* The built frontend shell (web/dist) is served at /. Any GET that is not an
 * API call, a legacy asset, or a real file falls back to index.html so the
 * React router can handle it. Without a build (development before
 * `npm run build -w web`, or tests) a plain-text pointer is served instead. */
/* Extensions a browser asks for as a SUBRESOURCE. A request for one of these
 * that got past express.static is a missing file and deserves a 404: serving
 * index.html instead would hand the browser HTML where it expected a script,
 * and the error it prints then describes the MIME type rather than the
 * missing file.
 *
 * This used to be `path.extname(req.path)`, which is not the same question.
 * Every username in this application is first.last, so path.extname of
 * "/users/pat.pharmacy" is ".pharmacy" and the user detail page 404ed on a
 * refresh or a pasted link. It only worked at all because clicking through
 * from the directory is client-side routing and never asks the server.
 * Found by walking docs/day-rehearsal.md. */
const ASSET_EXTENSIONS = new Set([
    '.js', '.mjs', '.css', '.map', '.json', '.webmanifest', '.txt', '.xml',
    '.ico', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.mp4', '.webm', '.mp3', '.wav', '.pdf', '.wasm',
    /* THE READER'S LANGUAGE MODEL, and the reason it is spelled out.
     *
     * express.static above serves it when it is there. When it is NOT --
     * a build that forgot to copy it, which has already happened once --
     * the fallback below hands back index.html with a 200, and the
     * fetching code checks `resp.ok` and gets true. tesseract then tries
     * to gunzip a page of HTML and fails somewhere far from the cause.
     *
     * A 404 is the honest answer and it names the file. */
    '.gz', '.traineddata',
]);

function mountShell(app: Express, webDist: string): void {
    const indexFile = path.join(webDist, 'index.html');
    const built = fs.existsSync(indexFile);

    if (built) {
        app.use(express.static(webDist, { index: false, maxAge: '1h', setHeaders: (res, filePath) => {
            // Hashed assets are immutable; index.html must always be revalidated.
            if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        } }));
    }

    app.use((req: Request, res: Response, next: NextFunction) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        if (req.path.startsWith('/api/') || req.path.startsWith('/legacy/')) return next();
        // Real files under the built shell were already served by express.static
        // above, so anything still here is missing. Only 404 it when it looks
        // like a subresource; every other path belongs to the React router.
        if (ASSET_EXTENSIONS.has(path.extname(req.path).toLowerCase())) return next();
        if (!built) {
            res.status(200).type('text/plain').send('Izy Ops shell is not built. Run `npm run build -w web`, or use `npm run dev -w web` during development.\n');
            return;
        }
        // root + relative name: `send` rejects dot-segments in the path it is
        // given, and a test dist may live under test/.tmp.
        res.sendFile('index.html', { root: webDist, headers: { 'Cache-Control': 'no-cache' } }, (err) => { if (err) next(err); });
    });
}
