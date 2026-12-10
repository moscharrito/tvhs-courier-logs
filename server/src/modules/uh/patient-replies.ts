/* What a patient texted back, and whether anybody has dealt with it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS IS THE HALF THAT MAKES STORING THEM WORTH ANYTHING.
 *
 * The inbound webhook landed on 27 November 2026 and replies have been
 * written to `patient_replies` since. Before it, Twilio answered them with
 * its default empty response and threw them away. Both of those are bad in
 * the same way if nothing reads the table: a reply nobody sees is an
 * instruction from a patient that we accepted and ignored, which is worse
 * than never having received it, because now we hold it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DISPATCH ONLY, AND NOT THE PHARMACY.
 *
 * Every other screen in this module is scoped by site so a counter sees its
 * own work. This one is not scoped -- it is refused to pharmacies outright.
 *
 * A reply is a patient's own words and they are not addressed to the
 * pharmacy; they are addressed to the courier who texted them. "my husband
 * will be in after four", "I am at the hospital today" -- a counter has no
 * need of that to dispense, and a scoped version of this screen would hand
 * nine pharmacies a feed of their patients' free text on the grounds that
 * it was technically theirs.
 *
 * UNMATCHED REPLIES ARE THE OTHER REASON. A reply is tied to an order only
 * when we can find the last message sent to that number, and when we
 * cannot, project_id is null. A site-scoped query would silently drop
 * exactly those -- the ones nobody can place, which are the ones most
 * likely to need a human.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * OUTSTANDING FIRST, LIKE THE DROPS PAGE, because the question this screen
 * answers is "is there anything I have not dealt with", and a list that
 * opens on everything ever received answers a question nobody asked.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import type { Client } from '@libsql/client';
import type { Logger } from '../../core/http/logger';
import { requireProjectRole } from '../../core/projects/middleware';
import { resolveSettings } from '../../core/projects/settings';
import { assertMinimal, toE164, type Texter } from '../../core/notify/twilio';

type Handler = (req: Request, res: Response) => Promise<void>;
/* Defined here rather than imported, the way every other module in this
   directory defines it: there is no shared one to import. */
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * ONE PAGE, AND THE CEILING ON ASKING FOR A BIGGER ONE.
 *
 * This was 200 and a flat ceiling, on the reasoning that "a screen with
 * more than this on it has a different problem". The different problem
 * arrived: by 9 December 2026 there were 127 outstanding replies and 126 of
 * them had never been answered, because answering by text was switched off
 * and nothing here let anybody work through the backlog a slice at a time.
 *
 * So it pages now. PAGE is what a request gets when it asks for nothing,
 * PAGE_MAX the most it may ask for -- the same two-constant shape as the
 * orders list, and for the same reason: a client that asks for everything
 * should get a refusal it can read rather than a server that obliges.
 */
const PAGE = 50;
const PAGE_MAX = 200;

/* ═════════════════════════════════════════════════════════════════════════
 * WHAT DISPATCH MAY SAY BACK, AND WHY IT IS A LIST AND NOT A TEXT BOX.
 *
 * The obvious build here is a text field. It was asked for as one. It is
 * the wrong thing, and the reason is `assertMinimal` in core/notify/twilio:
 * the guard that stands between this system and a disclosure is a WORD
 * LIST, and the file says so itself -- "crude on purpose".
 *
 *   pharmac* | prescription | medication | medicine | drug | rx | dose |
 *   dosage | refill | patient | clinic | hospital | diagnos*
 *
 * Read it for what is absent. No drug name is on it and none can be:
 * "Eliquis", "metformin", "insulin" all pass. A dispatcher answering "can
 * you still deliver today" at four in the afternoon is trying to be
 * helpful, and the helpful sentence is the one that names the thing. The
 * guard would catch "coming from the pharmacy" and wave through "your
 * Eliquis is on the truck", which is the disclosure, to a lock screen, in
 * front of whoever is holding the phone.
 *
 * settings.ts makes this argument already about the editable template: an
 * editable field that could carry a medication name would undo the whole
 * reason this message is nearly empty. A free-text reply box is that field
 * with the validation thinned out and a person in a hurry behind it.
 *
 * So the wording is fixed, and the choice is which of these to send. Each
 * is checked against assertMinimal below at module load, which means a
 * wording that could never be sent stops the process at boot rather than a
 * dispatcher at a keyboard.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THESE FIVE.
 *
 * They are what actually arrives. The replies stored between 30 November
 * and 4 December 2026 are overwhelmingly three questions -- is it still
 * coming, when is it coming, I am not here -- plus acknowledgements that
 * need no answer at all. Nothing here promises a time, because the driver
 * is the only one who knows and every one of these ends by saying they
 * will ring.
 *
 * NO COMPANY NAME AND NO WINDOW. Unlike the automatic stages, this arrives
 * in a thread the patient themselves just wrote in, seconds to minutes
 * after they wrote it. They know who they are talking to. The segment is
 * better spent on the sentence.
 */
