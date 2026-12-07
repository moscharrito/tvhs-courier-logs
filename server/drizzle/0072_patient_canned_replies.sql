-- Dispatch answering a patient, from the replies screen.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY A NEW KIND AND NOT A NEW TABLE.
--
-- Everything that already looks at outbound texts -- sms-audit.mjs, the
-- patient-texts screen, the status webhook that writes provider_status, the
-- count /health reports -- reads `patient_messages`. A separate table for
-- manual replies would be invisible to all of them, which means a message
-- that cost a segment and went to a patient would not appear in the one
-- report written to answer "who have we texted". That is the failure this
-- whole area has had twice already.
--
-- So: the same table, one more kind.
--
-- ─────────────────────────────────────────────────────────────────────────
-- THE UNIQUE INDEX HAD TO BECOME PARTIAL, AND THAT IS THE WHOLE DIFFICULTY.
--
-- `patient_messages_once ON (order_id, kind)` exists because the sweep ticks
-- every two minutes and a table with no constraint would text somebody
-- thirty times before breakfast. That reasoning is exactly right for the
-- automatic stages, each of which happens once per delivery by definition.
--
-- It is wrong for a reply. A patient writes "can you still deliver today",
-- is answered, writes again an hour later, and dispatch must be able to
-- answer twice. Under the index as written the second answer is refused by
-- the table, and -- because the insert is wrapped the way everything else
-- here is wrapped -- refused silently.
--
-- A partial index keeps the guarantee where it was earned and lifts it where
-- it was never true. SQLite has supported `CREATE UNIQUE INDEX ... WHERE`
-- since 3.8.0 and libSQL is far past that.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY A REBUILD, AGAIN.
--
-- SQLite has no ALTER TABLE ... DROP CONSTRAINT, so widening a CHECK means
-- building the table again and copying the rows -- the same surgery 0040
-- did for the same reason. Columns are listed explicitly rather than
-- INSERT INTO ... SELECT *, so that a column added between writing this and
-- running it fails here rather than silently shifting every value one place
-- to the left. There are THIRTEEN of them now: 0071 added delivered_at,
-- provider_status and provider_error after 0040 was written, and a copy of
-- 0040's ten-column list would have dropped every delivery receipt in the
-- table.

CREATE TABLE patient_messages_rebuild (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    order_id INTEGER NOT NULL REFERENCES orders(id),
    phone TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    provider_id TEXT NOT NULL DEFAULT '',
    failed_reason TEXT NOT NULL DEFAULT '',
    delivered_at TEXT,
    provider_status TEXT NOT NULL DEFAULT '',
    provider_error TEXT NOT NULL DEFAULT '',
    -- The last of these is the only kind a person chooses; the other six
    -- are written by the scheduler at a point in the delivery. NO QUOTED
    -- WORD BELONGS IN A COMMENT INSIDE THIS TABLE BODY: sqlite_master keeps
    -- the comments, and patient-sms.test.mjs reads the accepted kinds back
    -- out of that text with a crude quoted-word regex. A quoted word here
    -- reads to it as a seventh kind that the code cannot send.
    CONSTRAINT patient_messages_kind_check CHECK (kind IN (
        'delivery_today', 'picked_up', 'arrived', 'delivered', 'attempted', 'returned',
        'reply'
    ))
);
--> statement-breakpoint
INSERT INTO patient_messages_rebuild
    (id, project_id, order_id, phone, kind, body, created_at, sent_at,
     provider_id, failed_reason, delivered_at, provider_status, provider_error)
SELECT id, project_id, order_id, phone, kind, body, created_at, sent_at,
       provider_id, failed_reason, delivered_at, provider_status, provider_error
FROM patient_messages;
--> statement-breakpoint
DROP TABLE patient_messages;
--> statement-breakpoint
ALTER TABLE patient_messages_rebuild RENAME TO patient_messages;
--> statement-breakpoint
-- ONE PER ORDER PER KIND, EXCEPT A REPLY. See the header: the guarantee is
-- what stops a two-minute sweep texting somebody all morning, and it has to
-- survive this migration intact for the six kinds that earned it.
CREATE UNIQUE INDEX IF NOT EXISTS patient_messages_once
    ON patient_messages(order_id, kind) WHERE kind <> 'reply';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS patient_messages_unsent_idx
    ON patient_messages(sent_at);
--> statement-breakpoint
-- Dropping the table took this with it too. The status callback arrives
-- keyed on Twilio's sid and nothing else, so without it every delivery
-- receipt is a table scan -- and that is now three thousand rows.
CREATE INDEX IF NOT EXISTS patient_messages_provider_idx
    ON patient_messages(provider_id);
