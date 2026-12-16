-- EMAILING THE DAY'S PROOFS OF DELIVERY TO UNIVERSITY HEALTH.
--
-- Dispatch picks a pharmacy and a service date on the board; the server
-- zips that day's PODs and mails them from contracts@izyglobalservices.com.
-- These two tables are who it goes to and what went.
--
-- HAND-WRITTEN, like every migration in this directory. `drizzle-kit
-- generate` was tried first and produced a near-baseline diff -- DROP TABLE
-- files, DROP TABLE memberships, CREATE TABLE for fifteen tables that have
-- existed since the summer, and nineteen ALTER TABLE orders ADD COLUMN for
-- columns already in production. The snapshots under drizzle/meta are not in
-- step with src/db/schema, and have not been for a long time. Applying a
-- generated file here would destroy the database. If anyone reaches for that
-- command again, this is what it does.
--
-- THE RECIPIENT LIST IS CREATED EMPTY, and that is deliberate rather than
-- unfinished. The design this came from seeded six named University Health
-- addresses into the migration itself. This repository is public and its
-- history is not rewritten, so a seeded address is a published address,
-- permanently, and six of these name individual members of staff. The list
-- is read from POD_EMAIL_RECIPIENTS at send time and falls back to this
-- table, which an administrator can fill from outside the repository. See
-- core/podEmail/deps.ts.

CREATE TABLE IF NOT EXISTS pod_email_recipients (
    id         integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    project_id integer NOT NULL,
    email      text NOT NULL,
    -- Cleared rather than deleted, so a removed address stays explicable.
    active     integer DEFAULT true NOT NULL,
    note       text DEFAULT '' NOT NULL,
    created_at text DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS pod_email_recipients_project_idx
    ON pod_email_recipients (project_id, active);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS pod_email_recipients_project_email_unique
    ON pod_email_recipients (project_id, email);
--> statement-breakpoint

-- ONE ROW PER ATTACHMENT SENT, not per click: a day too big for one message
-- goes as several, each with its own id from Gmail, and a dispute about one
-- part is answered by the row for that part. A row is written whether the
-- send succeeded or threw, and `error` is which.
--
-- `recipients` IS JSON. SQLite has no array type, and a comma-joined string
-- cannot be read back without guessing about commas inside addresses.
--
-- `sent_at` IS WRITTEN BY THE APPLICATION as an ISO 8601 instant, not
-- CURRENT_TIMESTAMP, whose 'YYYY-MM-DD HH:MM:SS' neither sorts nor compares
-- against the ISO strings every other table here stores. The ten-minute
-- duplicate window is a string comparison against this column, so the two
-- have to be the same format.
CREATE TABLE IF NOT EXISTS pod_email_log (
    id           integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    project_id   integer NOT NULL,
    site_id      integer NOT NULL,
    service_date text NOT NULL,
    part         integer DEFAULT 1 NOT NULL,
    parts        integer DEFAULT 1 NOT NULL,
    sent_by      text NOT NULL,
    sent_at      text NOT NULL,
    recipients   text DEFAULT '[]' NOT NULL,
    message_id   text,
    order_count  integer DEFAULT 0 NOT NULL,
    file_count   integer DEFAULT 0 NOT NULL,
    bytes        integer DEFAULT 0 NOT NULL,
    missing_pod  integer DEFAULT 0 NOT NULL,
    error        text,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON UPDATE no action ON DELETE no action,
    FOREIGN KEY (site_id) REFERENCES sites(id) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS pod_email_log_site_date_idx
    ON pod_email_log (project_id, site_id, service_date, sent_at);