export interface CannedReply {
    id: string;
    /** What the button says, for a dispatcher scanning five of them. */
    label: string;
    /** What the patient receives, exactly, with nothing interpolated. */
    body: string;
}

export const CANNED: readonly CannedReply[] = [
    {
        id: 'still_coming',
        label: 'Still coming today',
        body: 'Yes, your delivery is still coming today. The driver will call you before they arrive.',
    },
    {
        id: 'running_late',
        label: 'Running late',
        body: 'Your delivery is running late today. The driver will call you before they arrive.',
    },
    {
        id: 'on_the_way',
        label: 'On the way now',
        body: 'The driver is on the way to you now and will call you shortly.',
    },
    {
        id: 'we_will_call',
        label: 'We will call you',
        body: 'Thanks for letting us know. Someone will call you shortly to sort this out.',
    },
    {
        id: 'rearrange',
        label: 'Arrange another time',
        body: 'Thanks for letting us know. We will try again and someone will call you to arrange a time.',
    },
];

/* THE SAME CHECK THE SEND WILL MAKE, MADE NOW. patient-sms.ts does this to
   its own constants on the line after it declares them, for the reason that
   applies twice as much here: these are the only bodies in the system a
   person picks rather than a template renders. */
for (const canned of CANNED) assertMinimal(canned.body);

const CANNED_BY_ID = new Map(CANNED.map((c) => [c.id, c]));

/**
 * Send one canned reply, and record it where everything else can see it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE ROW IS WRITTEN `sent_at`-FIRST, DELIBERATELY, AND IT IS NOT A SLIP.
 *
 * `sendQueued` leaves a failed row with sent_at null so the next tick tries
 * again. That is right for the morning sweep and WRONG here, for two
 * reasons. A dispatcher is standing at the screen: they can see the failure
 * and press the button again, which is a better retry than a timer. And the
 * sweep's retry has no attempt cap and no age limit, so a reply that failed
 * tonight would be delivered to a patient whenever sending next started
 * working -- possibly days later, answering a question they no longer have.
 *
 * Setting sent_at on the way in means the sweep's `WHERE sent_at IS NULL`
 * can never see this row at all. If the process dies between the insert and
 * the update we have a row that says sent and was not, which is the lesser
 * wrong: the alternative failure mode is texting somebody twice.
 */
export type CannedSendResult =
    | { kind: 'sent'; messageId: number; body: string }
    | { kind: 'refused'; status: number; message: string };

