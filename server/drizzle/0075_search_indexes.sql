-- WHY EVERY SEARCH SORTED THE WHOLE PROJECT.
--
-- Reported as "the search filters are responding slowly", everywhere, which
-- turned out not to be about the filters at all.
--
-- The orders list sorts by COALESCE(o.due_at, '~') -- a delivery with no
-- due time sorts last rather than vanishing -- and no plain index can serve
-- an expression. EXPLAIN QUERY PLAN on every shape of that query said
-- USE TEMP B-TREE FOR ORDER BY: read every matching row, build a temporary
-- sort structure, sort it, return the first page.
--
-- The keyset cursor made it worse rather than better. It compares against
-- the same expression, so `(DUE > ? OR (DUE = ? AND id > ?))` narrowed
-- NOTHING and the planner fell back to scanning the project on
-- orders_project_updated_idx. Page two cost exactly what page one cost, and
-- both scaled with every order the project has ever had. The comment above
-- that cursor explains at length why it is keyset and not OFFSET; it was
-- right about the semantics and the index to make it pay never existed.
--
-- SQLite indexes expressions, so the fix is to index the one being sorted
-- on. Two of them, because the planner has two different jobs here:
--
--   orders_due_idx         paging with no date filter -- the cursor
--                          becomes (project_id=? AND <expr>>?)
--   orders_date_due_idx    the board, which is one service_date and is the
--                          commonest query in the application
--
-- Both must spell the expression exactly as modules/uh/orders.ts does.
-- DUE_SENTINEL is '~' there; if it ever changes, these stop being used and
-- nothing fails -- it just quietly goes back to sorting the table. That is
-- the one maintenance hazard of an expression index and it is worth it.
--
-- A date RANGE still sorts in memory, and no index fixes that: an
-- inequality on service_date stops the column after it providing order.
-- It sorts a date-narrowed set rather than the project, which is the
-- difference that matters.
CREATE INDEX IF NOT EXISTS orders_due_idx
    ON orders(project_id, COALESCE(due_at, '~'), id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS orders_date_due_idx
    ON orders(project_id, service_date, COALESCE(due_at, '~'), id);
--> statement-breakpoint

-- THE PATIENT SCREENS, which gained a pharmacy filter and paging in the
-- same change and would otherwise have scanned to serve them.
CREATE INDEX IF NOT EXISTS patient_replies_project_received_idx
    ON patient_replies(project_id, received_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS patient_messages_project_sent_idx
    ON patient_messages(project_id, sent_at);
--> statement-breakpoint

-- DELETING AN ORDER, which reads neither of those screens and was scanning
-- two whole tables per delivery.
--
-- `patient_replies` joined CHILDREN_BY_ORDER yesterday, in the fix for the
-- 500 that stopped a pharmacy withdrawing its list. The DELETE is
-- `WHERE order_id IN (...)` and there was no index on order_id, so every
-- order deleted scanned the table -- 4,400 rows and climbing by about 450 a
-- day. invoice_lines has had the same gap since 0017 and is read by the
-- finance proof-of-delivery lookup as well as the delete.
--
-- run_stops was checked and deliberately left alone: its existing
-- run_stops_order_unique(project_id, order_id) already serves a delete by
-- order_id through a skip-scan, so another index there would cost writes
-- and buy nothing.
CREATE INDEX IF NOT EXISTS patient_replies_order_idx
    ON patient_replies(order_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoice_lines_order_idx
    ON invoice_lines(order_id);
