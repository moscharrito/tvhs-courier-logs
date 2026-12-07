/* The dispatch board's data, in one request.
 *
 *   GET /api/projects/:pid/uh/board?serviceDate=YYYY-MM-DD
 *
 * One call rather than several because the board is polled every fifteen
 * seconds and the pool, the lanes and the counts have to agree with each
 * other. Fetching them separately would show a dispatcher an order in the
 * pool and on a lane at the same time, which is exactly the confusion the
 * board exists to remove.
 *
 * Staff only. A courier's view of their own work is GET .../uh/runs/:id,
 * which is a different, smaller thing: the board shows every patient address
 * for the day, and no courier needs that.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { todayIn } from '../../core/dates';
import { evaluateSla, type OrderStatus } from './lifecycle';
import { leadScope } from './lead-scope';
import { handlingFlags, presentHandling } from './handling';
import { coverList } from './roster';
import { flatZoneFor, FLAT_ZONE_SITES } from './order-pricing';

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

/** A courier is shown as present if they have used the app recently. */
const PRESENT_WITHIN_MINUTES = 10;

/* How many events the feed carries. Enough that a dispatcher who looked away
 * for a few minutes sees what they missed, few enough that it stays a feed
 * rather than a log: the whole day's history is the order detail page. */
const FEED_LIMIT = 30;

/* A position is a fact about a moment, not about now. Past this, the board
 * says how old it is in plain words instead of drawing a dot and implying the
 * courier is still there. */
const POSITION_FRESH_MINUTES = 15;

/* How far back to look for a position at all. Longer than a shift is
 * pointless; a position from yesterday says nothing about today. */
const POSITION_WINDOW_HOURS = 12;

/* The events worth a dispatcher's attention. `created`, `released` and
 * `assigned` are things the dispatcher just did themselves; echoing them back
 * would bury the courier's events, which are the ones they cannot see. */
const FEED_TYPES = ['picked_up', 'arrived', 'delivered', 'attempted', 'returned', 'note'] as const;

const OPEN_STATUSES = ['pending', 'ready', 'assigned', 'picked_up'] as const;

/* ──────────────────────────────────────────────────────── how much it sends
 *
 * This loaded every order for the service date, unbounded, and the board polls
 * every fifteen seconds. That was fine for a rehearsal of six deliveries and
 * is not fine for University Health, who run between five hundred and fifteen
 * hundred a day: a dispatcher leaving the board open was about to pull a
 * quarter of a megabyte every fifteen seconds, and two dispatchers twice that.
 *
 * A cap and not a cursor, because a board is not a list. It is read at a
 * glance, dragged on, and polled; paging it would mean a card moving between
 * pages while somebody reaches for it. The honest shape is a bounded view with
 * the real counts beside it, and filters to narrow what is shown. Eight
 * pharmacies are already a filter away.
 */
const BOARD_DEFAULT = 750;
/** The ceiling for a caller that insists. Still bounded. */
const BOARD_MAX = 2000;

/* Named rather than `o.*`: a board card shows fourteen fields and the table
 * has forty, so the rest were read out of the database on every poll for
 * nothing. Several of them are patient data. */
const BOARD_COLUMNS = [
    'o.id', 'o.site_id', 'o.external_ref', 'o.service_type', 'o.recipient_name',
    'o.address_line', 'o.address_line2', 'o.city', 'o.zip', 'o.zone', 'o.status',
    /* THE COUNTER AND THE DATE, for the band the card shows. A pharmacy can
       bill flat regardless of the destination ZIP, and a card reading "out
       of area" beside an invoice line reading Zone 1 is the disagreement
       this is here to stop. See order-pricing.ts: FLAT_ZONE_SITES. */
    's.code AS site_code', 'o.service_date',
    'o.due_at', 'o.arrived_at', 'o.delivered_at', 'o.assigned_to_username',
    'o.signature_required',
    /* WHAT THE PACKAGE IS. Two integers, added 2 December 2026 with the
       handling filter beside them: a board narrowed to fridge items whose
       cards do not say which ones are fridge items is a filter a
       dispatcher cannot check against the screen. The note above this list
       is about not reading forty columns for a card that shows eight --
       these two are shown. */
    'o.refrigerated', 'o.controlled', 'o.id_required', 'o.signature_rule',
    /* Not shown on a card. It decides whether the card is sent at all: see
       the delta note below. Maintained by a trigger, migration 0047. */
    'o.updated_at',
].join(', ');

interface OrderRow {
    /** The pharmacy's code and the date, together, because what a delivery
     *  bills at can depend on both. See presentOrder's billingZone. */
    site_code: string | null; service_date: string;
    id: number; site_id: number; external_ref: string; service_type: string;
    recipient_name: string; address_line: string; address_line2: string; city: string; zip: string;
    zone: number | null; status: string; due_at: string | null;
    arrived_at: string | null; delivered_at: string | null; assigned_to_username: string | null;
    signature_required: number; delivery_notes: string; updated_at: string | null;
    /** drizzle/0051. See modules/uh/handling.ts: the words on the card are
     *  built there, so a board cannot phrase a handling rule differently
     *  from the courier's stop screen or the proof of delivery. */
    refrigerated: number; controlled: number; id_required: number; signature_rule: string;
}