export async function sendCannedReply(
    client: Client,
    texter: Texter,
    logger: Logger,
    opts: { projectId: number; orderId: number; phone: string; canned: CannedReply; now: Date },
): Promise<CannedSendResult> {
    const { projectId, orderId, phone, canned, now } = opts;

    /* OUR TABLE FIRST, NOT TWILIO'S REFUSAL. Twilio would refuse an
       opted-out number with 21610 and we would learn it by being told, one
       message at a time. The queue checks this table with a LEFT JOIN
       before it sends; a manual send that skipped the check would be the
       one path in the system that can text somebody who said STOP. */
    const out = await client.execute({
        sql: 'SELECT 1 FROM patient_optouts WHERE phone = ? LIMIT 1',
        args: [phone],
    });
    if (out.rows.length > 0) {
        return {
            kind: 'refused',
            status: 409,
            message: 'This number has opted out of texts. Ring them instead.',
        };
    }

    if (!texter.available) {
        return {
            kind: 'refused',
            status: 503,
            message: texter.reason ?? 'Texting is not configured on this server.',
        };
    }

    const stamp = now.toISOString();
    let messageId: number;
    try {
        const ins = await client.execute({
            sql: `INSERT INTO patient_messages
                    (project_id, order_id, phone, kind, body, created_at, sent_at)
                  VALUES (?, ?, ?, 'reply', ?, ?, ?)
                  RETURNING id`,
            args: [projectId, orderId, phone, canned.body, stamp, stamp],
        });
        messageId = Number(ins.rows[0]?.['id'] ?? 0);
        if (messageId === 0) throw new Error('no id returned');
    } catch (err) {
        /* NOT SWALLOWED, unlike queueStageNotice. That one swallows because
           a delivery that happened must not be undone by a text that was
           not queued; here there is no delivery to protect and a person
           waiting for an answer, so the failure is theirs to see. */
        logger.warn('patient.reply.insert_failed', { orderId, error: String(err) });
        return { kind: 'refused', status: 500, message: 'Could not record the reply, so it was not sent.' };
    }

    const outcome = await texter.send({ to: toE164(phone), body: canned.body });

    if (outcome.kind === 'sent') {
        try {
            await client.execute({
                sql: 'UPDATE patient_messages SET provider_id = ? WHERE id = ?',
                args: [outcome.providerId, messageId],
            });
        } catch (err) {
            /* The text went. Losing the provider id costs a delivery
               receipt, not the message. */
            logger.warn('patient.reply.mark_failed', { messageId, error: String(err) });
        }
        logger.info('patient.reply.sent', { messageId, canned: canned.id });
        return { kind: 'sent', messageId, body: canned.body };
    }

    const why = outcome.kind === 'opted_out'
        ? 'recipient has opted out'
        : outcome.message;

    if (outcome.kind === 'opted_out') {
        /* Their decision, recorded once and keyed on the number, exactly as
           sendQueued records it: a person who replied STOP said it to us
           and not to one parcel. */
        try {
            await client.execute({
                sql: `INSERT INTO patient_optouts (phone, reason, created_at) VALUES (?, 'carrier', ?)
                      ON CONFLICT(phone) DO NOTHING`,
                args: [phone, stamp],
            });
        } catch { /* already recorded */ }
    }

    try {
        await client.execute({
            sql: 'UPDATE patient_messages SET failed_reason = ? WHERE id = ?',
            args: [why.slice(0, 300), messageId],
        });
    } catch (err) {
        logger.warn('patient.reply.fail_mark_failed', { messageId, error: String(err) });
    }

    /* THE MESSAGE TEXT IS NEVER LOGGED and neither is the number: this is
       the same rule sendQueued follows, and a reply is addressed to a
       patient whichever direction it travels in. */
    logger.warn('patient.reply.send_failed', { messageId, canned: canned.id });
    return {
        kind: 'refused',
        status: outcome.kind === 'opted_out' ? 409 : 502,
        message: outcome.kind === 'opted_out'
            ? 'This number has opted out of texts. Ring them instead.'
            : `The carrier refused it: ${why}`,
    };
}

interface ReplyRow {
    id: number;
    provider_id: string;
    phone: string;
    body: string;
    order_id: number | null;
    kind: string;
    received_at: string;
    handled_at: string | null;
    handled_by: string;
    order_ref: string | null;
    recipient_name: string | null;
    service_date: string | null;
    order_status: string | null;
    site_name: string | null;
}

/**
 * One reply, as dispatch should see it.
 *
 * THE PHONE NUMBER IS HERE AND THE PATIENT'S NAME IS HERE, which is more
 * than most payloads in this module carry. Both are necessary and neither
 * is incidental: the number is how a dispatcher rings back, and the name is
 * how they know which delivery is being talked about before they do. This
 * screen is dispatch-only for exactly that reason.
 */
