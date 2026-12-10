/* What we have texted patients, and whether it arrived.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS SCREEN DID NOT EXIST UNTIL NOW, AND WHY THAT WAS A PROBLEM.
 *
 * On 30 November 2026 three hundred and seventy texts went to patients in
 * one day -- more than the system had sent in its whole life before it --
 * and there was no way to look at them. `patient_messages` had exactly four
 * readers: the Twilio status webhook, two cleanup paths that delete rows
 * with their order, a COUNT on the clustering result, and a command-line
 * audit script. Not one of them was a screen.
 *
 * The only thing dispatch ever saw was a number on a dialog at the moment
 * of clustering -- "N patients being told" -- which is gone as soon as the
 * dialog closes and says nothing about whether any of them arrived.
 *
 * So the state of play was: we send PHI-adjacent messages to several
 * hundred real people a day, Twilio tells us what happened to each one, we
 * store that faithfully, and nobody can read it without database
 * credentials. That is not a missing feature, it is an unauditable
 * outbound channel.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * IT IS THE OTHER HALF OF patient-replies.ts.
 *
 * That module answers "what did patients say to us". This one answers "what
 * did we say to patients". They are deliberately separate tables, separate
 * routers and separate screens, because they are separate questions and the
 * replies page exists to be a short list of things needing action -- which
 * it would stop being the moment several hundred outbound rows joined it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DISPATCH ONLY, THE SAME AS REPLIES, AND FOR A NARROWER REASON.
 *
 * The BODY here is ours, not a patient's: a template that names no
 * pharmacy, no medication and no reference, so it carries nothing a counter
 * could not already see. The PHONE NUMBER is the reason for the
 * restriction. A list of several hundred numbers, each beside a patient's
 * name and the fact that a medical courier is coming, is the most
 * identifying payload this module produces. Dispatch needs it to ring
 * somebody back. Nine pharmacy counters do not need all of it to dispense.
 *
 * A site-scoped version for counters is a reasonable thing to want later.
 * It is not this, and it should not be bolted on by relaxing the role here.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE COUNTS ARE COMPUTED SEPARATELY FROM THE LIST, ON PURPOSE.
 *
 * A day can hold more rows than one page should carry, so the list is
 * capped. A summary derived from a capped list would quietly under-report
 * exactly on the days worth looking at -- the busy ones. So the totals come
 * from their own aggregate over the whole day and stay true when the list
 * below them is cut short.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Client } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { instantAt, todayIn } from '../../core/dates';

type Handler = (req: Request, res: Response) => Promise<void>;
/* Defined here rather than imported, the way every other module in this
   directory defines it: there is no shared one to import. */
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A busy day is around four hundred. This is a ceiling on the LIST only;
 *  the summary above it counts the whole day whatever happens here. */
const MOST = 500;

/**
 * ONE PAGE OF TEXTS, AND THE CEILING ON ASKING FOR MORE.
 *
 * MOST above is still the cap on the day's tally query; these two are the
 * page. Before them this screen answered "what went out today" and nothing
 * else: one day at a time, every row of it at once, no way to look at one
 * pharmacy or one week. On 9 December 2026 a day was 450 texts.
 */
const PAGE = 50;
const PAGE_MAX = 500;

/** The day after `date`, as YYYY-MM-DD. Plain UTC arithmetic on a bare
 *  calendar date -- no zone involved yet, because the zone is applied by
 *  instantAt when the two dates are turned into instants. */
function nextDay(date: string): string {
    const at = new Date(`${date}T00:00:00.000Z`);
    at.setUTCDate(at.getUTCDate() + 1);
    return at.toISOString().slice(0, 10);
}

interface TextRow {
    id: number;
    phone: string;
    kind: string;
    body: string;
    created_at: string;
    sent_at: string | null;
    delivered_at: string | null;
    failed_reason: string;
    provider_status: string;
    provider_error: string;
    order_id: number;
    order_ref: string | null;
    recipient_name: string | null;
    service_date: string | null;
    order_status: string | null;
    site_name: string | null;
}

