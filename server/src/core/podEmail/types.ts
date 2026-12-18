/* Emailing a day's proofs of delivery to University Health.
 *
 * Dispatch picks a pharmacy and a service date on the board; this module
 * collects that day's delivered and failed orders, pulls the sheets their
 * couriers uploaded out of S3, binds them into ONE document for the day and
 * mails it from contracts@izyglobalservices.com with a manifest beside it.
 * Everything here is behind injected dependencies so the document, the MIME
 * and the decisions can be tested without a bucket, a database or a Google
 * account.
 *
 * ONE PDF A DAY, A PHARMACY AT A TIME, asked for on 16 December 2026. The
 * first build sent a zip of per-delivery documents and was never delivered
 * to the client; see the header of bookBuilder.ts for what changed and why
 * the zip was removed rather than left behind a flag.
 *
 * WHAT IS NOT IN PodKind, and why. 'signature' is a kind in FILE_KINDS and
 * it is deliberately absent here: a signature in this system is not an S3
 * object. It is a row of stroke coordinates in `signatures`, referenced as
 * local:signature:<id>, and it reaches University Health drawn onto the POD
 * document rather than as a file of its own. A kind listed here is a kind
 * this module will presign and fetch, so listing it would mean fetching an
 * object that does not exist.
 *
 * NOT EVERY KIND HERE REACHES THE DOCUMENT. These are the kinds the loader
 * reads ROWS for; sheetBook.ts names the four it draws. 'patient_id' is
 * read and never fetched: the index has to be able to say identification
 * exists without the bytes of it going anywhere near an attachment. */

export type PodKind =
    | 'courier_form' | 'patient_id' | 'stamped_receipt'
    | 'doorstep' | 'return_form' | 'exception';

export interface PodFileRef {
    orderId: number;
    kind: PodKind;
    /** The S3 object key. Never leaves the server. */
    key: string;
    /** 'jpg' | 'png' | 'pdf' -- what the attachment is named with. */
    ext: string;
    /** As uploaded. The book reports anything it cannot draw by this. */
    contentType: string;
    /** files.created_at: when the upload reached us, by the server's clock.
     *  Printed beside the sheet, for the reason StoredPhoto.takenAt gives. */
    createdAt: string;
}

export interface PodOrder {
    id: number;
    status: 'delivered' | 'failed';
    /* THE PATIENT. Printed on the sheet page since 17 December 2026, so
     * that a reader matching this document against a stack of paper
     * dockets has the name the docket carries.
     *
     * It was held for nothing but counting until then, which was stricter
     * than the rest of this system: the per-delivery proof of delivery has
     * carried the name and the address on its face since it was written,
     * and has had the name in its FILENAME since 22 November 2026 for this
     * same reason. University Health are the covered entity these patients
     * belong to; the document goes to them and to nobody else.
     *
     * STILL NOT IN: the subject line, the PDF's document properties, the
     * attachment filename, manifest.csv, or any log. See sheetBook.ts. */
    recipientName: string;
    /** Line, line 2, city and ZIP, joined as the POD document joins them.
     *  Printed beside the name, and nowhere else. */
    deliveryAddress: string;
    /* THE PHARMACY'S OWN REFERENCE, AND THE ONE THING BOTH SIDES HOLD.
     *
     * The index prints it beside the order number because the person
     * receiving this document is matching it against paper dockets, and the
     * docket carries the reference. An order number is ours; a reference is
     * theirs. It is not patient data: it names a prescription movement, not
     * a person, and it is already on every invoice attachment. */
    reference: string;
    deliveredAt: Date | null;
    driverName: string | null;
    failureReason: string;
    files: PodFileRef[];
}

export interface PodEmailDeps {
    /** Delivered and failed orders for one site and date, with their files. */
    loadPodOrders(projectId: number, siteId: number, serviceDate: string): Promise<PodOrder[]>;
    /** The pharmacy's display name, as the board shows it. */
    siteName(projectId: number, siteId: number): Promise<string>;
    /** A presigned GET, from core/files. This module never signs anything. */
    presignGet(key: string): Promise<string>;
    db: { query<T = Record<string, unknown>>(sql: string, args?: unknown[]): Promise<{ rows: T[] }> };
    sendMail(msg: MailMessage): Promise<{ messageId: string }>;
    log: { info(o: object, msg: string): void; warn(o: object, msg: string): void };
}

export interface MailMessage {
    from: string;
    to: string[];
    subject: string;
    text: string;
    attachments: { filename: string; content: Buffer; contentType: string }[];
}

/* ── 18 MB, NOT 22, and the difference is the whole point of the constant.
 *
 * Gmail's limit is 25 MB on the finished message, and a MIME attachment is
 * base64, which is four bytes on the wire for every three in the file. The
 * design this came from set 22 MB with the comment "Gmail cap is 25 MB after
 * base64 overhead" -- but 22 MB of zip encodes to about 29.3 MB, so every
 * part at or near the cap would have been refused by Gmail at send time,
 * after the files had been fetched and zipped. The arithmetic runs the other
 * way: 25 x 3/4 is 18.75 MB of payload, less the headers and the boundary
 * lines, so 18 MB is the number with a little room in it.
 *
 * A day that splits is normal, not an error: nine pharmacies of phone
 * photographs do not fit in one email and were never going to. */
export const MAX_PART_BYTES = 18 * 1024 * 1024;

/**
 * The same number for whatever host is actually carrying the mail.
 *
 * 18 MB is Gmail's 25 MB with the base64 arithmetic done. Hostinger, and
 * every other host, caps somewhere else -- usually higher, sometimes not --
 * and the failure mode for guessing high is the worst one this feature has:
 * every photograph of the day fetched from the bucket, zipped, rendered and
 * attached, and THEN refused at the SMTP conversation, after all the work
 * and with nothing sent.
 *
 * So it is settable, in whole megabytes of finished message, and the
 * conversion back to payload is done here rather than by whoever sets it:
 * MAIL_MAX_MESSAGE_MB is the number the host documents, which is the thing a
 * person can actually look up.
 *
 * Out-of-range or unparseable falls back rather than throwing. A server that
 * refuses to boot over a mistyped size is a server that is down for a
 * typo, and the default is always safe -- it is the smallest cap of the
 * two providers.
 */
export function maxPartBytesFromEnv(env: NodeJS.ProcessEnv = process.env): number {
    const mb = Number(env['MAIL_MAX_MESSAGE_MB']);
    if (!Number.isFinite(mb) || mb < 1 || mb > 500) return MAX_PART_BYTES;
    /* Three quarters for base64, then a little off for headers and the
       boundary lines -- the arithmetic in the note above, generalised. */
    return Math.floor(mb * 1024 * 1024 * 0.72);
}
