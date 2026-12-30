-- DRIVER TERMS OF SERVICE, AND WHO HAS ACCEPTED THEM (30 December 2026).
--
-- A driver must accept the current version before they can go on shift.
-- The terms themselves are published into the first table from outside the
-- repository (scripts/publish-driver-terms.mjs): the text names people and
-- telephone numbers that do not belong in a public repository, and a
-- contract's terms are the contract's, not the product's. No row here, no
-- gate -- which is how TVHS, which has no terms published, is untouched.
--
-- HAND-WRITTEN, like every migration in this directory. See the head of
-- 0076_pod_email.sql for what `drizzle-kit generate` would do instead.

CREATE TABLE IF NOT EXISTS driver_terms (
    id           integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    project_id   integer NOT NULL,
    version      text NOT NULL,
    title        text NOT NULL,
    -- The full text, exactly as the screen shows it. Plain text: a blank
    -- line separates paragraphs, a line that starts with a number and a
    -- full stop is a heading, a line that starts with a dash is a bullet.
    body         text NOT NULL,
    -- The boxes the driver ticks, one label per element. JSON array.
    boxes        text DEFAULT '[]' NOT NULL,
    -- sha256 of body and boxes together. The screen echoes it back on
    -- acceptance, so what was accepted is provably what was published.
    text_hash    text NOT NULL,
    published_at text NOT NULL,
    published_by text NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS driver_terms_project_version_unique
    ON driver_terms (project_id, version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS driver_terms_project_idx
    ON driver_terms (project_id, published_at);
--> statement-breakpoint

-- ONE ROW PER ANSWER, AND THE ROW CARRIES EVERYTHING. The text the driver
-- saw is copied in whole rather than referenced, so the record stands on
-- its own even if the terms table were ever edited: the question this table
-- answers is "what did this person agree to, and when", and the answer must
-- not depend on anything that can change afterwards.
--
-- `at` is the instant, ISO 8601 UTC like every other timestamp here;
-- `at_local` is the same moment written on the project's own clock
-- (America/Chicago), because that is the time a dispute will be argued in.
CREATE TABLE IF NOT EXISTS driver_acceptances (
    id          integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    project_id  integer NOT NULL,
    username    text NOT NULL,
    terms_id    integer NOT NULL,
    version     text NOT NULL,
    -- 'accepted' or 'declined'. A decline is a record too: it is the thing
    -- dispatch is told about, and the thing a later acceptance supersedes.
    outcome     text NOT NULL,
    -- Typed by the driver on acceptance; empty on a decline.
    full_name   text DEFAULT '' NOT NULL,
    -- JSON: [{label, ticked}] for every box, in the order shown.
    boxes       text DEFAULT '[]' NOT NULL,
    body        text NOT NULL,
    text_hash   text NOT NULL,
    at          text NOT NULL,
    at_local    text NOT NULL,
    timezone    text NOT NULL,
    ip          text DEFAULT '' NOT NULL,
    user_agent  text DEFAULT '' NOT NULL,
    FOREIGN KEY (project_id) REFERENCES projects(id) ON UPDATE no action ON DELETE no action,
    FOREIGN KEY (terms_id) REFERENCES driver_terms(id) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS driver_acceptances_project_user_idx
    ON driver_acceptances (project_id, username, id);
--> statement-breakpoint
-- Append-only in the database as well as in the code, the same way
-- custody_events and order_messages are. Nobody, including an
-- administrator, can edit or remove what a driver agreed to.
CREATE TRIGGER IF NOT EXISTS driver_acceptances_no_update
BEFORE UPDATE ON driver_acceptances
BEGIN
    SELECT RAISE(ABORT, 'driver_acceptances is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS driver_acceptances_no_delete
BEFORE DELETE ON driver_acceptances
BEGIN
    SELECT RAISE(ABORT, 'driver_acceptances is append-only');
END;