/**
 * The short words a card shows, through the one presenter.
 *
 * `authorised_signers` IS DELIBERATELY NOT SELECTED and is passed empty.
 * It holds the caregiver a patient nominated, by name, and the note above
 * BOARD_COLUMNS is about not polling patient data onto a screen that does
 * not show it. handlingFlags never reads it -- it reads the two flags, the
 * ID stamp and the signature rule, all four of which the board does carry
 * -- so the words here are the same words as the courier's stop screen
 * and the proof of delivery, with nothing of a patient's in the payload.
 */
const flagsFor = (o: OrderRow): string[] =>
    handlingFlags(presentHandling({ ...o, authorised_signers: '' }));

/* ───────────────────────────────────────────────────────────── the delta
 *
 * A poll used to send the whole board: 361 KB, of which 340 KB was seven
 * hundred and fifty cards that had almost all been sent fifteen seconds
 * earlier unchanged.
 *
 * So the cards now travel in their own map, keyed by id, and `pool` and
 * `lanes` reference them by id. Given `?since=`, the map holds only the cards
 * that have moved since then, and the client keeps the rest from the last
 * poll.
 *
 * WHAT IS NEVER A DELTA: the membership and the counts. Every poll carries
 * the full set of ids in the pool and on every lane, and a summary taken over
 * every row of the day. That is deliberate and it is what makes this safe to
 * put in front of a dispatcher: the worst a cursor bug can do is leave a card
 * showing stale detail, never hide a delivery or miscount the day. And the
 * client can tell: an id it has no card for is a hole it can see, so it
 * refetches in full rather than rendering a gap.
 *
 * WHAT THIS DOES NOT FIX: the server still reads the same rows out of Turso
 * to compute the counts and the lane totals. This is bytes on the wire, not
 * load on the database. Said plainly because the obvious next assumption is
 * that it fixed both, and it did not.
 */

/** The shape a cursor must have: exactly what toISOString gives, which is
 *  what the trigger writes. Anything else is treated as no cursor at all
 *  rather than guessed at, because a half-understood cursor silently
 *  under-sends and that is the failure that looks like success. */
const CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const presentOrder = (o: OrderRow) => ({
    id: Number(o.id),
    siteId: Number(o.site_id),
    externalRef: o.external_ref,
    serviceType: o.service_type,
    recipientName: o.recipient_name,
    address: [o.address_line, o.address_line2].filter(Boolean).join(', '),
    city: o.city,
    zip: o.zip,
    zone: o.zone === null ? null : Number(o.zone),
    /* What it BILLS at, which the ZIP does not always decide. Answered here
       rather than on the card, so the board cannot phrase the rule
       differently from the order page or the invoice. */
    billingZone: ((): { zone: number | null; flat: boolean } => {
        const zipZone = o.zone === null || o.zone === undefined ? null : Number(o.zone);
        const flat = flatZoneFor(o.site_code ?? null, o.service_date);
        return flat === null ? { zone: zipZone, flat: false } : { zone: flat.zone, flat: true };
    })(),
    status: o.status,
    dueAt: o.due_at,
    assignedTo: o.assigned_to_username,
    signatureRequired: Boolean(o.signature_required),
    handlingFlags: flagsFor(o),
    sla: evaluateSla({
        status: o.status as OrderStatus,
        dueAt: o.due_at ? new Date(o.due_at) : null,
        arrivedAt: o.arrived_at ? new Date(o.arrived_at) : null,
        deliveredAt: o.delivered_at ? new Date(o.delivered_at) : null,
    }),
});

