/* The decision layer: what gets sent, to whom, and what is refused.
 *
 * Every query here is libSQL, so placeholders are `?` and timestamps are the
 * ISO strings the rest of this schema stores. The design this came from was
 * written against Postgres -- $1, now() - interval, TEXT[] -- and none of
 * that survives the port; see drizzle/0076_pod_email.sql for the shape the
 * two tables actually have. */

import { buildPodBooks, manifestCsv } from './bookBuilder';
import { maxPartBytesFromEnv } from './types';
import type { PodEmailDeps } from './types';

export class PodEmailError extends Error {
    constructor(public readonly status: number, msg: string) {
        super(msg);
        this.name = 'PodEmailError';
    }
}

export interface SendPodEmailInput {
    projectId: number;
    siteId: number;
    serviceDate: string;
    sentBy: string;
    sender: string;
    /** Sends past the duplicate window and past the missing-proof check.
     *  Both are warnings a person has to have seen; see the route. */
    force?: boolean;
    /** Injected by the tests. Production has one clock. */
    now?: Date;
}

/** Ten minutes. Long enough to cover a double click and a page refresh,
 *  short enough that a genuine resend an hour later is not an argument. */
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/** Above this share of delivered orders with nothing to show, the send stops
 *  and asks. A day where a fifth of the deliveries have no proof is a day
 *  where something went wrong upstream, and mailing it to the client as if
 *  it were complete is worse than mailing nothing. */
const MISSING_POD_LIMIT = 0.2;