/**
 * Four words for what became of one message, in the order they happen.
 *
 * FAILED IS CHECKED FIRST and the others in reverse chronology, because a
 * row can satisfy more than one of these at once and the latest true thing
 * is the one to show. A message Twilio accepted and then could not deliver
 * has both `sent_at` and a failure against it; calling that one "sent"
 * would be the single most misleading word on the page.
 */
function outcomeOf(r: TextRow): 'failed' | 'delivered' | 'sent' | 'waiting' {
    if (r.failed_reason !== '' || r.provider_error !== '') return 'failed';
    if (r.delivered_at !== null) return 'delivered';
    if (r.sent_at !== null) return 'sent';
    return 'waiting';
}

const present = (r: TextRow) => ({
    id: Number(r.id),
    phone: r.phone,
    kind: r.kind,
    /* OUR OWN WORDS, stored as sent and never re-rendered. Shown because
       "what exactly was this person told" is a question somebody will be
       asked on the telephone, and reconstructing it from a template a week
       later answers a different question. */
    body: r.body,
    queuedAt: r.created_at,
    sentAt: r.sent_at,
    deliveredAt: r.delivered_at,
    outcome: outcomeOf(r),
    /* Twilio's own word ('queued', 'sent', 'delivered', 'undelivered') and
       its reason when there is one. Kept beside our four-word summary
       rather than folded into it: when the two disagree, the disagreement
       is the thing worth seeing. */
    providerStatus: r.provider_status,
    /* The carrier's reason, which is the half that decides the fix. */
    problem: r.provider_error !== '' ? r.provider_error : r.failed_reason,
    order: {
        id: Number(r.order_id),
        reference: r.order_ref ?? '',
        patient: r.recipient_name ?? '',
        serviceDate: r.service_date ?? '',
        status: r.order_status ?? '',
        pharmacy: r.site_name ?? '',
    },
});

