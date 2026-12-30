/* Platform core: projects and memberships.
 *
 * A project is one courier contract (tvhs, uh). A membership gives a user a
 * role inside one project. Every project-scoped table carries project_id and
 * every project-scoped request is checked against memberships (requireProject
 * in server.js, moving to src/core/projects in a later ticket).
 *
 * users stays in tvhs.ts until ticket 0.7 turns it into the platform user
 * directory; memberships already reference it. */

import { sqliteTable, integer, text, real, unique, check, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { users } from './tvhs';

/* Three, since ticket 5.12, because three is how many kinds of person
 * actually exist on this contract:
 *
 *   admin     runs the operation. Imports the lists, works the board, edits
 *             the rate card, issues the invoices. Was three roles (admin,
 *             ops_manager, dispatcher) whose boundaries nobody could state
 *             out loud, and which mattered most in a two-person company by
 *             making somebody ask an administrator to do a five-second job.
 *   courier   drives. Sees their own run and nothing else.
 *   pharmacy  the University Health contact. Sees their own pharmacy's
 *             deliveries and nothing else. Was called client_viewer.
 *
 * The consolidation gave the people who were dispatchers the power to change
 * the price schedule and issue an invoice, which they did not have before.
 * That is the trade, and it is on the record in docs/build-backlog.md. */
/* 'lead' is a site lead: stationary at one pharmacy for the wave, owning the
 * handover to drivers there. Scoped by settings.siteIds like a pharmacy
 * membership, because the alternative was giving them admin, which would let
 * a lead at Wheatley read Robert B. Green's day and the contract's pricing. */
/* 'finance' is a billing partner: accounts payable on either side of the
 * contract, who reads an invoice we have already sent and checks it against
 * the deliveries it bills. They open an issued or paid invoice, its summary,
 * its lines and the proof of delivery behind any line. That is all.
 *
 * NOT 'admin' WITH A PROMISE. Every route in modules/uh/invoices.ts was
 * requireProjectRole('admin') -- issue, void, mark paid, delete, adjust and
 * the drafts, in the same list as reading a PDF -- so the only way to show
 * somebody an invoice was to hand them the operation.
 *
 * NOT 'pharmacy' EITHER, which is the near miss worth writing down. The
 * contract manager and the three billing logins are already `pharmacy`
 * memberships overseeing all nine counters (see modules/uh/portal-capability
 * .ts), so the role looks like it fits. What it opens is a counter's portal:
 * the live deliveries for the sites in settings.siteIds, the list upload,
 * the sort bench. An accounts department has no counter and no day, and
 * routing them through that role would hand them nine pharmacies' live
 * screens on the way to a PDF.
 *
 * IT GRANTS NOTHING BY EXISTING. Every requireProjectRole() call names the
 * roles it admits, so a role no list mentions is refused everywhere, and
 * test/access-matrix.test.mjs calls every mounted route as this principal
 * and proves it. The grants are in modules/uh/invoices.ts and nowhere
 * else. */
export const PROJECT_ROLES = ['admin', 'lead', 'courier', 'pharmacy', 'finance'] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export const projects = sqliteTable('projects', {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** Short stable handle used in URLs: tvhs, uh */
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    timezone: text('timezone').notNull().default('America/Chicago'),
    /** JSON blob of per-project settings (clock rules, routes, list release times) */
    settings: text('settings').notNull().default('{}'),
    createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
});

export const memberships = sqliteTable(
    'memberships',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        userId: integer('user_id').notNull().references(() => users.id),
        projectId: integer('project_id').notNull().references(() => projects.id),
        role: text('role', { enum: PROJECT_ROLES }).notNull(),
        /** JSON blob of per-project, per-user settings. For tvhs couriers: { route: 'northbound' | 'southbound' } */
        settings: text('settings').notNull().default('{}'),
        createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`),
    },
    (t) => [
        unique('memberships_user_project_unique').on(t.userId, t.projectId),
        index('memberships_project_id_idx').on(t.projectId),
        check('memberships_role_check', sql`${t.role} IN ('admin','lead','courier','pharmacy')`),
    ],
);

/* Server-side sessions. The browser cookie carries a random token; the row id
 * is the SHA-256 of that token, so a copy of the table cannot be replayed.
 * A session is live while revoked_at is null and both expiries are in the
 * future. Idle expiry moves forward on use (per-role lengths in config);
 * absolute expiry does not. */
export const sessions = sqliteTable(
    'sessions',
    {
        /** sha256(token), hex */
        id: text('id').primaryKey(),
        userId: integer('user_id').notNull().references(() => users.id),
        /** Short human label derived from the user agent, for the devices list */
        device: text('device').notNull().default(''),
        ip: text('ip').notNull().default(''),
        createdAt: text('created_at').notNull(),
        lastSeenAt: text('last_seen_at').notNull(),
        idleExpiresAt: text('idle_expires_at').notNull(),
        absoluteExpiresAt: text('absolute_expires_at').notNull(),
        revokedAt: text('revoked_at'),
        /** The registered device this session was started from (ticket 2.3).
         *  Null for a browser that was never enrolled, which is every staff
         *  sign-in. Revoking a device revokes its live sessions with it. */
        deviceId: text('device_id'),
    },
    (t) => [index('sessions_user_id_idx').on(t.userId)],
);

/* Append-only audit trail. Migration 0004 adds BEFORE UPDATE and BEFORE
 * DELETE triggers that abort, so rows can only ever be inserted. Every write
 * endpoint and every read of one user's data records an event. `detail` is
 * JSON and must never contain PHI (ids, counts, and field names only). */
export const auditEvents = sqliteTable(
    'audit_events',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        /** ISO timestamp */
        at: text('at').notNull(),
        projectId: integer('project_id'),
        userId: integer('user_id'),
        /** Username at the time, kept even if the user row later changes */
        username: text('username'),
        /** dotted verb, e.g. auth.login, logs.save, user.create */
        action: text('action').notNull(),
        /** entity type, e.g. user, session, logs, checkin */
        entity: text('entity').notNull(),
        entityId: text('entity_id'),
        ip: text('ip').notNull().default(''),
        detail: text('detail').notNull().default('{}'),
    },
    (t) => [
        index('audit_events_at_idx').on(t.at),
        index('audit_events_user_id_idx').on(t.userId),
        index('audit_events_project_id_idx').on(t.projectId),
        index('audit_events_entity_idx').on(t.entity, t.entityId),
    ],
);

export type Project = typeof projects.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;

/* Registered courier devices (ticket 2.3).
 *
 * A four-digit PIN is not an authentication factor on its own: ten thousand
 * possibilities is a number a person can work through. It is only acceptable
 * as the second half of "this phone, plus a PIN", which is what this table
 * makes possible. Enrolling a phone needs the courier's full password once;
 * after that the phone identifies who is signing in and the PIN proves it is
 * them holding it.
 *
 * The row id is the SHA-256 of the device token, exactly as sessions are, so
 * a copy of this table cannot be replayed as a device.
 *
 * A courier's phone is personal property that will be lost, sold and handed
 * on, so revoking has to be immediate and has to be visible: revoked_at is
 * set rather than the row being deleted, and the courier and an admin can
 * both see the list.
 */
export const devices = sqliteTable(
    'devices',
    {
        /** sha256(token), hex. The token itself lives only in the cookie. */
        id: text('id').primaryKey(),
        userId: integer('user_id').notNull().references(() => users.id),
        /** What the courier calls it: "Ada's phone". Never a serial number. */
        label: text('label').notNull().default(''),
        /** Short description derived from the user agent, for recognition. */
        userAgent: text('user_agent').notNull().default(''),
        /**
         * bcrypt of the PIN that signs in on THIS phone, and nowhere else.
         *
         * It lived on users.pin until ticket 5.8, shared with the route PIN
         * the legacy TVHS quick-login is keyed on. One column meant enrolling
         * a phone silently rewrote the route PIN, which is accepted from any
         * device: a four-digit secret whose whole justification is that it
         * only works on the phone it was set on became one that worked
         * everywhere. It also meant a second phone changed the first one's
         * PIN, and that an administrator resetting somebody's PIN set what
         * their phone expected.
         */
        pin: text('pin'),
        createdAt: text('created_at').notNull(),
        lastSeenAt: text('last_seen_at').notNull(),
        /** Set on revocation; the row is kept so the history stays readable. */
        revokedAt: text('revoked_at'),
        revokedBy: text('revoked_by').notNull().default(''),
    },
    (t) => [index('devices_user_id_idx').on(t.userId)],
);

export type Device = typeof devices.$inferSelect;

/* Stored files (ticket 1.8).
 *
 * The bytes live in S3 under a signed URL; this table is what the platform
 * knows about them. Without it the only way to find out what exists would be
 * to list the bucket, which is slow, unscoped, and would hand any caller a
 * directory of every proof of delivery in the project.
 *
 * A row is created before the upload and marked stored afterwards, because
 * the browser PUTs straight to S3 and the server never sees the bytes. A
 * pending row whose upload never happened is an orphan; the bucket lifecycle
 * rule in docs/infra/s3-bucket.md expires those.
 *
 * PHI: a doorstep photo shows a patient's front door and often their name on
 * a package. The key is scoped by project, date and order so that access can
 * be reasoned about, and no URL to it is ever valid for longer than five
 * minutes.
 */

export const FILE_KINDS = [
    'doorstep', 'pod', 'signature',
    /* WHAT THE COURIER UPLOADS ON A STOP THAT COULD NOT BE COMPLETED.
     *
     * Written for the picture taken at the door -- the closed office, the
     * wrong house number on the porch -- and on 8 November operations
     * relabelled the slot "Upload signed sheet", which is the annotated
     * docket brought back rather than the door. The kind did not change and
     * neither did what it proves; every caption that described a photograph
     * of a DOOR moved with the label, because a caption asserting something
     * the picture is not is worse than no caption.
     *
     * It is the oldest kind in this list and until 8 November nothing wrote
     * it. That was not an oversight to tidy away -- Addendum 1 bills a flat
     * fee for every item on an attempted delivery, so a dry run is the line
     * on the invoice most likely to be disputed, and the only thing that
     * settles the dispute is the picture. The reason it sat unused is that
     * the driver's screen had a photograph slot on "Handed over" and none
     * on "Could not deliver"; the kind was ready and the slot was not. */
    'exception',
    /* University Health signs their own paper form and we photograph it
     * (drizzle/0038). This replaces the drawn signature at their request. */
    'courier_form',
    /* A photograph of an identity document, taken only where the form is
     * stamped ID Required. The most sensitive object this system stores: a
     * government ID tied by name to a patient receiving a prescription. It
     * never leaves the bucket except through the audited portal. */
    'patient_id',
    /* A stamped document that travels with a controlled item, photographed
     * at the door (drizzle/0062). SEPARATE FROM courier_form on purpose:
     * the drivers were asked whether this was the signed pharmacy form and
     * said it is a different piece of paper. One kind holding sometimes one
     * document and sometimes two could not answer "show me what came with
     * this controlled delivery", which is the only question anybody asks of
     * it later. */
    'stamped_receipt',
    /* The signed part 3 of the docket, photographed when UNDELIVERED items
     * went back over a counter (drizzle/0065). Its own kind for the reason
     * stamped_receipt has one: `courier_form` already means the collection
     * sheet in one place and the return sheet in another depending on which
     * custody event names it, and telling those apart after the fact cost
     * pod-photos.ts two separate queries and the client a fortnight of
     * proofs captioned backwards. A third meaning on that name is how it
     * happens again.
     *
     * Written only by the attach-afterwards path. A courier handing a load
     * back at the counter still photographs one sheet for the whole batch,
     * stored as `courier_form` with order_id NULL and referenced from each
     * order's `returned` event -- unchanged, and still the primary record. */
    'return_form',
] as const;
export const FILE_STATUSES = ['pending', 'stored'] as const;

export const files = sqliteTable(
    'files',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        /** The delivery it belongs to. Null for anything not about one order. */
        orderId: integer('order_id'),
        kind: text('kind', { enum: FILE_KINDS }).notNull(),
        /** project/date/order/kind/uuid.ext. Built by the server, never by a client. */
        s3Key: text('s3_key').notNull(),
        contentType: text('content_type').notNull(),
        bytes: integer('bytes').notNull().default(0),
        status: text('status', { enum: FILE_STATUSES }).notNull().default('pending'),
        uploadedBy: text('uploaded_by').notNull().default(''),
        createdAt: text('created_at').notNull(),
        storedAt: text('stored_at'),
    },
    (t) => [
        unique('files_key_unique').on(t.s3Key),
        index('files_order_idx').on(t.orderId),
        index('files_project_status_idx').on(t.projectId, t.status),
        /* "HAS THIS DELIVERY GOT ITS PHOTOGRAPH", which is a different
           question from either of the two above and was being answered by
           the wrong one of them.

           The Orders filter asks it once per order. SQLite picked
           files_project_status_idx, because a project and a status look
           selective until you notice that every stored photograph in the
           contract matches both -- so each order scanned the whole range
           hunting for its own id. 22 seconds on production; 7,386 ms
           against a local copy the same size; 7 ms with this.

           The column order is the lookup, and project_id is last on
           purpose: it adds nothing to the seek and makes the index
           COVERING, so the subquery never reaches the table. */
        index('files_proof_idx').on(t.orderId, t.kind, t.status, t.projectId),
        /* Kept in step with FILE_KINDS above and with drizzle/0038,
           drizzle/0062 and drizzle/0065, which rebuilt the table to widen
           this. The migration is what the database
           actually has; this is what a future generated migration would
           compare against, and the two drifting apart is how somebody later
           gets a diff that silently narrows a live constraint. */
        /* `return_form` was missing here while drizzle/0065 had already
           widened the live constraint -- exactly the drift the paragraph
           above warns about, introduced by the change that wrote the
           warning. A generated migration comparing against this would have
           narrowed a constraint the database has. */
        check('files_kind_check', sql`${t.kind} IN ('doorstep','pod','exception','signature','courier_form','patient_id','stamped_receipt','return_form')`),
        check('files_status_check', sql`${t.status} IN ('pending','stored')`),
    ],
);

export type StoredFile = typeof files.$inferSelect;

/* Multi-factor authentication for staff was here, tickets 4.3 and 5.10.
 *
 * Three tables, a TOTP implementation and an enrolment screen, removed on the
 * owner's decision: a second factor was judged too much friction for the size
 * of this operation. Staff sign in with a username and a password; couriers
 * keep the device-bound PIN from ticket 2.3, which never involved TOTP and is
 * unchanged.
 *
 * Migration 0027 drops mfa_enrolments, mfa_recovery_codes and mfa_challenges.
 * The argument for having them is on the record in docs/security-review-2026-09-13.md
 * and the decision to remove them in docs/build-backlog.md, so whoever asks
 * "was this considered" gets both halves of the answer.
 */

/* Retention sweeps and purges (ticket 4.6).
 *
 * Evidence that the job ran, and evidence of what a purge removed. The audit
 * trail records who approved a purge and why; this table records the counts,
 * which are too large and too structured to belong in an audit detail blob.
 *
 * A sweep writes a row whether or not it found anything. "Nothing was past
 * retention on 3 November" is exactly the kind of thing an auditor asks for
 * and exactly the kind of thing nobody can prove after the fact.
 */

export const RETENTION_RUN_KINDS = ['sweep', 'purge'] as const;

export const retentionRuns = sqliteTable(
    'retention_runs',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        kind: text('kind', { enum: RETENTION_RUN_KINDS }).notNull(),
        ranAt: text('ran_at').notNull(),
        /** 'scheduled' for the timer, or the username who asked for it. */
        startedBy: text('started_by').notNull(),
        /** Null for a sweep, which covers every category at once. */
        category: text('category'),
        /** JSON: the per-category findings for a sweep, the counts for a purge. */
        detail: text('detail').notNull().default('{}'),
        /** Rows found past retention (sweep), or actually removed (purge). */
        rowCount: integer('row_count').notNull().default(0),
        /** Why this purge was approved. Empty for a sweep. */
        reason: text('reason').notNull().default(''),
    },
    (t) => [index('retention_runs_ran_at_idx').on(t.ranAt)],
);

export type RetentionRun = typeof retentionRuns.$inferSelect;

/* Geocoding results, cached (ticket 1.4).
 *
 * The obvious reason is money: the same nine pharmacies would otherwise be
 * looked up once per delivery. The reason that matters is that every lookup
 * is a disclosure to a third party, and a cached answer is a disclosure that
 * does not happen a second time.
 *
 * `scope` records what kind of address this was, so a question nobody can
 * answer later ("did we ever send patient addresses to Google?") has an
 * answer in the data rather than in somebody's memory.
 *
 * The key is the normalised address and never a patient name, an order id or
 * a delivery note. A row here is an address and a point: the same pair the
 * postal service holds.
 */

export const GEO_SCOPES = ['site', 'patient'] as const;
export const GEOCODE_QUALITIES = ['rooftop', 'interpolated', 'centroid', 'approximate'] as const;

export const geocodes = sqliteTable(
    'geocodes',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        /** Normalised address. See addressKey in core/geo/provider.ts. */
        addressKey: text('address_key').notNull(),
        scope: text('scope', { enum: GEO_SCOPES }).notNull(),
        lat: real('lat').notNull(),
        lng: real('lng').notNull(),
        quality: text('quality', { enum: GEOCODE_QUALITIES }).notNull(),
        /** What the provider believed the address to be. */
        formatted: text('formatted').notNull().default(''),
        /** Which provider answered, so a bad batch can be found and redone. */
        provider: text('provider').notNull(),
        lookedUpAt: text('looked_up_at').notNull(),
    },
    (t) => [unique('geocodes_key_unique').on(t.addressKey)],
);

export type Geocode = typeof geocodes.$inferSelect;

/* How many lookups have been made today, per provider.
 *
 * A geocoding bill is one runaway loop away from being a surprise, and the
 * loop that causes it is always a retry. This is the guard the ticket asks
 * for: a hard daily ceiling, counted in the database so it survives a restart
 * and is shared by however many instances there are.
 */
export const geoUsage = sqliteTable(
    'geo_usage',
    {
        /** provider + local date, so the count resets with the day. */
        id: text('id').primaryKey(),
        provider: text('provider').notNull(),
        day: text('day').notNull(),
        lookups: integer('lookups').notNull().default(0),
        /** Refused because the ceiling was reached, which is worth knowing. */
        refused: integer('refused').notNull().default(0),
    },
    (t) => [index('geo_usage_day_idx').on(t.day)],
);

export type GeoUsage = typeof geoUsage.$inferSelect;

/* ------------------------------------------------- the courier network
 *
 * Tickets 6.1 and 6.2. Twenty drivers signing themselves up is a compliance
 * problem before it is a feature, so signup produces an APPLICATION and never
 * an account. The rule that stands between a submitted form and a patient's
 * address is in core/onboarding/clearance.ts, deliberately as a pure function
 * over these two tables rather than as a screen that declines to draw.
 */

export const APPLICATION_STATUSES = ['submitted', 'in_review', 'approved', 'rejected', 'withdrawn'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const driverApplications = sqliteTable(
    'driver_applications',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        name: text('name').notNull(),
        email: text('email').notNull(),
        phone: text('phone').notNull(),
        /** What the applicant said about themselves. Verified by nothing, and
         *  named so that nobody mistakes it for a fact. */
        claims: text('claims').notNull().default(''),
        status: text('status', { enum: APPLICATION_STATUSES }).notNull().default('submitted'),
        submittedAt: text('submitted_at').default(sql`CURRENT_TIMESTAMP`),
        decidedAt: text('decided_at'),
        decidedBy: text('decided_by').notNull().default(''),
        /** Required on a rejection. A rejection nobody can explain later is a
         *  rejection somebody will have to defend later. */
        decisionReason: text('decision_reason').notNull().default(''),
        /** Null until approval creates the account. That null IS ticket 6.1:
         *  an application is not an account and cannot sign in to anything. */
        userId: integer('user_id').references(() => users.id),
    },
    (t) => [
        index('driver_applications_project_idx').on(t.projectId),
        index('driver_applications_status_idx').on(t.status),
        check(
            'driver_applications_status_check',
            sql`${t.status} IN ('submitted','in_review','approved','rejected','withdrawn')`,
        ),
    ],
);

export type DriverApplication = typeof driverApplications.$inferSelect;

/* One row per (application, requirement). The document itself is never here:
 * this records that a named person saw it, when, and what it was called. A
 * background check report in a courier database is a second breach waiting
 * for the first one. */
export const onboardingChecks = sqliteTable(
    'onboarding_checks',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        applicationId: integer('application_id').notNull().references(() => driverApplications.id),
        kind: text('kind').notNull(),
        status: text('status').notNull().default('pending'),
        verifiedBy: text('verified_by').notNull().default(''),
        verifiedAt: text('verified_at'),
        /** A certificate number, a vendor's report id. A pointer, not a copy. */
        reference: text('reference').notNull().default(''),
        /* What the APPLICANT supplied, from the phone (ticket 7.2). Kept in
         * its own columns rather than written into `reference`, because these
         * are different claims by different people: `reference` is what a
         * named member of staff wrote down having seen the thing, and this is
         * what somebody typed about themselves. Collapsing them would make an
         * unverified claim indistinguishable from a verification, which is
         * the one distinction this whole table exists to hold. */
        submittedReference: text('submitted_reference').notNull().default(''),
        submittedNote: text('submitted_note').notNull().default(''),
        submittedAt: text('submitted_at'),
        /** YYYY-MM-DD. Training three years old is a filename, not training. */
        expiresAt: text('expires_at'),
        note: text('note').notNull().default(''),
    },
    (t) => [
        unique('onboarding_checks_application_kind_unique').on(t.applicationId, t.kind),
        index('onboarding_checks_application_idx').on(t.applicationId),
        check('onboarding_checks_status_check', sql`${t.status} IN ('pending','verified','failed')`),
        check(
            'onboarding_checks_kind_check',
            sql`${t.kind} IN ('hipaa_training','confidentiality','background_check','drivers_licence','insurance')`,
        ),
    ],
);

export type OnboardingCheck = typeof onboardingChecks.$inferSelect;

/* A courier's shift (ticket 6.3).
 *
 * NOT the legacy `checkins` table, which is a TVHS idea: one timestamp per
 * person per date, no end, no second one. A shift has an end, there can be
 * two in a day, and three later tickets hang off it. Who may be
 * auto-assigned an unclaimed STAT (6.5), whose phone is being tracked (6.6),
 * and who the board draws as available (6.7) are all "is there an open shift",
 * which is why this is an explicit row rather than something inferred from
 * the last event somebody sent.
 *
 * ONE OPEN SHIFT PER COURIER PER PROJECT, enforced by a partial unique index
 * rather than by the handler checking first. Two taps on a phone with bad
 * signal is the ordinary case, not the attack.
 *
 * The table is here because the shape is not University Health's; the rule
 * about when a shift may END is, so the routes live in modules/uh/shifts.ts.
 */
export const shifts = sqliteTable(
    'shifts',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        courierUsername: text('courier_username').notNull(),
        startedAt: text('started_at').notNull(),
        /** Who opened it, when it was not the courier.
         *
         *  EMPTY MEANS THEY STARTED IT THEMSELVES, which is every row
         *  written before 10 November 2026 and most rows since. A
         *  dispatcher's username means the office put them on shift from
         *  the roster screen -- a driver with a flat phone, a backlog being
         *  worked through from a desk -- and whoever reconciles hours needs
         *  to be able to tell those apart. Same reasoning as `endedBy`
         *  below, and the same reasoning the sweep stamps 'system' with. */
        startedBy: text('started_by').notNull().default(''),
        /** Null while they are on it. This column IS the question everything
         *  else asks, which is why it is not a status string. */
        endedAt: text('ended_at'),
        /** Their own name, normally. A dispatcher's when somebody was ended
         *  for them, which is the escape hatch for a courier who cannot hand
         *  packages back because the pharmacy has closed. */
        endedBy: text('ended_by').notNull().default(''),
        endedReason: text('ended_reason').notNull().default(''),
    },
    (t) => [
        index('shifts_project_courier_idx').on(t.projectId, t.courierUsername),
        index('shifts_started_idx').on(t.startedAt),
    ],
);

export type Shift = typeof shifts.$inferSelect;

/* The Driver Terms of Service, and who has accepted them (30 December 2026).
 *
 * The terms are published per project from outside the repository and a
 * driver must accept the current version before going on shift. See
 * drizzle/0077_driver_terms.sql for why the acceptance row carries the whole
 * text rather than a reference, and modules/uh/terms.ts for the gate. */
export const driverTerms = sqliteTable(
    'driver_terms',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        version: text('version').notNull(),
        title: text('title').notNull(),
        body: text('body').notNull(),
        /** JSON array of the box labels, in the order shown. */
        boxes: text('boxes').notNull().default('[]'),
        textHash: text('text_hash').notNull(),
        publishedAt: text('published_at').notNull(),
        publishedBy: text('published_by').notNull(),
    },
    (t) => [
        unique('driver_terms_project_version_unique').on(t.projectId, t.version),
        index('driver_terms_project_idx').on(t.projectId, t.publishedAt),
    ],
);

export const driverAcceptances = sqliteTable(
    'driver_acceptances',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        username: text('username').notNull(),
        termsId: integer('terms_id').notNull().references(() => driverTerms.id),
        version: text('version').notNull(),
        /** 'accepted' or 'declined'. */
        outcome: text('outcome').notNull(),
        fullName: text('full_name').notNull().default(''),
        /** JSON: [{label, ticked}] for every box, in the order shown. */
        boxes: text('boxes').notNull().default('[]'),
        body: text('body').notNull(),
        textHash: text('text_hash').notNull(),
        at: text('at').notNull(),
        atLocal: text('at_local').notNull(),
        timezone: text('timezone').notNull(),
        ip: text('ip').notNull().default(''),
        userAgent: text('user_agent').notNull().default(''),
    },
    (t) => [
        index('driver_acceptances_project_user_idx').on(t.projectId, t.username, t.id),
    ],
);

export type DriverAcceptance = typeof driverAcceptances.$inferSelect;

/* A courier asking for work (tickets 6.4 and 6.5).
 *
 * The DoorDash shape: dispatch puts the day's deliveries up, couriers ask for
 * the ones they want, dispatch says yes or no. A request is an expression of
 * interest and nothing more. It moves no package and assigns nothing until
 * somebody approves it, and approval goes through the same custody transition
 * as every other assignment, so there is still no way to put work in a van
 * without a recorded event.
 *
 * SEVERAL COURIERS MAY WANT THE SAME STOP. That is the normal case, not a
 * conflict: the first two to open the app both see it. Approving one marks
 * the rest superseded, which is a different thing from denied and reads
 * differently to the person who asked.
 */
export const REQUEST_STATUSES = ['pending', 'approved', 'denied', 'withdrawn', 'superseded'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const deliveryRequests = sqliteTable(
    'delivery_requests',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        orderId: integer('order_id').notNull(),
        courierUsername: text('courier_username').notNull(),
        requestedAt: text('requested_at').notNull(),
        status: text('status', { enum: REQUEST_STATUSES }).notNull().default('pending'),
        decidedAt: text('decided_at'),
        decidedBy: text('decided_by').notNull().default(''),
        /** Required on a denial. "No" with no reason, to somebody who asked
         *  for work, is how a courier stops asking. */
        decisionReason: text('decision_reason').notNull().default(''),
    },
    (t) => [
        index('delivery_requests_project_status_idx').on(t.projectId, t.status),
        index('delivery_requests_order_idx').on(t.orderId),
        index('delivery_requests_courier_idx').on(t.courierUsername),
    ],
);

export type DeliveryRequest = typeof deliveryRequests.$inferSelect;

/* Where a courier was, while they were working (tickets 6.6 and 6.7).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS IS A DIFFERENT CLASS OF DATA FROM EVERYTHING ABOVE IT.
 *
 * Until this table, a position was a fact about a moment: one point attached
 * to a custody event, captured because somebody arrived somewhere, and the
 * board shows it with its age precisely so nobody reads it as "now".
 *
 * A continuous track is not that. It is a minute-by-minute record of where an
 * identified employee was, and joined to orders it says which patients' homes
 * were visited and when. It is the most sensitive table in this database that
 * contains no patient's name.
 *
 * Three rules follow, and all three are enforced rather than intended:
 *
 *   BOUND TO A SHIFT. Every row belongs to a shift, and a shift has an end.
 *   Ingest is refused once the shift is over, so there is no path by which
 *   somebody's evening is in here. Tracking a person off-shift is its own
 *   legal problem and the shape of the table is the first defence.
 *
 *   KEPT FOR DAYS. The retention period is a decision, not a default: see
 *   core/retention/policy.ts, where `location_traces` sits undecided and the
 *   purge refuses to act on it until a person with the authority decides.
 *
 *   READ WITH A REASON. The live board reads the newest point per courier and
 *   that is the operational screen. Reading a track back over a period is a
 *   different act and writes an audit row saying who did it and why.
 * ─────────────────────────────────────────────────────────────────────────
 */
export const shiftPositions = sqliteTable(
    'shift_positions',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        shiftId: integer('shift_id').notNull().references(() => shifts.id),
        /** Denormalised so the live board does not join for every courier. */
        courierUsername: text('courier_username').notNull(),
        /** When the PHONE says it was there. */
        at: text('at').notNull(),
        /** When we heard. A phone out of signal for ten minutes sends a
         *  backlog, and the gap between these two is the only honest way to
         *  tell a stale fix from a stationary courier. */
        receivedAt: text('received_at').notNull(),
        lat: real('lat').notNull(),
        lng: real('lng').notNull(),
        /** Metres, as the phone reported it. A fix good to 2km is not a fix,
         *  and without this the board cannot tell one from a good one. */
        accuracyM: real('accuracy_m'),
    },
    (t) => [
        index('shift_positions_shift_at_idx').on(t.shiftId, t.at),
        index('shift_positions_courier_at_idx').on(t.projectId, t.courierUsername, t.at),
    ],
);

export type ShiftPosition = typeof shiftPositions.$inferSelect;

/* Telling somebody something happened (ticket 6.8).
 *
 * AN OUTBOX, NOT A SEND CALL. The obvious version of this ticket is a
 * function that talks to Firebase at the moment a request is approved. It is
 * the wrong shape for three reasons that all show up on a bad day:
 *
 *   A push that was attempted and lost is indistinguishable from one that was
 *   never attempted, unless there is a row. "Did dispatch tell me?" is a
 *   question a courier will ask, and the only good answer is a record.
 *
 *   There is no app yet and no Firebase credentials. A send call would have
 *   to be stubbed, and a stub is a thing that quietly stays.
 *
 *   The web app needs these too. A dispatcher approving a request while the
 *   courier is on the web shell should not depend on a phone existing.
 *
 * So every notification is written here first and delivered afterwards, by
 * whatever channels are configured. With none configured they sit unsent and
 * are read in the app, which is the state this ships in.
 */
export const NOTIFICATION_KINDS = [
    'request.approved',
    'request.denied',
    'request.superseded',
    'work.assigned',
    'work.unclaimed',
    /* A courier who has a run today and had not come on shift by the
     * check-in time. Addressed to whoever runs the board, never to the
     * courier: it is not news to them that they are not at work. See
     * modules/uh/check-in.ts. */
    'shift.missed',
    /* A day where the lists never arrived, or arrived and nobody built a
     * run from them. The silence shift.missed cannot see, because that one
     * measures against a run sheet that does not exist. See
     * modules/uh/day-start.ts. */
    'dispatch.notStarted',
    /* A shift left open overnight by somebody who is still carrying
     * packages. The sweep closes an empty forgotten shift silently -- that
     * is housekeeping -- but it will not close one with medication still in
     * the van, because the open shift is the only thing saying so. See
     * modules/uh/shift-sweep.ts. */
    'shift.carryingOvernight',
    /* Email itself has stopped. Written in-app rather than emailed, for the
     * obvious reason. See core/notify/mail-watch.ts: SES refused every send
     * for twenty-five hours once and the only thing that noticed was
     * somebody trying a password reset. */
    'mail.failing',
    /* Addressed to the pharmacy that sent the work, not to our own staff.
     * Every kind above is about dispatch telling a courier something; these
     * two are the first that leave the company, which is why they are also
     * the first that can go out by email.
     *
     * The body carries an order number, a pharmacy, a time and a link, and
     * never a patient. See core/notify/ses.ts. */
    'delivery.completed',
    'delivery.failed',
    /* Somebody tagged you on a delivery's thread (ticket 7.12). The body
     * carries who and which delivery, by its reference, and never the
     * patient, the address or the message. It is read on a lock screen. */
    'thread.mention',
    /* ─────────── THE THREE THE BELL WAS BUILT FOR, 19 November 2026
     *
     * Asked for as "notify me when the pharmacy uploads their daily list,
     * when a driver arrives, and when one completes an order". The first of
     * those was the real gap: a pharmacy hands a spreadsheet to the drop box
     * and the only thing that knew was the drop box, so dispatch found out by
     * going and looking. Nine counters, every morning, and the whole day's
     * work waits behind it.
     *
     * The other two are not a gap in the same way -- the board has shown a
     * live feed of arrivals and deliveries since it was built -- and they are
     * the two highest-volume facts in the system: between five hundred and
     * fifteen hundred a day, times four dispatch chairs. So they exist as
     * kinds a person may switch on for themselves, and they are off until
     * somebody does. See core/notify/prefs.ts for the defaults and the
     * arithmetic behind them.
     *
     * The body carries a counter, a delivery's reference and a courier's
     * first name. Never a patient, an address or a telephone number: these
     * are read on a lock screen, which is the one place a notification is
     * seen by whoever is holding the phone rather than by whoever owns it. */
    'list.dropped',
    'stop.arrived',
    'stop.delivered',
    /* A driver pressed DECLINE on the Driver Terms of Service (30 December
     * 2026). Addressed to dispatch, because the consequence is theirs: that
     * driver cannot be put on shift until they accept, and somebody at the
     * board needs to know why the switch refuses. See modules/uh/terms.ts. */
    'terms.declined',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const notifications = sqliteTable(
    'notifications',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        /** Who it is for. A username rather than a user id, to match the rest
         *  of the courier-facing tables. */
        username: text('username').notNull(),
        kind: text('kind').notNull(),
        /** One line, already written for a person. Composed at the moment it
         *  happened, because a template rendered a week later against changed
         *  data says something that was never true. */
        body: text('body').notNull(),
        /** What it is about, for the app to deep-link into. */
        orderId: integer('order_id'),
        createdAt: text('created_at').notNull(),
        /** When a channel took it. Null means nobody has, which is the state
         *  while no push credentials exist. */
        sentAt: text('sent_at'),
        /** When the person actually saw it in the app. */
        readAt: text('read_at'),
        /** What the sweep DID with it: sent, no_address, suppressed, or ''
         *  while it is still waiting. Added by drizzle/0054 and missing from
         *  this file until now, which mattered because this file is where
         *  anybody reads what a notification row holds -- and /health's mail
         *  line, core/notify/outbox.ts and core/notify/queue.ts are all
         *  built on this column. */
        dispatchResult: text('dispatch_result').notNull().default(''),
        /** How many times a send has been tried and failed (drizzle/0061).
         *
         *  The only thing that distinguishes "twenty-five messages are
         *  failing" from "one message has failed twenty-five times", which
         *  /health's in-memory counter cannot tell apart and which changes
         *  what somebody should do about it. */
        attempts: integer('attempts').notNull().default(0),
        /** Not eligible for the sweep until this time. Null means now.
         *
         *  This is what keeps a failing row from blocking the queue: the
         *  batch is the oldest 25 unsent, so without a backoff the same
         *  doomed rows are the batch for ever and nothing behind them is
         *  ever reached. */
        nextAttemptAt: text('next_attempt_at'),
    },
    (t) => [
        index('notifications_user_idx').on(t.projectId, t.username, t.createdAt),
        index('notifications_retry_idx').on(t.sentAt, t.nextAttemptAt),
        index('notifications_unsent_idx').on(t.sentAt),
    ],
);

export type Notification = typeof notifications.$inferSelect;

/* A phone that has agreed to be told (ticket 6.8).
 *
 * Empty until the React Native app of phase 7 exists, and that is why the
 * sender in core/notify is an interface with no implementation yet rather
 * than a Firebase call with a TODO next to it. */
export const pushDevices = sqliteTable(
    'push_devices',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        username: text('username').notNull(),
        platform: text('platform').notNull(),
        /** The token the store's push service issued. Rotates; the unique
         *  index is what stops one phone becoming three rows. */
        token: text('token').notNull(),
        createdAt: text('created_at').notNull(),
        lastSeenAt: text('last_seen_at').notNull(),
        revokedAt: text('revoked_at'),
    },
    (t) => [
        unique('push_devices_token_unique').on(t.token),
        index('push_devices_user_idx').on(t.username),
    ],
);

export type PushDevice = typeof pushDevices.$inferSelect;

/* Which kinds a person wants, per contract (drizzle/0070).
 *
 * A ROW IS AN OVERRIDE AND NOT A SETTING. No row means "the default for this
 * kind", which lives in core/notify/prefs.ts beside the reason for it. Two
 * things follow from that, and both were the point:
 *
 *   A kind added next month behaves sensibly for everybody who signed up
 *   before it existed, instead of being silently off for them because
 *   nobody wrote them a row.
 *
 *   Changing our mind about a default is a one-line change rather than a
 *   migration over everybody's rows -- and it does not overwrite the
 *   choices of the people who had already decided for themselves.
 *
 * SCOPED TO THE PROJECT. Somebody can be a lead on UH and a courier on TVHS,
 * and "tell me about every delivery" is a reasonable thing to want on one
 * contract and not the other. */
export const notificationPrefs = sqliteTable(
    'notification_prefs',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        projectId: integer('project_id').notNull().references(() => projects.id),
        username: text('username').notNull(),
        /** One of NOTIFICATION_KINDS. Text rather than a check constraint so
         *  a kind retired from the list leaves a dead row rather than a table
         *  that can no longer be written to. */
        kind: text('kind').notNull(),
        enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
        updatedAt: text('updated_at').notNull(),
    },
    (t) => [
        /* The upsert depends on this. Without it, switching a kind off twice
           makes two rows and which one wins is whichever the reader sees
           first -- which is a setting that works until it does not. */
        unique('notification_prefs_unique').on(t.projectId, t.username, t.kind),
        index('notification_prefs_user_idx').on(t.projectId, t.username),
        /* The hot one: "has ANYBODY asked for this kind." A courier tapping
           delivered on a phone on bad signal waits for that read, so it is
           an index and not a scan even though the table is tiny today. */
        index('notification_prefs_kind_idx').on(t.projectId, t.kind, t.enabled),
    ],
);

export type NotificationPref = typeof notificationPrefs.$inferSelect;

/* A code emailed to somebody who cannot sign in. See drizzle/0055.
 *
 * `email` rather than a user id as the lookup key, because the request route
 * must answer identically for an address that has an account and one that
 * does not. A row is written either way; user_id is null for the second and
 * the confirm route finds nothing to reset. */
export const passwordResets = sqliteTable(
    'password_resets',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        email: text('email').notNull(),
        userId: integer('user_id').references(() => users.id),
        /** bcrypt, like a password. A live code opens an account. */
        codeHash: text('code_hash').notNull(),
        createdAt: text('created_at').default(sql`CURRENT_TIMESTAMP`).notNull(),
        expiresAt: text('expires_at').notNull(),
        /** Set the moment a code is accepted: single use, so a code left in
         *  an inbox cannot be replayed. */
        usedAt: text('used_at'),
        requestedIp: text('requested_ip').notNull().default(''),
        /** Guesses against this row. A code is six digits; without a cap per
         *  row the throttle alone would let somebody grind one down. */
        attempts: integer('attempts').notNull().default(0),
    },
    (t) => [
        index('password_resets_email_idx').on(t.email, t.createdAt),
        index('password_resets_expires_idx').on(t.expiresAt),
    ],
);
