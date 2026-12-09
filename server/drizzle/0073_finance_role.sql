-- A fifth role: the finance partner.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHO THIS IS, AND WHY NONE OF THE FOUR FITTED.
--
-- University Health's accounts payable, and ours, need to read an invoice we
-- have sent and satisfy themselves that the deliveries on it happened. That
-- is the whole of the job: open an issued invoice, read the summary and the
-- lines, count the deliveries, and pull the proof of delivery for any line
-- they want to check.
--
-- They are not an admin. An admin issues, voids, marks paid and deletes, and
-- reads the board, the patient addresses, the driver pay and the contract's
-- pricing. Handing a billing department that account so they can read a PDF
-- is the largest over-grant available in this system, and it was the only
-- thing on offer before this migration: every route in modules/uh/invoices.ts
-- was requireProjectRole('admin'), read and write alike.
--
-- They are not a pharmacy either, which was the near miss. A `pharmacy`
-- membership already covers the contract manager and the three billing
-- logins -- see portal-capability.ts on `overseesContract` -- but what that
-- role opens is the counter's portal: the day's deliveries for the sites in
-- settings.siteIds, the list upload, the sort bench. A finance partner has
-- no counter and no day. Giving them `pharmacy` to get them an invoice would
-- hand them nine pharmacies' live delivery screens on the way past, and the
-- flag that turned the counter tools off would be a cosmetic answer to a
-- permissions question.
--
-- WHAT THE ROLE GRANTS IS NOTHING, HERE. This migration only widens a CHECK.
-- Every requireProjectRole() list in the codebase names the roles it admits,
-- so a role that no list mentions is refused everywhere by default, and the
-- access matrix in test/access-matrix.test.mjs calls every mounted route as
-- this principal and proves it. The grants are three read routes and two
-- documents in modules/uh/invoices.ts, and they are visible there.
--
-- ─────────────────────────────────────────────────────────────────────────
-- A REBUILD, BECAUSE SQLITE CANNOT ALTER A CHECK.
--
-- Same shape as 0042, which is the shape 0028 used, which is the shape that
-- lost every packages row in 0009. So the columns are named in both the DDL
-- and the INSERT rather than SELECT *, and no role is rewritten on the way
-- through: this migration adds a permitted value and must not move anybody
-- into it.

PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_memberships` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`project_id` integer NOT NULL,
	`role` text NOT NULL,
	`settings` text DEFAULT '{}' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "memberships_role_check" CHECK("__new_memberships"."role" IN ('admin','lead','courier','pharmacy','finance'))
);
--> statement-breakpoint
INSERT INTO `__new_memberships`("id", "user_id", "project_id", "role", "settings", "created_at")
SELECT "id", "user_id", "project_id", "role", "settings", "created_at"
FROM `memberships`;--> statement-breakpoint
DROP TABLE `memberships`;--> statement-breakpoint
ALTER TABLE `__new_memberships` RENAME TO `memberships`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `memberships_project_id_idx` ON `memberships` (`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `memberships_user_project_unique` ON `memberships` (`user_id`,`project_id`);