export function createPatientTextsRouter({ client }: { client: Client }): Router {
    const router = Router({ mergeParams: true });

    /* NOT 'pharmacy'. See the header: it is the bulk of phone numbers, not
       the message, that decides this. */
    const dispatch = requireProjectRole('admin', 'lead');

    router.get('/', dispatch, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const zone = req.project!.timezone;

        /* TODAY IN THE PROJECT'S ZONE, not in UTC. The distinction is not
           academic here: San Antonio is six hours behind UTC, so every text
           sent after six in the evening local time already belongs to
           tomorrow by UTC reckoning. Grouping on substr(sent_at, 1, 10) --
           which is what the command-line audit does, and is fine for a
           coarse history -- would file the evening's deliveries under the
           wrong day on a screen whose entire purpose is "today". */
        const asked = q['day'];
        const day = asked !== undefined && DATE.test(asked) ? asked : todayIn(zone);

        /* A RANGE, OR THE ONE DAY. `day` is what this screen was built on
           and still answers a visit with no query at all; from/to widen it
           to a span, which is what somebody asking "did this pharmacy get
           its texts last week" needs. Both ends are inclusive days, turned
           into instants in the PROJECT'S zone for the same reason the
           single day is -- see the note above; a span reckoned in UTC files
           every evening's deliveries under the wrong end of it. */
        const askedFrom = q['from'];
        const askedTo = q['to'];
        const spanFrom = askedFrom !== undefined && DATE.test(askedFrom) ? askedFrom : null;
        const spanTo = askedTo !== undefined && DATE.test(askedTo) ? askedTo : null;
        const firstDay = spanFrom ?? spanTo ?? day;
        const lastDay = spanTo ?? spanFrom ?? day;
        const from = instantAt(firstDay, 0, 0, zone).toISOString();
        const to = instantAt(nextDay(lastDay), 0, 0, zone).toISOString();

        /* SENT THAT DAY, OR STILL WAITING FROM THAT DAY.
           Two clauses rather than one on created_at, because the two
           moments genuinely differ: a queue written while the project was
           paused sits there and goes out whenever it is resumed, and a row
           queued on Monday and sent on Tuesday belongs on Tuesday's page by
           the first clause and on neither by the second. Anything still
           unsent is filed under the day it was queued, because that is the
           only date it has. */
        const window = `((m.sent_at >= ? AND m.sent_at < ?)
                       OR (m.sent_at IS NULL AND m.created_at >= ? AND m.created_at < ?))`;
        const windowArgs = [from, to, from, to];

        /* NARROWED ON THE SERVER, NOT IN THE BROWSER.
           Filtering the loaded rows client-side would be less code and
           quietly wrong: the list is capped at MOST, so on the one kind of
           day where "show me only the problems" matters -- a busy one --
           the browser would be filtering a truncated list and reporting
           "no failures" from rows it was never sent. */
        const problems = `(m.failed_reason != '' OR m.provider_error != ''
                           OR (m.sent_at IS NULL AND m.created_at < ?))`;
        const onlyProblems = q['only'] === 'problems';
        /* A row queued and still unsent counts as a problem only once it has
           had time to go. The sweep runs every couple of minutes, so an
           hour is generous and will not flag the morning's queue while it
           is draining. */
        const stale = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        /* WHICH COUNTER. By the delivery the text belongs to, so a text
           with no order -- there are none today, but the column is
           nullable -- drops out of a filtered view rather than appearing
           under whichever pharmacy sorted first. */
        const siteId = Number(q['siteId']);
        const bySite = Number.isInteger(siteId) && siteId > 0;
        const siteClause = bySite ? ' AND o.site_id = ?' : '';

        const narrow = (onlyProblems ? ` AND ${problems}` : '') + siteClause;
        const narrowArgs = [...(onlyProblems ? [stale] : []), ...(bySite ? [siteId] : [])];

        /* The tally and the kinds roll-up read the same slice as the page,
           so they need the join too once a pharmacy is named. Without it
           the summary would describe the whole day while the table under
           it showed one counter, which is the kind of disagreement nobody
           reports and everybody mistrusts. */
        const tallyJoin = bySite ? ' LEFT JOIN orders o ON o.id = m.order_id' : '';

        const askedLimit = Number(q['limit']);
        const limit = Number.isInteger(askedLimit) && askedLimit > 0
            ? Math.min(askedLimit, PAGE_MAX) : PAGE;
        const askedOffset = Number(q['offset']);
        const offset = Number.isInteger(askedOffset) && askedOffset > 0 ? askedOffset : 0;

        const rs = await client.execute({
            sql: `SELECT m.id, m.phone, m.kind, m.body, m.created_at, m.sent_at,
                         m.delivered_at, m.failed_reason, m.provider_status,
                         m.provider_error, m.order_id,
                         o.external_ref AS order_ref,
                         o.recipient_name AS recipient_name,
                         o.service_date AS service_date,
                         o.status AS order_status,
                         s.name AS site_name
                    FROM patient_messages m
                    LEFT JOIN orders o ON o.id = m.order_id
                    LEFT JOIN sites s ON s.id = o.site_id
                   WHERE m.project_id = ? AND ${window}${narrow}
                   ORDER BY COALESCE(m.sent_at, m.created_at) DESC, m.id DESC
                   LIMIT ? OFFSET ?`,
            args: [req.project!.id, ...windowArgs, ...narrowArgs, limit, offset],
        });

        const rows = rs.rows as unknown as TextRow[];
        const shown = rows.map(present);

        /* THE WHOLE DAY, not the page. See the header. */
        const tally = await client.execute({
            sql: `SELECT COUNT(*) AS total,
                         SUM(CASE WHEN m.failed_reason != '' OR m.provider_error != ''
                                  THEN 1 ELSE 0 END) AS failed,
                         SUM(CASE WHEN m.failed_reason = '' AND m.provider_error = ''
                                   AND m.delivered_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered,
                         SUM(CASE WHEN m.failed_reason = '' AND m.provider_error = ''
                                   AND m.delivered_at IS NULL AND m.sent_at IS NOT NULL
                                  THEN 1 ELSE 0 END) AS sent,
                         SUM(CASE WHEN m.failed_reason = '' AND m.provider_error = ''
                                   AND m.sent_at IS NULL THEN 1 ELSE 0 END) AS waiting,
                         COUNT(DISTINCT m.phone) AS people
                    FROM patient_messages m${tallyJoin}
                   WHERE m.project_id = ? AND ${window}${siteClause}`,
            args: [req.project!.id, ...windowArgs, ...(bySite ? [siteId] : [])],
        });
        /* Widened rather than left as the driver's row type: an aggregate
           with no GROUP BY always returns exactly one row, so the ?? {} is
           only there to satisfy noUncheckedIndexedAccess and must not drag
           the lookups below into `any`. */
        const t = (tally.rows[0] ?? {}) as Record<string, unknown>;
        const n = (key: string) => Number(t[key] ?? 0);

        /* ONE SAMPLE OF THE WORDS PER STAGE, to sit above the table.
           Not a substitute for the per-row body, which is also sent: these
           messages carry the driver's name and number, so two rows at the
           same stage genuinely differ and a sample cannot stand in for
           them. What it answers is the other question -- "what does a
           patient receive at this stage at all" -- which somebody asks
           before they have a particular row in mind, and which is tedious
           to answer by opening one.

           NEWEST FIRST, so a template edited this morning shows this
           morning's wording rather than whatever it said in September. */
        const kinds = await client.execute({
            sql: `SELECT m.kind, COUNT(*) AS n,
                         (SELECT b.body FROM patient_messages b
                           WHERE b.project_id = m.project_id AND b.kind = m.kind
                             AND ${window.replace(/m\./g, 'b.')}
                           ORDER BY b.id DESC LIMIT 1) AS sample
                    FROM patient_messages m${tallyJoin}
                   WHERE m.project_id = ? AND ${window}${siteClause}
                   GROUP BY m.kind ORDER BY COUNT(*) DESC`,
            args: [...windowArgs, req.project!.id, ...windowArgs, ...(bySite ? [siteId] : [])],
        });

        /* A READ IS AUDITED HERE, which the replies page does not do.
           The difference is volume: that screen shows the handful of
           messages a patient chose to send, this one hands somebody every
           number we texted in a day. order.read and list.read are audited
           for the same reason and this is the larger of the two.

           THE DAY AND THE COUNT, NEVER A NUMBER. The audit log is exported
           and searched; putting phone numbers in it would undo the care
           taken everywhere else in this module. */
        await req.audit('patient.texts.read', 'patient_messages', day, {
            rows: shown.length, total: n('total'),
        });

        const pharmaciesRs = await client.execute({
            sql: `SELECT DISTINCT s.id AS id, s.name AS name
                    FROM patient_messages m
                    JOIN orders o ON o.id = m.order_id
                    JOIN sites s ON s.id = o.site_id
                   WHERE m.project_id = ?
                   ORDER BY s.name`,
            args: [req.project!.id],
        });

        res.json({
            day,
            from: firstDay,
            to: lastDay,
            timezone: zone,
            texts: shown,
            total: n('total'),
            returned: shown.length,
            limit,
            offset,
            siteId: bySite ? siteId : null,
            /* Sent with the list rather than fetched separately, the way the
               drops page does it: the picker then cannot offer a counter
               this project has never texted for. */
            pharmacies: pharmaciesRs.rows.map((r) => ({
                id: Number(r['id']), name: String(r['name']),
            })),
            summary: {
                total: n('total'),
                delivered: n('delivered'),
                sent: n('sent'),
                waiting: n('waiting'),
                failed: n('failed'),
                /* Counted, never listed, the same bargain the audit script
                   strikes: how many people is anybody's business, which
                   people is not, and the list above already answers that
                   for whoever genuinely needs it. */
                people: n('people'),
            },
            byKind: kinds.rows.map((r) => ({
                kind: String(r['kind']),
                count: Number(r['n'] ?? 0),
                sample: String(r['sample'] ?? ''),
            })),
            onlyProblems,
        });
    }));

    return router;
}
