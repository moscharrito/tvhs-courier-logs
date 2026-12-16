/* Emailing a day's proofs of delivery to University Health.
 *
 * Dispatch picks a pharmacy and a service date on the board; this module
 * collects that day's delivered and failed orders, pulls their photographs
 * out of S3, zips them with a manifest and mails the zip from
 * contracts@izyglobalservices.com. Everything here is behind injected
 * dependencies so the zip, the MIME and the decisions can be tested without
 * a bucket, a database or a Google account.
 *
 * WHAT IS NOT IN PodKind, and why. 'signature' is a kind in FILE_KINDS and
 * it is deliberately absent here: a signature in this system is not an S3
 * object. It is a row of stroke coordinates in `signatures`, referenced as
 * local:signature:<id>, and it reaches University Health drawn onto the POD
 * document rather than as a file of its own. A kind listed here is a kind
 * this module will presign and fetch, so listing it would mean fetching an
 * object that does not exist. See renderPodPdf below. */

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
}

export interface PodOrder {
    id: number;
    status: 'delivered' | 'failed';
    /** Held for nothing but counting. It is a patient and it never reaches
     *  a filename, a subject line, a manifest row or a log. */
    recipientName: string;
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
    /* THE POD DOCUMENT, WITH ITS PICTURES IN IT.
     *
     * The option is named for what the caller wants rather than for a
     * change in behaviour, because there is no change: modules/uh/pod.ts
     * has always taken photograph BYTES (PodData.photo.bytes is a Buffer)
     * and the route fetches them with attachPhotos before rendering. The
     * design this module came from assumed the PDF linked its pictures by
     * signed URL and asked for an embedding mode so the document would
     * survive the five-minute expiry. There was nothing to add. The flag
     * stays as a statement of the requirement -- a POD that UH opens next
     * March must still show its photographs -- and as the place to fail
     * loudly if that ever stops being true.
     *
     * Optional so a caller with no renderer still sends photographs and a
     * manifest. */
    renderPodPdf?(projectId: number, orderId: number, opts: { embedPhotos: true }): Promise<Buffer>;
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