export async function sendPodEmail(deps: PodEmailDeps, input: SendPodEmailInput) {
    const { projectId, siteId, serviceDate, sentBy, sender, force } = input;
    const now = input.now ?? new Date();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) throw new PodEmailError(400, 'serviceDate must be YYYY-MM-DD');

    const since = new Date(now.getTime() - DUPLICATE_WINDOW_MS).toISOString();
    const recent = await deps.db.query(
        `SELECT sent_at FROM pod_email_log
          WHERE project_id = ? AND site_id = ? AND service_date = ? AND error IS NULL AND sent_at > ?
          LIMIT 1`,
        [projectId, siteId, serviceDate, since],
    );
    if (recent.rows.length > 0 && !force) {
        throw new PodEmailError(409, 'PODs for this pharmacy and date were sent in the last 10 minutes');
    }

    const to = await recipients(deps, projectId);
    if (to.length === 0) throw new PodEmailError(503, 'No POD recipients are configured. Set POD_EMAIL_RECIPIENTS.');

    const orders = await deps.loadPodOrders(projectId, siteId, serviceDate);
    if (orders.length === 0) throw new PodEmailError(404, 'no delivered or failed orders for this pharmacy and date');

    const pharmacy = await deps.siteName(projectId, siteId);
    const { parts, missingSheet, skipped, oversizeOrders, sheetsPer } = await buildPodBooks(
        /* The cap the HOST carries, not Gmail's. `undefined` here took the
           18 MB default, which is correct for Gmail and a guess for anyone
           else -- and guessing high fails after every photograph has been
           fetched, zipped and attached. */
        deps, orders, { pharmacy, serviceDate }, maxPartBytesFromEnv(), now,
    );

    /* The refusal counts DELIVERIES WITH NO SHEET, not sheets. A delivery
       that produced three pictures and one that produced one are both
       proved; a delivery that produced none is the invoice line that gets
       disputed, and sending a day's paperwork with a fifth of it absent is
       how the dispute starts with us having already said it was complete. */
    const delivered = orders.filter((o) => o.status === 'delivered').length;
    const missingDelivered = orders.filter((o) => o.status === 'delivered' && missingSheet.includes(o.id)).length;
    if (delivered > 0 && missingDelivered / delivered > MISSING_POD_LIMIT && !force) {
        throw new PodEmailError(
            422,
            `${missingDelivered} of ${delivered} delivered orders have no signed sheet on file.`
            + ' Send anyway to proceed.',
        );
    }

    const dateLong = new Date(`${serviceDate}T12:00:00Z`).toLocaleDateString('en-US', {
        month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
    });
    const slug = pharmacy.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const results: SendResult[] = [];

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        const partLabel = parts.length > 1 ? ` (${i + 1} of ${parts.length})` : '';
        /* NO PATIENT NAME AND NO ADDRESS IN A SUBJECT LINE. It is the part
           of a message that shows in a notification, in a list, and on a
           lock screen. A pharmacy and a date are the most it may say. */
        const subject = `Proof of Delivery, ${pharmacy}, ${dateLong}${partLabel}`;
        const ofThese = parts.length > 1 ? ' in this part' : '';
        const text = [
            'Hello,',
            '',
            `Attached are the signed delivery sheets for ${pharmacy} on ${dateLong}${partLabel}, `
            + 'as a single PDF. Every sheet a courier uploaded that day is in it, one to a page, in '
            + 'the order the stops were completed, and the index at the front gives the page for each '
            + 'delivery by order number and by your own reference.',
            '',
            `The document covers ${part.orderIds.length} `
            + `${part.orderIds.length === 1 ? 'delivery' : 'deliveries'}${ofThese} and carries `
            + `${part.sheetCount} ${part.sheetCount === 1 ? 'sheet' : 'sheets'} across `
            + `${part.pageCount} ${part.pageCount === 1 ? 'page' : 'pages'}. `
            + 'manifest.csv lists the same deliveries as a spreadsheet. Undelivered deliveries were '
            + 'attempted and returned to the pharmacy, and their sheets are included.',
            '',
            'Where a delivery was marked ID Required, the identification is held with the delivery '
            + 'record and is available through the portal rather than by email.',
            '',
            'Please let us know if any record is needed in a different format.',
            '',
            'Best regards,',
            'Izy Global Services',
            sender,
        ].join('\r\n');
        const suffix = parts.length > 1 ? `_part${i + 1}of${parts.length}` : '';
        const filename = `${slug}_${serviceDate}_POD${suffix}.pdf`;

        let messageId: string | null = null;
        let error: string | null = null;
        try {
            ({ messageId } = await deps.sendMail({
                from: sender, to, subject, text,
                attachments: [
                    { filename, content: part.buffer, contentType: 'application/pdf' },
                    {
                        filename: `${slug}_${serviceDate}_manifest${suffix}.csv`,
                        content: Buffer.from(manifestCsv(
                            orders.filter((o) => part.orderIds.includes(o.id)),
                            sheetsPer,
                        ), 'utf-8'),
                        contentType: 'text/csv; charset=utf-8',
                    },
                ],
            }));
        } catch (e) {
            error = String(e);
            deps.log.warn({ siteId, serviceDate, part: i + 1, err: error }, 'pod email send failed');
        }

        /* A row whether or not it went. The question this table answers is
           "what did University Health receive for the fourteenth of
           December", and an attempt that failed is part of that answer.
           Written after the attempt so the Gmail id is in it. */
        await deps.db.query(
            `INSERT INTO pod_email_log
               (project_id, site_id, service_date, part, parts, sent_by, sent_at, recipients,
                message_id, order_count, file_count, bytes, missing_pod, error)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [projectId, siteId, serviceDate, i + 1, parts.length, sentBy, now.toISOString(), JSON.stringify(to),
                messageId, part.orderIds.length, part.sheetCount, part.buffer.length, missingSheet.length, error],
        );
        results.push({
            part: i + 1, parts: parts.length, messageId, bytes: part.buffer.length,
            orders: part.orderIds.length, files: part.sheetCount, pages: part.pageCount,
            oversize: part.oversize, error,
        });
        /* STOP AT THE FIRST FAILURE. The parts of one day are one delivery
           record and three of five is not a delivery record anybody can use. */
        if (error) break;
    }

    deps.log.info(
        {
            siteId, serviceDate, parts: parts.length, orders: orders.length,
            missingSheet: missingSheet.length, skipped: skipped.length,
        },
        'pod email',
    );
    return {
        siteId, pharmacy, serviceDate, recipients: to, orders: orders.length,
        missingSheet, skipped, oversizeOrders, results,
    };
}

export interface SendResult {
    part: number; parts: number; messageId: string | null; bytes: number;
    orders: number; files: number; pages: number; oversize: boolean; error: string | null;
}

/* ── WHO IT GOES TO, and why this is not simply a table read.
 *
 * POD_EMAIL_RECIPIENTS first, comma separated, then the pod_email_recipients
 * table. The table exists and is the better home for a list that changes,
 * but it ships EMPTY: the six University Health addresses this feature was
 * specified with name individual members of staff, and this repository is
 * public with a history that is not rewritten. A seeded address is a
 * published address, for good. The environment variable is how the list gets
 * onto production without passing through git. */
async function recipients(deps: PodEmailDeps, projectId: number): Promise<string[]> {
    const fromEnv = (process.env['POD_EMAIL_RECIPIENTS'] ?? '')
        .split(',').map((s) => s.trim()).filter((s) => s.includes('@'));
    if (fromEnv.length > 0) return fromEnv;
    const { rows } = await deps.db.query<{ email: string }>(
        'SELECT email FROM pod_email_recipients WHERE project_id = ? AND active = 1 ORDER BY id',
        [projectId],
    );
    return rows.map((r) => r.email);
}
