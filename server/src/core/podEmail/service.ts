/* The decision layer: what gets sent, to whom, and what is refused.
 *
 * Every query here is libSQL, so placeholders are `?` and timestamps are the
 * ISO strings the rest of this schema stores. The design this came from was
 * written against Postgres -- $1, now() - interval, TEXT[] -- and none of
 * that survives the port; see drizzle/0076_pod_email.sql for the shape the
 * two tables actually have. */

import { buildPodZips } from './zipBuilder';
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
    const { parts, missingPod, oversizeOrders } = await buildPodZips(deps, projectId, orders);

    const delivered = orders.filter((o) => o.status === 'delivered').length;
    const missingDelivered = orders.filter((o) => o.status === 'delivered' && missingPod.includes(o.id)).length;
    if (delivered > 0 && missingDelivered / delivered > MISSING_POD_LIMIT && !force) {
        throw new PodEmailError(
            422,
            `${missingDelivered} of ${delivered} delivered orders have no proof on file. Send anyway to proceed.`,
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
        /* THE SUBJECT IS READ BY A MAIL CLIENT'S NOTIFICATION, on a phone,
           on a lock screen. A pharmacy and a date are the most it may say. */
        const subject = `Proof of Delivery, ${pharmacy}, ${dateLong}${partLabel}`;
        const text = [
            'Hello,',
            '',
            `Attached are the proof of delivery records for ${pharmacy} orders on ${dateLong}${partLabel}. `
            + 'Each file is named by order number; manifest.csv lists every order in the attachment. '
            + 'Undelivered orders include the attempt photograph and have been returned to the pharmacy.',
            '',
            'Please let us know if any record is needed in a different format.',
            '',
            'Best regards,',
            'Izy Global Services',
            sender,
        ].join('\r\n');
        const filename = `${slug}_${serviceDate}_POD${parts.length > 1 ? `_part${i + 1}of${parts.length}` : ''}.zip`;

        let messageId: string | null = null;
        let error: string | null = null;
        try {
            ({ messageId } = await deps.sendMail({
                from: sender, to, subject, text,
                attachments: [{ filename, content: part.buffer, contentType: 'application/zip' }],
            }));
        } catch (e) {
            error = String(e);
            deps.log.warn({ siteId, serviceDate, part: i + 1, err: error }, 'pod email send failed');
        }

        /* A ROW WHETHER IT WENT OR NOT. The log is the answer to "did UH get
           the fourteenth of December", and an attempt that failed is part of
           that answer. Written after the attempt so the Gmail id is in it. */
        await deps.db.query(
            `INSERT INTO pod_email_log
               (project_id, site_id, service_date, part, parts, sent_by, sent_at, recipients,
                message_id, order_count, file_count, bytes, missing_pod, error)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [projectId, siteId, serviceDate, i + 1, parts.length, sentBy, now.toISOString(), JSON.stringify(to),
                messageId, part.orderIds.length, part.fileCount, part.buffer.length, missingPod.length, error],
        );
        results.push({
            part: i + 1, parts: parts.length, messageId, bytes: part.buffer.length,
            orders: part.orderIds.length, files: part.fileCount, oversize: part.oversize, error,
        });
        /* One failure stops the rest: the parts are one document split up,
           and three of five is not a delivery record anybody can use. */
        if (error) break;
    }

    deps.log.info(
        { siteId, serviceDate, parts: parts.length, orders: orders.length, missingPod: missingPod.length },
        'pod email',
    );
    return { siteId, pharmacy, serviceDate, recipients: to, orders: orders.length, missingPod, oversizeOrders, results };
}

export interface SendResult {
    part: number; parts: number; messageId: string | null; bytes: number;
    orders: number; files: number; oversize: boolean; error: string | null;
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