export function createBoardRouter({ client }: { client: Client }): Router {
    const router = Router({ mergeParams: true });
    /* A lead gets the board for their own pharmacies. It is the screen the
       role exists for: today's packages at their counter and the drivers on
       shift there. Scoped below, after every filter a caller can set. */
    const staff = requireProjectRole('admin', 'lead');

    router.get('/', staff, wrap(async (req, res) => {
        const project = req.project!;
        const q = req.query as Record<string, string | undefined>;
        const serviceDate = q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])
            ? q['serviceDate']
            : todayIn(project.timezone);

        /* The caller's cursor, or nothing. Nothing means send every card,
           which is what a first load and a filter change both want. */
        const since = q['since'] && CURSOR.test(q['since']) ? q['since'] : null;

        /* Filters narrow what a dispatcher looks at. They apply to the orders
         * on both sides of the board, so the counts stay consistent with what
         * is on screen. */
        const filters: string[] = [];
        const filterArgs: InValue[] = [];
        if (q['siteId']) { filters.push('o.site_id = ?'); filterArgs.push(Number(q['siteId'])); }
        if (q['serviceType']) { filters.push('o.service_type = ?'); filterArgs.push(String(q['serviceType'])); }
        /* ── FRIDGE AND CONTROLLED, THE SAME TWO THE ORDER LIST TOOK ─────
         *
         * Added 2 December 2026 alongside the order screen's filter, and
         * deliberately not left to that screen. Both screens draw a box
         * labelled Service from the same three levels, and one of them
         * offering two more options than the other is the inconsistency
         * that arrives as "the filter is broken on the board".
         *
         * It is also the more urgent half of the question. The order list
         * answers "which fridge items came back yesterday"; this answers
         * "which fridge items are still in a van", while there is still
         * something to do about it.
         *
         * Same OR semantics and the same dropping of unknown names as
         * modules/uh/orders.ts, which carries the long reason why these
         * are not service levels. */
        if (q['handling']) {
            const columns: Record<string, string> = {
                refrigerated: 'o.refrigerated',
                controlled: 'o.controlled',
            };
            const wanted = [...new Set(String(q['handling']).split(',').map((v) => v.trim()))]
                .filter((v) => v in columns)
                .map((v) => columns[v]!);
            if (wanted.length > 0) filters.push(`(${wanted.map((c) => `${c} = 1`).join(' OR ')})`);
        }
        if (q['zone'] === 'out_of_area') {
            /* Generated from FLAT_ZONE_SITES, same as orders.ts. A counter
               that bills flat has no out-of-area rate, so its unzoned rows
               are not what this question is asking about. */
            filters.push('o.zone IS NULL');
            for (const rule of FLAT_ZONE_SITES) {
                filters.push(`NOT (o.service_date >= ? AND LOWER(COALESCE(s.code, '')) = ?)`);
                filterArgs.push(rule.from, rule.site);
            }
        }
        else if (q['zone']) { filters.push('o.zone = ?'); filterArgs.push(Number(q['zone'])); }
        /* Last, so no query parameter can reach past it: a lead asking for
           another pharmacy's siteId gets their own sites ANDed with it, which
           is nothing. */
        const scope = leadScope(req);
        if (scope) { filters.push(scope.sql); filterArgs.push(...scope.args); }

        const filterSql = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';

        /* THE COUNTS COVER EVERY ROW. THEY NO LONGER READ EVERY ROW.
         *
         * This used to pull six columns for the whole day, 1,417 rows and
         * 209 KB out of Turso, on every poll by every dispatcher, in order to
         * count them in JavaScript. The comment that stood here said it was
         * deliberately not an aggregate, because overdue and dueSoon come out
         * of evaluateSla and writing those rules a second time in a CASE
         * expression is how the header starts disagreeing with the cards
         * under it.
         *
         * That reasoning was right and it is kept. What was wrong was the
         * conclusion that the whole day therefore had to be read.
         *
         * evaluateSla can only answer 'overdue' or 'due_soon' for an order
         * that is not cancelled, not delivered, not failed, and has a
         * deadline. Everything else it calls met, missed or not_applicable.
         * That is a property of lifecycle.ts, asserted in its own tests, and
         * it means the two counts that need the rule need only the open rows
         * that have a due_at. Every other count is arithmetic over statuses,
         * which is what GROUP BY is for.
         *
         * So: one aggregate for the shape of the day, and one narrow read of
         * the rows where a deadline can actually have been missed. The rule
         * still lives once, in evaluateSla, and is still the only thing that
         * decides overdue. It is just not fed a megabyte to decide it. */
        const tallies = await client.execute({
            sql: `SELECT o.site_id, o.status, COUNT(*) AS n, MAX(o.updated_at) AS last_changed
                    FROM orders o
                    LEFT JOIN sites s ON s.id = o.site_id
                   WHERE o.project_id = ? AND o.service_date = ?${filterSql}
                   GROUP BY o.site_id, o.status`,
            args: [project.id, serviceDate, ...filterArgs],
        });

        /* The rows a deadline can still be missed on. Three columns, and
           settled work excluded, because evaluateSla cannot call any of it
           overdue. At nine in the morning this is most of the day and at six
           in the evening it is almost nothing, which is the right shape: the
           query gets cheaper exactly as the board gets busier. */
        const atRisk = await client.execute({
            sql: `SELECT o.site_id, o.status, o.due_at FROM orders o
                    LEFT JOIN sites s ON s.id = o.site_id
                   WHERE o.project_id = ? AND o.service_date = ?${filterSql}
                     AND o.status NOT IN ('delivered', 'failed', 'cancelled')
                     AND o.due_at IS NOT NULL`,
            args: [project.id, serviceDate, ...filterArgs],
        });

        /* The cursor handed back, taken over EVERY row of the day rather than
           over the cards that fitted under the cap. Taking it from the loaded
           cards would advance it past a change in a settled order the cap
           dropped, and that change would then never be sent.

           MAX(updated_at) per group, so the aggregate carries it and there is
           no second walk of the day. Asking for it separately was measured at
           213 ms to 640 ms on a poll, because the index is
           (project_id, updated_at) and cannot seek on service_date.

           The next poll asks for `updated_at >= cursor`, not `>`, so the row
           that set the mark comes back once more. One redundant card beats a
           dropped one, and a change landing after this read carries a later
           stamp and is caught next time. */
        let cursor: string | null = null;
        for (const r of tallies.rows) {
            const at = r['last_changed'] === null ? null : String(r['last_changed']);
            if (at !== null && (cursor === null || at > cursor)) cursor = at;
        }

        const limit = Math.min(BOARD_MAX, Math.max(1, Number(q['limit'] ?? BOARD_DEFAULT) || BOARD_DEFAULT));

        /* SETTLED WORK GOES LAST, so that if anything is dropped it is the
         * part of the day that is already finished. A delivered order on a
         * dispatch board is history; an unassigned one at 4pm is the job.
         * Within each group the existing order is kept, with the deadline key
         * normalised so the nulls sort last rather than comparing as NULL.
         *
         * ─────────────────────────────────────────────────────────────────
         * TWO QUESTIONS, AND ONLY ONE OF THEM IS ABOUT PATIENTS.
         *
         * The board needs to know WHICH orders are where: what is in the pool
         * at each counter, what is on each lane and in what order, and how
         * each stands against its deadline. Four columns answer all of that.
         *
         * It also needs the CARD: the recipient, the address, the reference,
         * the signature flag. Seventeen columns, and after the delta it sends
         * perhaps one of them per poll while reading seven hundred and fifty.
         *
         * So on a delta poll those are asked separately: the narrow one over
         * the whole board, the wide one restricted to what actually moved.
         * 302 KB becomes about 40.
         *
         * ON A FULL LOAD IT STAYS ONE QUERY. Splitting it there would read
         * the day twice to send it once, and a first load has to send every
         * card anyway. `since` is what decides, which means the expensive
         * shape is the rare one. */
        /* Four columns, and updated_at is deliberately NOT one of them. It
           was, until the card read started asking for `updated_at >= since`
           itself: anything the card query returned has moved and anything it
           did not has not, so carrying the stamp on every slot was 751 ISO
           strings, 18 KB a poll, to re-derive something already known. */
        const SLOT_COLUMNS = 'o.id, o.site_id, o.status, o.due_at';
        const ordering = `ORDER BY CASE WHEN o.status IN ('delivered','failed','cancelled') THEN 1 ELSE 0 END,
                                   COALESCE(o.due_at, '~'), o.id
                          LIMIT ${limit + 1}`;

        const slotRows = await client.execute({
            sql: `SELECT ${since === null ? BOARD_COLUMNS : SLOT_COLUMNS} FROM orders o
                  LEFT JOIN sites s ON s.id = o.site_id
                  WHERE o.project_id = ? AND o.service_date = ?${filterSql}
                  ${ordering}`,
            args: [project.id, serviceDate, ...filterArgs],
        });

        const found = slotRows.rows as unknown as OrderRow[];
        const truncated = found.length > limit;
        const kept = truncated ? found.slice(0, limit) : found;

        /* What the board reasons with: where each order is and how it stands.
           evaluateSla is fed status and dueAt only, which is all it reads for
           anything that is not closed; a closed order's state is 'met' or
           'missed' and the board asks neither of those of a slot. */
        const slotSla = (status: string, dueAt: string | null) => evaluateSla({
            status: status as OrderStatus,
            dueAt: dueAt ? new Date(dueAt) : null,
            arrivedAt: null,
            deliveredAt: null,
        });
        const slots = kept.map((o) => ({
            id: Number(o.id),
            siteId: Number(o.site_id),
            status: String(o.status),
            sla: slotSla(String(o.status), o.due_at),
        }));
        const slotById = new Map(slots.map((sl) => [sl.id, sl]));

        /* The cards themselves. On a full load they are already in hand; on a
           delta only the ones that moved are fetched, and `>=` matches the
           cursor the response hands back. */
        const cardRows = since === null
            ? kept
            : (await client.execute({
                sql: `SELECT ${BOARD_COLUMNS} FROM orders o
                      LEFT JOIN sites s ON s.id = o.site_id
                      WHERE o.project_id = ? AND o.service_date = ?${filterSql}
                        AND o.updated_at >= ?
                      ${ordering}`,
                args: [project.id, serviceDate, ...filterArgs, since],
            })).rows as unknown as OrderRow[];

        const byId = new Map(cardRows.map((o) => [Number(o.id), presentOrder(o)]));

        const sites = await client.execute({
            sql: 'SELECT id, code, name FROM sites WHERE project_id = ? ORDER BY name',
            args: [project.id],
        });
        const siteById = new Map(sites.rows.map((s) => [Number(s['id']), { id: Number(s['id']), code: String(s['code']), name: String(s['name']) }]));

        const runs = await client.execute({
            sql: `SELECT * FROM runs WHERE project_id = ? AND service_date = ? AND status != 'cancelled' ORDER BY id`,
            args: [project.id, serviceDate],
        });
        const stops = await client.execute({
            sql: `SELECT s.run_id, s.order_id, s.sequence FROM run_stops s
                  JOIN runs r ON r.id = s.run_id
                  WHERE s.project_id = ? AND r.service_date = ? ORDER BY s.sequence, s.id`,
            args: [project.id, serviceDate],
        });

        const stopsByRun = new Map<number, Array<{ orderId: number; sequence: number }>>();
        const assignedIds = new Set<number>();
        for (const s of stops.rows) {
            const runId = Number(s['run_id']);
            const orderId = Number(s['order_id']);
            assignedIds.add(orderId);
            if (!stopsByRun.has(runId)) stopsByRun.set(runId, []);
            stopsByRun.get(runId)!.push({ orderId, sequence: Number(s['sequence']) });
        }

        /* Last seen comes from the session table: it is when the courier last
         * used the app, which is real and already recorded. It is not
         * location tracking, and the plan says the platform does not do that:
         * a courier's position is known from the events they send, and only
         * then. */
        /* Every session, revoked ones included. The question is "when did this
         * person last use the app", and signing out does not unmake that.
         * With `revoked_at IS NULL` on the join, a courier who finished their
         * round and signed out came back as last_seen NULL, which the board
         * renders as "never signed in" beside the run they just completed.
         * Never and not-any-more are different things to a dispatcher deciding
         * whether to ring somebody. Found by walking docs/day-rehearsal.md. */
        /* ON SHIFT AND SEEN RECENTLY ARE DIFFERENT QUESTIONS, AND THE BOARD
         * USED TO ANSWER ONLY ONE OF THEM.
         *
         * `present` is "has used the app in the last ten minutes". The board
         * printed that as "(not on shift)", which is a different claim and
         * frequently a false one: a driver who IS on shift but whose phone
         * has been in a pocket between two addresses for eleven minutes read
         * as off shift, and a dispatcher deciding where to send the next STAT
         * would skip the nearest person on that basis.
         *
         * There was no better answer available when that label was written --
         * nothing opened a shift from the web, and the phone app's shift
         * control was never wired up, so the shifts table was close to empty
         * and reading it would have said "nobody is working" all day. Both
         * clients open shifts now, so the real answer exists and the board
         * asks for it.
         *
         * Both are returned. They mean different things to a dispatcher: not
         * on shift is "this person is not working today", while on shift and
         * not seen for an hour is "working, but their phone has not spoken to
         * us, so ring them". Collapsing those two into one word is what
         * produced the misleading label in the first place. */
        /* ─────────────────────────────────────────────── who gets listed
         *
         * TWO ROSTERS THAT DISAGREED, AND THE BOARD SHOWED THE SMALLER ONE.
         *
         * modules/uh/shifts.ts lets `admin`, `lead` and `courier` open a
         * shift. This asked for `courier` and `lead`, inner-joined, and
         * added `u.status = 'active'`. So a driver could tap Go on shift,
         * get a 201 and a phone that said they were working, and never
         * appear here -- not in the lanes, not in the on-shift count the
         * planner reads, not in the courier picker. Dispatch had no way to
         * see them and no way to give them work. Found on 28 October with a
         * driver standing in a car park.
         *
         * The rule now: you are listed if you could be given work (courier
         * or lead), OR IF YOU ARE ON SHIFT, whatever your role and whatever
         * your status. The second half is the one that matters. Somebody on
         * an open shift may be holding packages, and a board that hides
         * them hides the packages too.
         *
         * `project_role` comes back so the screen can say when those two
         * reasons disagree: an admin on shift is a real person driving, and
         * also a sign that somebody's membership is wrong.
         *
         * The membership join stays inner, which is safe: requireProjectRole
         * means a shift cannot be opened without one. */
        const presence = await client.execute({
            sql: `SELECT u.username, u.name, m.role AS project_role, u.status AS user_status,
                         json_extract(m.settings, '$.homeSiteId') AS home_site_id,
                         json_extract(m.settings, '$.alsoCovers') AS also_covers,
                         MAX(s.last_seen_at) AS last_seen,
                         MAX(CASE WHEN sh.id IS NULL THEN 0 ELSE 1 END) AS on_shift,
                         MIN(sh.started_at) AS shift_started
                  FROM users u
                  JOIN memberships m ON m.user_id = u.id AND m.project_id = ?
                  LEFT JOIN sessions s ON s.user_id = u.id
                  LEFT JOIN shifts sh ON sh.courier_username = u.username
                       AND sh.project_id = ? AND sh.ended_at IS NULL
                  WHERE u.status = 'active'
                     OR EXISTS (SELECT 1 FROM shifts x
                                 WHERE x.courier_username = u.username
                                   AND x.project_id = ? AND x.ended_at IS NULL)
                  GROUP BY u.username, u.name, m.role, u.status
                  /* A lead appears because a site manager covers a route
                     when a driver does not turn up, and a dispatcher cannot
                     drop a run on somebody the board will not show.
                     Assignment itself never needed this -- courierIsMember
                     in runs.ts checks membership and not role -- so the
                     only thing missing was the name on the screen. See the
                     note on operate in stop.ts. */
                  HAVING m.role IN ('courier', 'lead')
                      OR MAX(CASE WHEN sh.id IS NULL THEN 0 ELSE 1 END) = 1
                  ORDER BY u.name`,
            args: [project.id, project.id, project.id],
        });
        const now = Date.now();
        const couriers = presence.rows.map((r) => {
            const lastSeenAt = r['last_seen'] === null ? null : String(r['last_seen']);
            const minutesAgo = lastSeenAt === null ? null : Math.round((now - Date.parse(lastSeenAt)) / 60000);
            const role = String(r['project_role']);
            const onShift = Number(r['on_shift']) === 1;
            return {
                username: String(r['username']),
                name: String(r['name']),
                lastSeenAt,
                minutesSinceSeen: minutesAgo,
                present: minutesAgo !== null && minutesAgo <= PRESENT_WITHIN_MINUTES,
                /* The shifts table, not an inference from activity. */
                onShift,
                shiftStartedAt: r['shift_started'] === null ? null : String(r['shift_started']),
                /** Their standing pharmacy, or null for a floater. */
                homeSiteId: r['home_site_id'] === null || r['home_site_id'] === undefined
                    ? null : Number(r['home_site_id']),
                /** Other counters they may be given work for.
                 *
                 *  THE ASSIGNMENT DROPDOWN READS THIS. A pharmacy offers its
                 *  own drivers, and without a cover list Wheatley -- which
                 *  nobody is based at, because it is run from Vida as part of
                 *  the same round -- would have an empty dropdown and an
                 *  unassignable list. */
                alsoCovers: coverList(r['also_covers']),
                projectRole: role,
                /** On shift for a reason the roster does not otherwise allow.
                 *  Shown, because the person is real; flagged, because the
                 *  membership behind it probably wants fixing. */
                offRoster: onShift && role !== 'courier' && role !== 'lead',
                /** Disabled mid-shift. They may still be carrying packages. */
                inactive: String(r['user_status']) !== 'active',
            };
        });
        const courierByUsername = new Map(couriers.map((c) => [c.username, c]));

        /* WHERE THE COURIER WAS, not where they are.
         *
         * Derived from the events they sent, and from nothing else. The
         * platform does not track a courier continuously: a phone that
         * reported a position at 14:02 is evidence about 14:02, so the age
         * travels with the position and the board shows it. A stale position
         * presented as a live one is worse than no position, because a
         * dispatcher would route around a courier who is no longer there.
         *
         * The subquery picks each courier's most recent event that actually
         * carried coordinates: an event sent from a basement has none, and
         * falling back to the one before it is more honest than nothing. */
        const positions = await client.execute({
            sql: `SELECT e.actor, e.lat, e.lng, e.at, e.type, e.order_id
                  FROM custody_events e
                  JOIN (
                      SELECT actor, MAX(id) AS id FROM custody_events
                      WHERE project_id = ? AND lat IS NOT NULL AND at >= ?
                      GROUP BY actor
                  ) last ON last.id = e.id`,
            /* Bounded by hours, not by the service date. `at` is UTC and a
               service date is a Chicago date, so a date bound would quietly
               include five hours of the previous evening. Twelve hours covers
               the longest shift and nothing older is worth showing. */
            args: [project.id, new Date(now - POSITION_WINDOW_HOURS * 60 * 60 * 1000).toISOString()],
        });
        const positionByUsername = new Map(positions.rows.map((r) => {
            const at = String(r['at']);
            const minutes = Math.round((now - Date.parse(at)) / 60000);
            return [String(r['actor']), {
                lat: Number(r['lat']),
                lng: Number(r['lng']),
                at,
                minutesAgo: minutes,
                fresh: minutes <= POSITION_FRESH_MINUTES,
                /* What they were doing when the phone reported it, so a
                   dispatcher can tell "at a door" from "left the pharmacy". */
                event: String(r['type']),
                orderId: r['order_id'] === null ? null : Number(r['order_id']),
            }];
        }));

        /* What has happened since the dispatcher last looked. The board is
         * polled, so this is what makes a poll worth reading: the counts alone
         * change without saying who did what. */
        const feed = await client.execute({
            sql: `SELECT e.id, e.at, e.actor, e.type, e.order_id, e.reason, e.signed_name, e.lat, e.lng,
                         o.recipient_name, o.external_ref, o.status AS order_status, pn.note
                  FROM custody_events e
                  JOIN orders o ON o.id = e.order_id
                  /* A dry run's custody row carries the reason CODE; the words
                     the courier typed are on the package, because the contract
                     bills a dry run per item. A dispatcher needs the words. */
                  LEFT JOIN (
                      SELECT order_id, MIN(NULLIF(failure_note, '')) AS note
                      FROM packages WHERE project_id = ? GROUP BY order_id
                  ) pn ON pn.order_id = e.order_id
                  WHERE e.project_id = ? AND o.service_date = ?
                    AND e.type IN (${FEED_TYPES.map(() => '?').join(',')})
                  /* By WHEN IT HAPPENED, not by when the row was written.
                     The order detail page deliberately reads by id, because
                     that is the append order and the chain of custody. This is
                     a different question: a panel headed "what just happened",
                     against ages shown in minutes, must not put an hour-old
                     event at the top because a queued phone delivered it late
                     (ticket 2.7 makes that ordinary). */
                  ORDER BY e.at DESC, e.id DESC LIMIT ?`,
            args: [project.id, project.id, serviceDate, ...FEED_TYPES, FEED_LIMIT],
        });
        const activity = feed.rows.map((r) => ({
            id: Number(r['id']),
            at: String(r['at']),
            minutesAgo: Math.round((now - Date.parse(String(r['at']))) / 60000),
            actor: String(r['actor']),
            courierName: courierByUsername.get(String(r['actor']))?.name ?? String(r['actor']),
            type: String(r['type']),
            orderId: Number(r['order_id']),
            externalRef: String(r['external_ref']),
            recipientName: String(r['recipient_name']),
            orderStatus: String(r['order_status']),
            /* The reason code, and separately the courier's own words. The
               words are the single most useful thing on this feed; the code is
               what the invoice line rests on. */
            reason: String(r['reason']),
            note: r['type'] === 'attempted' ? String(r['note'] ?? '') : '',
            hasPosition: r['lat'] !== null,
        }));

        const lanes = runs.rows.map((r) => {
            const runId = Number(r['id']);
            /* Over slots, not cards. A lane needs where each stop stands,
               not who lives there, and the card may legitimately not have
               been fetched on a delta poll. */
            const laneStops = (stopsByRun.get(runId) ?? [])
                .map((s) => ({ sequence: s.sequence, slot: slotById.get(s.orderId) ?? null }))
                .filter((s): s is { sequence: number; slot: NonNullable<ReturnType<typeof slotById.get>> } => s.slot !== null);

            const remaining = laneStops.filter((s) => (OPEN_STATUSES as readonly string[]).includes(s.slot.status));
            const username = String(r['courier_username']);
            return {
                run: {
                    id: runId,
                    courierUsername: username,
                    serviceDate: String(r['service_date']),
                    label: String(r['label']),
                    status: String(r['status']),
                    startedAt: r['started_at'] === null ? null : String(r['started_at']),
                },
                courier: {
                    /* The fallback is a courier who holds a run but is no
                       longer an active member of the project. Not on shift
                       and not seen, which is the truthful reading. */
                    ...(courierByUsername.get(username) ?? {
                        username, name: username, lastSeenAt: null, minutesSinceSeen: null,
                        present: false, onShift: false, shiftStartedAt: null,
                        homeSiteId: null, alsoCovers: [], projectRole: '', offRoster: false, inactive: true,
                    }),
                    position: positionByUsername.get(username) ?? null,
                },
                /* By id. The card itself is in `orders`, once, however many
                   lanes and pools would otherwise have embedded a copy. */
                stops: laneStops.map((st) => ({ sequence: st.sequence, orderId: st.slot.id })),
                /** The next stop that still needs doing, which is where the courier is working. */
                currentStopOrderId: remaining[0]?.slot.id ?? null,
                counts: {
                    total: laneStops.length,
                    remaining: remaining.length,
                    done: laneStops.length - remaining.length,
                    overdue: laneStops.filter((s) => s.slot.sla.state === 'overdue').length,
                },
            };
        });

        /* The pool is what nobody is carrying: not on a run, and not already
         * settled. Grouped by pharmacy because that is how the work arrives
         * and how a dispatcher batches it. */
        const poolOrders = slots.filter((o) => !assignedIds.has(o.id) && (o.status === 'ready' || o.status === 'pending'));
        const poolBySite = new Map<number, typeof poolOrders>();
        for (const o of poolOrders) {
            if (!poolBySite.has(o.siteId)) poolBySite.set(o.siteId, []);
            poolBySite.get(o.siteId)!.push(o);
        }
        const pool = [...poolBySite.entries()]
            .map(([siteId, list]) => ({
                site: siteById.get(siteId) ?? { id: siteId, code: '', name: `Site ${siteId}` },
                /* Ids, in the order they were going to be rendered in. The
                   order matters and the client cannot recover it from a map,
                   so it travels here. */
                orderIds: list.map((o) => o.id),
                overdue: list.filter((o) => o.sla.state === 'overdue').length,
            }))
            .sort((a, b) => a.site.name.localeCompare(b.site.name));

        /* OVER EVERY ROW OF THE DAY, not over the cards that fitted. The
           header is the thing a dispatcher trusts; a count that quietly meant
           "of the first 750" would be worse than no count. */
        const countedAt = new Date();

        /* evaluateSla, unchanged and still the only thing that decides a
           deadline. Fed the at-risk rows: arrivedAt and deliveredAt are null
           because a row in this set is by definition not delivered and not
           failed, and the function only reads them on the closed branch. */
        const slaStateOf = (r: Record<string, unknown>) => evaluateSla({
            status: String(r['status']) as OrderStatus,
            dueAt: r['due_at'] ? new Date(String(r['due_at'])) : null,
            arrivedAt: null,
            deliveredAt: null,
        }, countedAt).state;

        /* The day's shape, from the aggregate. */
        const perStatus = new Map<string, number>();
        const perSite = new Map<number, { total: number; open: number; overdue: number }>();
        let total = 0;
        for (const r of tallies.rows) {
            const status = String(r['status']);
            const siteId = Number(r['site_id']);
            const n = Number(r['n']);
            total += n;
            perStatus.set(status, (perStatus.get(status) ?? 0) + n);
            const at = perSite.get(siteId) ?? { total: 0, open: 0, overdue: 0 };
            at.total += n;
            if ((OPEN_STATUSES as readonly string[]).includes(status)) at.open += n;
            perSite.set(siteId, at);
        }

        /* The two counts that need the rule, from the narrow read. */
        let overdue = 0;
        let dueSoon = 0;
        for (const r of atRisk.rows as unknown as Array<Record<string, unknown>>) {
            const state = slaStateOf(r);
            if (state === 'overdue') {
                overdue += 1;
                const siteId = Number(r['site_id']);
                const at = perSite.get(siteId) ?? { total: 0, open: 0, overdue: 0 };
                at.overdue += 1;
                perSite.set(siteId, at);
            } else if (state === 'due_soon') {
                dueSoon += 1;
            }
        }

        const summary = {
            total,
            /* The only count still taken from the loaded cards, because
               "unassigned" is a fact about run stops rather than about the
               order row. It is the open, unassigned work, which is the part
               the cap keeps first, so it is exact until the day's open work
               alone exceeds the cap. */
            unassigned: poolOrders.length,
            assigned: perStatus.get('assigned') ?? 0,
            inTransit: perStatus.get('picked_up') ?? 0,
            delivered: perStatus.get('delivered') ?? 0,
            failed: perStatus.get('failed') ?? 0,
            overdue,
            dueSoon,
        };

        /* PER PHARMACY, OVER EVERY ROW OF THE DAY.
         *
         * At University Health's real volume a whole-contract board is 1,417
         * cards on a Tuesday, which is not a screen anybody can work. The
         * answer is to work one counter at a time, and a dispatcher cannot
         * choose a counter without knowing what is on each. Built from the
         * same two reads as the summary, so they are the day rather than the
         * page and cannot disagree with the header above them. */
        const bySite = [...perSite.entries()].map(([id, at]) => ({
            site: siteById.get(id) ?? { id, code: '', name: `Site ${id}` },
            ...at,
        })).sort((a, b) => b.total - a.total);

        const withPositions = couriers.map((c) => ({ ...c, position: positionByUsername.get(c.username) ?? null }));

        /* ──────────────────────────────────────────────── what to send
         *
         * Only the cards somebody on this board references, and of those only
         * the ones that have moved. A card loaded for the counts but sitting
         * in neither the pool nor a lane was never sent before this change
         * either; what is new is that an unchanged one is not sent twice.
         *
         * `since` being absent sends everything, which is what a first load
         * and a filter change both need. */
        const shown = new Set<number>();
        for (const p of pool) for (const id of p.orderIds) shown.add(id);
        for (const l of lanes) for (const st of l.stops) shown.add(st.orderId);

        const cards: Record<string, unknown> = {};
        let omitted = 0;
        for (const id of shown) {
            const card = byId.get(id);
            /* On a delta the card query already asked for `updated_at >=
               since`, so anything byId holds has moved and anything it does
               not hold has not. The stamp comparison that used to be here was
               filtering a list that was already filtered. */
            if (card === undefined) { omitted += 1; continue; }
            cards[String(id)] = card;
        }

        // Counts and ids only; the board is full of patient addresses.
        await req.audit('board.read', 'board', serviceDate, {
            orders: slots.length, lanes: lanes.length, unassigned: poolOrders.length,
            sent: Object.keys(cards).length, omitted,
        });

        res.json({
            serviceDate,
            generatedAt: new Date().toISOString(),
            timezone: project.timezone,
            summary,
            /** The cards, by id. Pass `cursor` back as `?since=` and the next
             *  poll carries only the ones that moved. */
            orders: cards,
            /** Hand this back as `?since=`. Null when the day has no orders. */
            cursor,
            /** True when `orders` holds every card this board references, so
             *  a client with nothing cached can render from this alone. A
             *  client that asked with `since` and finds an id it has no card
             *  for should refetch without one; that is a hole it can see
             *  rather than a gap it would draw. */
            complete: since === null,
            /* Said out loud rather than inferred from a round number of cards.
               When this is true the counts above are still the whole day; it
               is the cards below that are a subset, settled work dropped
               first. */
            carrying: { shown: slots.length, of: summary.total, limit, truncated },
            /** Every pharmacy with work today, busiest first, so a dispatcher
             *  can pick a counter rather than scroll a contract. */
            bySite,
            pool,
            lanes,
            couriers: withPositions,
            /** Couriers with no run today, so a dispatcher can start one. */
            idleCouriers: withPositions.filter((c) => !lanes.some((l) => l.run.courierUsername === c.username)),
            /** Courier events, newest first. What a poll is actually for. */
            activity,
        });
    }));

    return router;
}