const present = (r: ReplyRow) => ({
    id: Number(r.id),
    phone: r.phone,
    body: r.body,
    kind: r.kind,
    receivedAt: r.received_at,
    handled: r.handled_at !== null,
    handledAt: r.handled_at,
    handledBy: r.handled_by ?? '',
    /* Null when the number matched nothing we have sent. Deliberately still
       listed: see the header. */
    order: r.order_id === null ? null : {
        id: Number(r.order_id),
        reference: r.order_ref ?? '',
        patient: r.recipient_name ?? '',
        serviceDate: r.service_date ?? '',
        status: r.order_status ?? '',
        pharmacy: r.site_name ?? '',
    },
});

export function createPatientRepliesRouter(
    { client, texter, logger }: { client: Client; texter: Texter; logger: Logger },
): Router {
    const router = Router({ mergeParams: true });

    /* NOT 'pharmacy'. See the header: a patient's free text is not a
       counter's to read, and the unplaceable ones belong to nobody. */
    const dispatch = requireProjectRole('admin', 'lead');

    const actor = (req: Request) => req.session.user?.username ?? '';

    router.get('/', dispatch, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const where: string[] = ['(r.project_id = ? OR r.project_id IS NULL)'];
        const args: (string | number)[] = [req.project!.id];

        /* OUTSTANDING BY DEFAULT. `all=1` widens it; nothing narrows it to
           handled only, because "what have I already dealt with" is not a
           question anybody has asked and a filter nobody uses is a filter
           that rots. */
        if (q['all'] !== '1') where.push('r.handled_at IS NULL');
        if (q['from'] && DATE.test(q['from'])) { where.push('r.received_at >= ?'); args.push(`${q['from']}T00:00:00.000Z`); }
        if (q['to'] && DATE.test(q['to'])) { where.push('r.received_at <= ?'); args.push(`${q['to']}T23:59:59.999Z`); }

        /* WHICH COUNTER, by the delivery the reply is filed against.
           A reply matched to no delivery has no pharmacy, so asking for one
           excludes it -- which is right, and is why the screen says how many
           are unmatched rather than leaving them to vanish silently. */
        const siteId = Number(q['siteId']);
        const bySite = Number.isInteger(siteId) && siteId > 0;
        if (bySite) { where.push('o.site_id = ?'); args.push(siteId); }

        /* The joins live in both statements below, so they are written once.
           orders is LEFT because a reply need not match a delivery at all;
           it stays LEFT even when filtering on site_id, because the WHERE
           then does the excluding and an INNER join here would quietly
           change what `total` counts. */
        const joins = `FROM patient_replies r
                    LEFT JOIN orders o ON o.id = r.order_id
                    LEFT JOIN sites s ON s.id = o.site_id`;

        const asked = Number(q['limit']);
        const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, PAGE_MAX) : PAGE;
        const from = Number(q['offset']);
        const offset = Number.isInteger(from) && from > 0 ? from : 0;

        /* COUNTED UNDER THE SAME FILTERS as the page, because the pager's
           "1-50 of 127" is a claim about this filtered list and not about
           the table. Separate from `outstanding` below, which deliberately
           ignores the filters. */
        const totalRs = await client.execute({
            sql: `SELECT COUNT(*) AS n ${joins} WHERE ${where.join(' AND ')}`,
            args,
        });
        const total = Number(totalRs.rows[0]?.['n'] ?? 0);

        const rs = await client.execute({
            sql: `SELECT r.*,
                         o.external_ref AS order_ref,
                         o.recipient_name AS recipient_name,
                         o.service_date AS service_date,
                         o.status AS order_status,
                         s.name AS site_name
                    ${joins}
                   WHERE ${where.join(' AND ')}
                   ORDER BY r.received_at DESC, r.id DESC
                   LIMIT ? OFFSET ?`,
            args: [...args, limit, offset],
        });

        const rows = rs.rows as unknown as ReplyRow[];

        /* The count is of OUTSTANDING ones whatever the filter says, because
           it feeds a badge whose whole job is "is there anything waiting".
           Computed separately rather than from the rows above: with `all=1`
           those include handled ones, and a badge counting them would climb
           every time somebody pressed Done. */
        const pharmaciesRs = await client.execute({
            sql: `SELECT DISTINCT s.id AS id, s.name AS name
                    FROM patient_replies r
                    JOIN orders o ON o.id = r.order_id
                    JOIN sites s ON s.id = o.site_id
                   WHERE (r.project_id = ? OR r.project_id IS NULL)
                   ORDER BY s.name`,
            args: [req.project!.id],
        });
        const pharmacies = pharmaciesRs.rows;

        const waiting = await client.execute({
            sql: `SELECT COUNT(*) AS n FROM patient_replies
                   WHERE (project_id = ? OR project_id IS NULL) AND handled_at IS NULL`,
            args: [req.project!.id],
        });

        /* THE WORDINGS TRAVEL WITH THE LIST rather than being duplicated in
           the client. There is exactly one place the sentences a patient
           can receive are written down, and a copy in the web bundle would
           be a second one that drifts -- and drifts invisibly, because the
           server sends whichever body matches the id and the screen would
           go on showing the old sentence on the button. */
        res.json({
            replies: rows.map(present),
            outstanding: Number(waiting.rows[0]?.['n'] ?? 0),
            total,
            returned: rows.length,
            limit,
            offset,
            /* The counters that actually have replies filed against them,
               so the picker offers nine names rather than every site the
               project has ever had. Sent with the list, the way the drops
               page does it, so the screen cannot offer one the server would
               then find nothing for. */
            pharmacies: pharmacies.map((row) => ({
                id: Number(row['id']),
                name: String(row['name']),
            })),
            canned: CANNED,
            /* Whether the buttons do anything, decided here so the screen
               can say why they are absent instead of offering a button that
               409s. */
            repliesEnabled: resolveSettings(req.project!.settings).patientSms.replies,
            texting: texter.available ? '' : (texter.reason ?? 'Texting is not configured.'),
        });
    }));

    /** The row, or 404 having already answered. */
    async function replyOr404(req: Request, res: Response): Promise<ReplyRow | null> {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) {
            res.status(404).json({ error: 'Reply not found' });
            return null;
        }
        const rs = await client.execute({
            sql: `SELECT * FROM patient_replies
                   WHERE id = ? AND (project_id = ? OR project_id IS NULL)`,
            args: [id, req.project!.id],
        });
        const row = rs.rows[0] as unknown as ReplyRow | undefined;
        if (!row) { res.status(404).json({ error: 'Reply not found' }); return null; }
        return row;
    }

    router.post('/:id/handled', dispatch, wrap(async (req, res) => {
        const reply = await replyOr404(req, res);
        if (!reply) return;

        const done = (req.body as { handled?: unknown } | undefined)?.handled;
        /* Reversible, like the drops page and for the same reason: somebody
           presses Done on the wrong row, and the alternative is a patient's
           message that looks dealt with for ever. */
        const mark = done === false ? null : new Date().toISOString();

        await client.execute({
            sql: 'UPDATE patient_replies SET handled_at = ?, handled_by = ? WHERE id = ?',
            args: [mark, mark === null ? '' : actor(req), Number(reply.id)],
        });

        /* NO BODY AND NO NUMBER IN THE AUDIT ROW. Every other audit entry in
           this system is safe to read in bulk; this one would carry a
           patient's own words into a log that is exported and searched. The
           id is enough to find the row for anybody entitled to see it. */
        await req.audit(mark === null ? 'patient.reply.reopen' : 'patient.reply.handled',
            'patient_reply', String(reply.id), { kind: reply.kind });

        const fresh = await client.execute({
            sql: `SELECT r.*,
                         o.external_ref AS order_ref,
                         o.recipient_name AS recipient_name,
                         o.service_date AS service_date,
                         o.status AS order_status,
                         s.name AS site_name
                    FROM patient_replies r
                    LEFT JOIN orders o ON o.id = r.order_id
                    LEFT JOIN sites s ON s.id = o.site_id
                   WHERE r.id = ?`,
            args: [Number(reply.id)],
        });
        res.json(present(fresh.rows[0] as unknown as ReplyRow));
    }));

    /* ─────────────────────────────────────────────────────────────────────
     * ANSWERING ONE, WHICH IS THE ONLY WRITE IN THIS MODULE THAT LEAVES THE
     * BUILDING.
     *
     * Marking a reply handled is reversible and internal. This is neither:
     * a text to a patient cannot be recalled, so every refusal below
     * happens BEFORE the send and says which one it was. The screen shows
     * the exact words and asks a second time; the server does not rely on
     * that, because a client is not a guard.
     */
    router.post('/:id/reply', dispatch, wrap(async (req, res) => {
        const reply = await replyOr404(req, res);
        if (!reply) return;

        const settings = resolveSettings(req.project!.settings);
        if (!settings.patientSms.replies) {
            res.status(409).json({
                error: 'Answering patients by text is switched off for this project.',
            });
            return;
        }

        const chosen = CANNED_BY_ID.get(String((req.body as { reply?: unknown } | undefined)?.reply ?? ''));
        if (!chosen) {
            /* The id, never a body. There is no path by which a caller
               supplies wording, and an error that echoed an unknown string
               back would be the beginning of one. */
            res.status(400).json({ error: 'That is not one of the replies that can be sent.' });
            return;
        }

        /* AN UNPLACEABLE REPLY CANNOT BE ANSWERED, and that is correctness
           rather than a missing feature. `order_id` is null when the number
           matched nothing we sent -- so we do not know which delivery they
           mean, and every sentence in CANNED asserts something about one.
           "Yes, your delivery is still coming today" to somebody whose
           delivery we cannot find is a promise made blind. The screen keeps
           showing these, with the number as a tel: link, because ringing is
           the right answer to a reply nobody can place. */
        if (reply.order_id === null) {
            res.status(409).json({
                error: 'No delivery matches this number, so there is nothing to confirm. Ring them instead.',
            });
            return;
        }

        /* The order is re-read against THIS project rather than trusted from
           the reply row. replyOr404 admits rows whose project_id is null, and
           a null project beside a set order is a shape no writer produces
           today -- which is exactly the kind of assumption that stops being
           true quietly. */
        const owner = await client.execute({
            sql: 'SELECT id FROM orders WHERE id = ? AND project_id = ?',
            args: [Number(reply.order_id), req.project!.id],
        });
        if (owner.rows.length === 0) {
            res.status(409).json({ error: 'That delivery does not belong to this project.' });
            return;
        }

        const result = await sendCannedReply(client, texter, logger, {
            projectId: req.project!.id,
            orderId: Number(reply.order_id),
            phone: reply.phone,
            canned: chosen,
            now: new Date(),
        });

        if (result.kind === 'refused') {
            /* AUDITED EVEN WHEN IT DID NOT GO. "Dispatch tried to text this
               person and the carrier refused" is the fact somebody needs
               when the patient rings to ask why nobody answered. */
            await req.audit('patient.reply.send_failed', 'patient_reply', String(reply.id),
                { canned: chosen.id, status: result.status });
            res.status(result.status).json({ error: result.message });
            return;
        }

        /* THE CANNED ID, NOT THE BODY. Every other audit row in this module
           withholds a patient's words; this one would be withholding ours,
           which is less sensitive but lands in the same exported log beside
           a reply id that identifies the person. The id names the sentence
           exactly and CANNED is in the repository. */
        await req.audit('patient.reply.sent', 'patient_reply', String(reply.id),
            { canned: chosen.id, messageId: result.messageId });

        /* ANSWERED IS DEALT WITH. The alternative is a dispatcher pressing
           two buttons for one action and a list that still shows the thing
           they just did. Reversible, like the Done button itself. */
        const stamp = new Date().toISOString();
        await client.execute({
            sql: 'UPDATE patient_replies SET handled_at = ?, handled_by = ? WHERE id = ? AND handled_at IS NULL',
            args: [stamp, actor(req), Number(reply.id)],
        });

        res.json({ sent: true, body: result.body, messageId: result.messageId });
    }));

    return router;
}
