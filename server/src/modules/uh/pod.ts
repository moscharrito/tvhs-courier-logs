/* The proof of delivery.
 *
 * Scope 1.2.8 names exactly what this document has to carry:
 *
 *   the date and time, the pickup location, the delivery location, the
 *   description and quantity, and the printed name and signature of the
 *   authorised sending AND receiving personnel.
 *
 * So the layout is built around those five, in that order, with the two
 * signatures side by side because that pairing is the point of the document.
 * Everything else on the page is supporting evidence: the chain of custody,
 * the packages, and whatever explains a delivery that did not happen.
 *
 * THE PHOTOGRAPHS ARE IN IT. Scope 1.2.8 and University Health's own list of
 * 29 September 2026 both name photographs as part of this document, and for a
 * while they were only in the portal, because the writer drew vectors. PDF
 * understands JPEG natively, so the bytes now go in as they came off the
 * camera. Where the pharmacy stamped the form ID Required, the identification
 * is on its own page: it is the most sensitive thing this system holds and it
 * should not sit under a thumbnail somebody scrolls past.
 *
 * THE SIGNATURES ARE DRAWN, NOT DESCRIBED. They were captured as strokes in a
 * 0..1 space (ticket 2.4), which means they can be drawn at any size without
 * blurring, and it means this document renders the actual movement of the pen
 * rather than a sentence claiming somebody signed.
 *
 * A MISSING SIGNATURE IS SHOWN AS MISSING. An empty box with the reason under
 * it, never a blank space that could be mistaken for one that did not print.
 * A proof of delivery that hides its own gaps is not proof of anything.
 */

import type { Client } from '@libsql/client';
import {
    buildPdf, imageSize, Page, PAGE, textWidth, toLatin, wrap,
    type EmbeddedImage, type Point,
} from '../../core/pdf/writer';
/* A leaf utility with no imports of its own, so this is not a cycle: see
   the note above zipSafeName for what it removes and why a filename has to
   survive a zip, a filesystem and a response header all at once. */
import { zipSafeName } from '../../core/zip/writer';
import { presentHandling, signingInstruction, handlingFlags, type HandlingRow } from './handling';

const MARGIN = 54;
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;

export interface PodPackage {
    description: string;
    quantity: number;
    signatureRequired: boolean;
    outcome: string;
    failureReason: string;
    failureNote: string;
}

export interface PodEvent {
    type: string;
    at: string;
    by: string;
    signedName: string;
    reason: string;
}

export interface PodSignature {
    /** Strokes as captured: points in a 0..1 space. */
    strokes: Array<Array<{ x: number; y: number }>>;
    signedName: string;
    capturedAt: string;
}

export interface PodData {
    orderId: number;
    reference: string;
    serviceType: string;
    serviceDate: string;
    timezone: string;
    /** Where it came from, and where it went (Scope 1.2.8). */
    pickupLocation: string;
    pickupAddress: string;
    deliveryName: string;
    deliveryAddress: string;
    status: string;
    receivedAt: string;
    dueAt: string | null;
    pickedUpAt: string | null;
    arrivedAt: string | null;
    deliveredAt: string | null;
    returnedAt: string | null;
    returnedTo: string;
    courier: string;
    receivedBy: string;
    noSignatureReason: string;
    failureReason: string;
    /** How the pharmacy asked for it to be handed over (drizzle/0051), in
     *  the same words the courier was given at the door.
     *
     *  OPTIONAL, for the same reason the photograph is tolerated missing:
     *  this module's rule is that a document with a gap in it is worth
     *  printing and an exception is not. A caller built before this field
     *  existed should produce a proof of delivery without the line, not a
     *  500 where a legal record should be. */
    handling?: { instruction: string; flags: string[] } | undefined;
    packages: PodPackage[];
    events: PodEvent[];
    pickupSignature: PodSignature | null;
    deliverySignature: PodSignature | null;
    /* The second party on a controlled-substance handover (ticket 7.13).
     * Optional rather than required so a caller built before this -- the
     * client portal's own POD route, the tests -- still compiles and simply
     * prints the one-signature document it always did. */
    pickupCountersignature?: PodSignature | null | undefined;
    deliveryCountersignature?: PodSignature | null | undefined;
    /** A doorstep or courier-form photo, when there is one and the file
     *  service can serve it. `bytes` is the JPEG itself, fetched by the
     *  caller: this module renders, it does not reach for a bucket. */
    photo: {
        available: boolean; note: string; bytes?: Buffer | undefined;
        contentType?: string | undefined; takenAt?: string | undefined;
        /** 'courier_form' or 'doorstep'. Optional because this document does
         *  not use it; see where attachPhotos sets it. */
        kind?: string | undefined;
    };
    /** Identification, where the pharmacy stamped the form ID Required. */
    idPhoto?: { bytes?: Buffer | undefined; contentType?: string | undefined; takenAt?: string | undefined } | undefined;
    /* collectionPhoto WAS HERE. The form the pharmacy signed at the
     * counter, dropped from this document on 9 November because one form
     * covers a trolley and names other patients' prescriptions. See the
     * long note where its page used to be rendered. */
    /** The form the pharmacy signed when undelivered packages came BACK over
     *  the counter. Like collectionPhoto it covers a batch, and like it, it
     *  is reached through the custody events rather than by order_id. See
     *  returnPhoto in pod-photos.ts. */
    returnPhoto?: { bytes?: Buffer | undefined; contentType?: string | undefined } | undefined;
    /** Why the stop could not be completed, photographed at the door. The
     *  one picture that defends a billed dry run. */
    attemptPhoto?: { bytes?: Buffer | undefined; contentType?: string | undefined; takenAt?: string | undefined } | undefined;
}

const EVENT_LABEL: Record<string, string> = {
    created: 'Order received', released: 'Released to dispatch', assigned: 'Assigned to a courier',
    unassigned: 'Taken off a courier', picked_up: 'Collected from the pharmacy',
    arrived: 'Courier arrived', delivered: 'Handed over', attempted: 'Could not deliver',
    returned: 'Returned to a pharmacy', cancelled: 'Cancelled', note: 'Note',
};

const STATUS_LABEL: Record<string, string> = {
    pending: 'Received', ready: 'Ready', assigned: 'Assigned', picked_up: 'In transit',
    delivered: 'Delivered', failed: 'Not delivered', cancelled: 'Cancelled',
};

/** A time a person can read, in the contract's timezone, labelled as such. */
export function stamp(iso: string | null, timezone: string): string {
    if (!iso) return '';
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, year: 'numeric', month: 'short', day: '2-digit',
        hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(at);
}

/**
 * Fit captured strokes into a box, keeping their shape.
 *
 * The capture space is 0..1 in both axes and the box is wider than it is tall,
 * so scaling each axis independently would stretch a signature into something
 * that is not what the person drew. One scale factor for both, centred.
 * Y is flipped: the capture has y growing downward like a screen, PDF has it
 * growing upward.
 */
export function fitStrokes(
    strokes: Array<Array<{ x: number; y: number }>>,
    box: { x: number; y: number; width: number; height: number },
): Point[][] {
    const scale = Math.min(box.width, box.height);
    const offsetX = box.x + (box.width - scale) / 2;
    const offsetY = box.y + (box.height - scale) / 2;
    return strokes.map((stroke) => stroke
        .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
        .map((p) => ({
            x: offsetX + Math.min(1, Math.max(0, p.x)) * scale,
            y: offsetY + (1 - Math.min(1, Math.max(0, p.y))) * scale,
        })));
}

/* ------------------------------------------------------------------ layout */

export function renderPod(data: PodData, now: Date = new Date()): Buffer {
    const page = new Page();
    let y = PAGE.height - MARGIN;

    /* Header. The document says what it is and which delivery it is about
     * before anything else, because it will be printed, filed and found again
     * by somebody who was not there. */
    page.text('Proof of delivery', MARGIN, y, { font: 'Helvetica-Bold', size: 18 });
    page.textRight('Izy Global Services LLC', PAGE.width - MARGIN, y, { font: 'Helvetica-Bold', size: 10 });
    page.textRight('University Health Pharmacy Courier', PAGE.width - MARGIN, y - 12, { size: 9, grey: 0.4 });
    y -= 26;
    page.text(
        `Delivery ${data.orderId}${data.reference ? `   Pharmacy reference ${data.reference}` : ''}`,
        MARGIN, y, { size: 10, grey: 0.3 },
    );
    y -= 8;
    page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.25, width: 1 });
    y -= 22;

    /* The five fields, labelled with the clause they come from so that anybody
     * checking the contract against the document can do it in one pass. */
    const half = CONTENT_WIDTH / 2 - 10;
    const leftX = MARGIN;
    const rightX = MARGIN + CONTENT_WIDTH / 2 + 10;

    const field = (label: string, value: string, x: number, top: number, width: number): number => {
        page.text(label.toUpperCase(), x, top, { size: 7, grey: 0.45 });
        let cursor = top - 12;
        for (const line of wrap(value || '-', 'Helvetica', 10, width)) {
            page.text(line, x, cursor, { size: 10 });
            cursor -= 12;
        }
        return cursor - 4;
    };

    const dateAndTime = data.deliveredAt
        ? stamp(data.deliveredAt, data.timezone)
        : data.arrivedAt
            ? `${stamp(data.arrivedAt, data.timezone)} (arrived; not delivered)`
            : stamp(data.receivedAt, data.timezone);

    const leftBottom = field('Date and time of delivery', dateAndTime, leftX, y, half);
    const rightBottom = field('Service', `${data.serviceType}  ·  ${STATUS_LABEL[data.status] ?? data.status}`, rightX, y, half);
    y = Math.min(leftBottom, rightBottom);

    const pickupBottom = field(
        'Pickup location',
        [data.pickupLocation, data.pickupAddress].filter(Boolean).join(', '),
        leftX, y, half,
    );
    const deliveryBottom = field(
        'Delivery location',
        [data.deliveryName, data.deliveryAddress].filter(Boolean).join(', '),
        rightX, y, half,
    );
    y = Math.min(pickupBottom, deliveryBottom) - 6;

    /* HOW THE PHARMACY ASKED FOR IT, printed above the outcome rather than
     * below it.
     *
     * A proof of delivery is read when somebody is asking whether the right
     * thing happened, and that question cannot be answered by the outcome
     * alone: "signed by Delphine Okonkwo" is correct or seriously wrong
     * depending on whether this was a Medicare package. The instruction and
     * the signature have to be on the same page, in the same words the
     * courier was given at the door -- which is why both come out of
     * modules/uh/handling.ts rather than being phrased here.
     *
     * Omitted entirely when there is nothing to say, so an ordinary delivery
     * does not grow a line reading "Anyone at this address may sign." */
    const handling = data.handling ?? { instruction: '', flags: [] };
    if (handling.instruction !== '' || handling.flags.length > 0) {
        const parts = [
            handling.flags.length > 0 ? handling.flags.join('  ·  ') : '',
            handling.instruction,
        ].filter((x) => x !== '');
        y = field('How the pharmacy sent it', parts.join('  —  '), leftX, y, PAGE.width - MARGIN * 2) - 6;
    }

    /* Description and quantity, one row per package, because a dry run is
     * billed per item and a part-delivered order has to show which part. */
    page.text('DESCRIPTION AND QUANTITY', MARGIN, y, { size: 7, grey: 0.45 });
    y -= 14;
    page.text('Qty', MARGIN, y, { font: 'Helvetica-Bold', size: 9 });
    page.text('Description', MARGIN + 34, y, { font: 'Helvetica-Bold', size: 9 });
    page.text('Signature required', MARGIN + 300, y, { font: 'Helvetica-Bold', size: 9 });
    page.text('Outcome', MARGIN + 420, y, { font: 'Helvetica-Bold', size: 9 });
    y -= 4;
    page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.75 });
    y -= 12;

    for (const pkg of data.packages) {
        page.text(String(pkg.quantity), MARGIN, y, { size: 10 });
        for (const [i, line] of wrap(pkg.description, 'Helvetica', 10, 250).entries()) {
            page.text(line, MARGIN + 34, y - i * 11, { size: 10 });
        }
        page.text(pkg.signatureRequired ? 'Yes' : 'No', MARGIN + 300, y, { size: 10 });
        page.text(pkg.outcome === 'pending' ? '-' : pkg.outcome, MARGIN + 420, y, { size: 10 });
        y -= 12 * Math.max(1, wrap(pkg.description, 'Helvetica', 10, 250).length);
        if (pkg.outcome === 'failed' && (pkg.failureReason || pkg.failureNote)) {
            const reason = [pkg.failureReason.replace(/_/g, ' '), pkg.failureNote].filter(Boolean).join(' - ');
            for (const line of wrap(reason, 'Helvetica', 9, CONTENT_WIDTH - 34)) {
                page.text(line, MARGIN + 34, y, { size: 9, grey: 0.35 });
                y -= 11;
            }
        }
        y -= 2;
    }
    y -= 8;
    page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.75 });
    y -= 22;

    /* The two signatures, side by side. This pairing is what Scope 1.2.8 is
     * actually asking for, so it gets the space. */
    const boxWidth = CONTENT_WIDTH / 2 - 12;
    const boxHeight = 74;
    const signatureBoxTop = y;

    /* `top` so a second row can be drawn beneath the first on a controlled
       handover. It defaults to the one row this page used to have, which is
       what every ordinary delivery still gets. */
    /* `printedName` IS NOT `fallback`, and the difference is the whole
       reason it is a separate argument (16 December 2026).
     *
     * `fallback` is printed INSIDE the empty signature box, so it has to
     * read as the absence of a mark -- "No signature captured". A name put
     * there would sit where a signature goes and look like one.
     *
     * `printedName` is for the line BELOW the box, which is the printed
     * name Scope 1.2.8 asks for. Since the name stopped being required to
     * record a handover, it can arrive after the signature row was written
     * blank, and it lands on the order rather than on that row. Without
     * this the proof of delivery printed "No signature captured" where the
     * receiving personnel's name was known and sitting in the database. */
    const drawSignature = (
        title: string, signature: PodSignature | null, fallback: string, x: number,
        /* LAST, AND THAT IS NOT TIDINESS. The countersignature pair below
           passes `y` positionally as the fifth argument; slotting this in
           ahead of `top` compiled into two signature boxes drawn at the top
           of the page, over the pair above them. */
        top: number = signatureBoxTop,
        printedName = '',
    ) => {
        page.text(title.toUpperCase(), x, top, { size: 7, grey: 0.45 });
        const boxY = top - 12 - boxHeight;
        page.rect(x, boxY, boxWidth, boxHeight, { grey: 0.75 });
        if (signature && signature.strokes.length > 0) {
            for (const stroke of fitStrokes(signature.strokes, { x: x + 6, y: boxY + 6, width: boxWidth - 12, height: boxHeight - 12 })) {
                page.polyline(stroke);
            }
        } else {
            /* Said, not left blank: a gap on a proof of delivery has to read as
               a gap, not as a printing failure. */
            const message = fallback || 'Not captured';
            page.text(message, x + (boxWidth - textWidth(message, 'Helvetica', 9)) / 2, boxY + boxHeight / 2 - 3, { size: 9, grey: 0.5 });
        }
        let cursor = boxY - 14;
        /* The signature's own name first -- it was captured with the mark
           and is the strongest -- then the order's, then the gap. */
        page.text(signature?.signedName || printedName || fallback || '-', x, cursor, { font: 'Helvetica-Bold', size: 10 });
        cursor -= 11;
        page.text(
            signature ? stamp(signature.capturedAt, data.timezone) : '',
            x, cursor, { size: 9, grey: 0.4 },
        );
        return cursor - 12;
    };

    const senderBottom = drawSignature(
        'Sending personnel (printed name and signature)',
        data.pickupSignature,
        data.pickupSignature ? '' : 'No pickup signature',
        MARGIN,
    );
    const receiverBottom = drawSignature(
        'Receiving personnel (printed name and signature)',
        data.deliverySignature,
        data.noSignatureReason || (data.status === 'failed' ? 'Not delivered' : 'No signature captured'),
        MARGIN + CONTENT_WIDTH / 2 + 12,
        undefined,
        data.receivedBy,
    );
    y = Math.min(senderBottom, receiverBottom);

    /* THE SECOND PAIR, on a controlled-substance handover only.
     *
     * §6 of the courier offer letter promises a documented two-signature
     * handoff for these, and this is the document that proves it was made.
     * One signature printed where two were required would be the version of
     * this page that is worse than useless: it would look complete.
     *
     * Drawn only when there is something to draw, so an ordinary delivery
     * gets exactly the proof of delivery it always got. */
    if (data.pickupCountersignature || data.deliveryCountersignature) {
        y -= 6;
        page.text(
            'Controlled substance: both parties signed at each handover.',
            MARGIN, y, { font: 'Helvetica-Bold', size: 9 },
        );
        y -= 16;

        const collectedBottom = drawSignature(
            'Courier (collecting)',
            data.pickupCountersignature ?? null,
            data.pickupCountersignature ? '' : 'Not countersigned',
            MARGIN,
            y,
        );
        const releasedBottom = drawSignature(
            'Courier (releasing)',
            data.deliveryCountersignature ?? null,
            data.deliveryCountersignature ? '' : 'Not countersigned',
            MARGIN + CONTENT_WIDTH / 2 + 12,
            y,
        );
        y = Math.min(collectedBottom, releasedBottom);
    }

    if (data.noSignatureReason) {
        for (const line of wrap(`Left without a signature: ${data.noSignatureReason}`, 'Helvetica', 9, CONTENT_WIDTH)) {
            page.text(line, MARGIN, y, { size: 9, grey: 0.35 });
            y -= 11;
        }
    }
    if (data.status === 'failed' && data.failureReason) {
        for (const line of wrap(`Not delivered: ${data.failureReason.replace(/_/g, ' ')}`, 'Helvetica', 9, CONTENT_WIDTH)) {
            page.text(line, MARGIN, y, { size: 9, grey: 0.35 });
            y -= 11;
        }
    }
    if (data.returnedAt) {
        page.text(
            `Returned to ${data.returnedTo || 'a pharmacy'} at ${stamp(data.returnedAt, data.timezone)}`,
            MARGIN, y, { size: 9, grey: 0.35 },
        );
        y -= 11;
    }
    if (data.photo.note) {
        page.text(data.photo.note, MARGIN, y, { size: 9, grey: 0.35 });
        y -= 11;
    }
    y -= 10;

    /* The chain of custody. Last, because it is the supporting evidence rather
     * than the thing being proved, but complete, because a dispute is exactly
     * when somebody reads this far. */
    page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.75 });
    y -= 14;
    page.text('CHAIN OF CUSTODY', MARGIN, y, { size: 7, grey: 0.45 });
    y -= 14;
    for (const event of data.events) {
        if (y < MARGIN + 40) {
            page.text('Continued in the full record held by Izy Global Services.', MARGIN, y, { size: 9, grey: 0.45 });
            break;
        }
        page.text(stamp(event.at, data.timezone), MARGIN, y, { size: 9, grey: 0.35 });
        page.text(EVENT_LABEL[event.type] ?? event.type, MARGIN + 130, y, { size: 9 });
        /* "from" ON A COLLECTION, "signed" EVERYWHERE ELSE. Since 3 November
           a collection is recorded automatically and carries a role rather
           than a signature -- "Site staff" -- so printing "signed Site staff"
           would assert a signature nobody gave, in the one document that is
           read as evidence that they did. */
        const who = event.signedName
            ? (event.type === 'picked_up' ? `from ${event.signedName}` : `signed ${event.signedName}`)
            : '';
        const detail = [event.by, who, event.reason && event.reason.replace(/_/g, ' ')]
            .filter(Boolean).join('  ·  ');
        page.text(detail, MARGIN + 270, y, { size: 9, grey: 0.35 });
        y -= 12;
    }

    /* Footer: when this copy was produced and what it is. A printed document
     * outlives the screen it came from and gets quoted back at us. */
    page.line(MARGIN, MARGIN + 22, PAGE.width - MARGIN, MARGIN + 22, { grey: 0.8 });
    page.text(
        `Produced ${stamp(now.toISOString(), data.timezone)} from the chain of custody record. Service date ${data.serviceDate}.`,
        MARGIN, MARGIN + 10, { size: 8, grey: 0.45 },
    );
    page.textRight(`Delivery ${data.orderId}`, PAGE.width - MARGIN, MARGIN + 10, { size: 8, grey: 0.45 });

    /* ── The photographs ─────────────────────────────────────────────────
     *
     * ON THEIR OWN PAGES, not squeezed under the custody chain. A doorstep
     * photograph is evidence somebody will enlarge and argue about, and the
     * first page is already full of the five things Scope 1.2.8 names.
     *
     * The box keeps the picture's own proportions. A doorstep squashed into a
     * square is a photograph a reader will say looks wrong, and being right
     * about the pixels does not help when somebody is deciding whether to
     * believe the document.
     *
     * IDENTIFICATION GETS A PAGE OF ITS OWN, with a line saying what it is and
     * why it was taken. It is a government identity document tied by name to a
     * patient receiving a prescription, and it should not appear as a
     * thumbnail beside a porch. */
    const pages = [page];
    const images: EmbeddedImage[] = [];

    const photoPage = (
        bytes: Buffer, name: string, heading: string, note: string,
        contentType?: string, takenAt?: string,
    ) => {
        const sheet = new Page();
        let top = PAGE.height - MARGIN;
        sheet.text(heading, MARGIN, top, { font: 'Helvetica-Bold', size: 14 });
        top -= 16;
        /* THE DAY THE PICTURE WAS RECORDED, asked for on 11 December 2026.
         *
         * A photograph page carried the delivery number and nothing else,
         * so two documents printed a year apart were indistinguishable, and
         * a reader comparing a proof against an invoice had no way to tell
         * which visit the picture came from.
         *
         * It matters more since photographs started replacing each other:
         * the surviving picture is the newest of its group, and without a
         * date the document quietly shows something different from the one
         * it showed yesterday -- which stop.ts named as the reason to date
         * them in the first place.
         *
         * "Recorded" IS THE HONEST WORD. This is files.created_at, written
         * when the upload completed on our clock. The time the courier's
         * handset claims is a separate thing and can be backdated on
         * purpose; saying "taken" would assert something only the phone
         * knows. */
        const when = takenAt ? stamp(takenAt, data.timezone) : '';
        sheet.text(
            when ? `Delivery ${data.orderId}  ·  recorded ${when}` : `Delivery ${data.orderId}`,
            MARGIN, top, { size: 9, grey: 0.45 },
        );
        top -= 20;
        sheet.text(note, MARGIN, top, { size: 9, grey: 0.35 });
        top -= 16;

        const size = imageSize(bytes);
        /* ───────── SAID OUT LOUD, AND SAID ACCURATELY.
         *
         * One sentence covered four different faults: a bucket that returned
         * nothing, an object that is not there, a picture stored in a format
         * this document cannot embed, and a truncated JPEG. "Could not be
         * read from storage" is true of the first two and FALSE of the
         * third -- the file was read perfectly well; it is a PNG, and a
         * reader shown that sentence goes looking for a storage fault that
         * does not exist.
         *
         * The distinction is not cosmetic, and it is what found the real
         * fault: order 902's collection form was a PNG. The upload path
         * accepts JPEG, PNG, WebP, HEIC and PDF (core/files/storage.ts),
         * and this writer embedded JPEG alone, so a perfectly good
         * photograph was stored, shown on every screen, and silently absent
         * from the one document that goes to the client.
         *
         * PNG IS CARRIED NOW (core/pdf/png.ts), so this branch is reached
         * by WebP, HEIC, a PDF uploaded as a photograph, an empty object
         * and a truncated file -- the cases that genuinely cannot be drawn.
         * Naming the format is still what keeps them from looking like a
         * bucket problem. */
        if (!size || size.width <= 0 || size.height <= 0) {
            const type = (contentType ?? '').trim().toLowerCase();
            const why = bytes.length === 0
                ? 'Nothing came back from storage for this photograph. The file is recorded '
                    + 'against this delivery and its contents are not in the bucket.'
                : type !== '' && type !== 'image/jpeg' && type !== 'image/png'
                    ? `This photograph is stored as ${type}, and this document can embed JPEG and PNG `
                        + 'only. It is not missing: it is on the delivery in the portal.'
                    : 'The photograph is stored but could not be read.';
            for (const bit of wrap(why, 'Helvetica', 10, PAGE.width - MARGIN * 2)) {
                sheet.text(bit, MARGIN, top, { size: 10 });
                top -= 13;
            }
            pages.push(sheet);
            return;
        }
        const maxW = PAGE.width - MARGIN * 2;
        const maxH = top - MARGIN - 10;
        const scale = Math.min(maxW / size.width, maxH / size.height);
        const w = size.width * scale;
        const h = size.height * scale;
        sheet.image(name, MARGIN + (maxW - w) / 2, top - h, w, h);
        images.push({ name, bytes });
        pages.push(sheet);
    };

    if (data.photo.available && data.photo.bytes) {
        photoPage(
            data.photo.bytes, 'Ph0',
            data.status === 'delivered'
                ? 'Photograph taken at the delivery'
                : 'Photograph taken at the attempt',
            data.status === 'delivered'
                ? 'Taken by the courier at the address, at the time of the handover recorded overleaf.'
                /* No handover to point at. Naming the attempt keeps the page
                   honest without implying the picture proves less than it
                   does: it was still taken at the address, at the time. */
                : 'Taken by the courier at the address, at the time of the attempt recorded overleaf.',
            data.photo.contentType, data.photo.takenAt,
        );
    }
    if (data.idPhoto?.bytes) {
        photoPage(
            data.idPhoto.bytes, 'Ph1', 'Identification',
            'This delivery was marked ID Required by the pharmacy. The recipient presented identification, photographed at the door.',
            data.idPhoto.contentType, data.idPhoto.takenAt,
        );
    }
    /* ───────── THE COLLECTION FORM IS NOT IN THIS DOCUMENT.
     *
     * It was, from the day the courier form came off glass until 9 November,
     * on the reasoning that the chain of custody starts at the counter and
     * the document that prints the chain should show where it started.
     *
     * TWO THINGS WERE WRONG WITH THAT. The first is whose document this is:
     * one form covers a whole trolley, so it names OTHER PATIENTS' RX
     * numbers, names and addresses, and this file is handed to the patient
     * on this delivery and to the pharmacy that asked about this delivery.
     * A page carrying other people's prescriptions is the wrong page to put
     * in it, and the old caption admitted as much -- it told the reader the
     * form listed other deliveries and left them holding it.
     *
     * The second is what it proves. The collection is already in the
     * timeline, with the time, the courier, the name the counter signed and
     * the count received. The photograph adds a picture of a docket to a
     * fact nobody disputes, and on a blank pre-printed form it adds
     * nothing at all.
     *
     * collectionPhoto() in pod-photos.ts survives, with its tests: finding
     * a batch file through the custody chain is knowledge worth keeping and
     * the reason it is not printed is above.
     *
     * ───────── THE DOOR, THEN THE COUNTER AGAIN.
     *
     * The pages are the order of the handovers. A delivery attempted and
     * brought back has two pictures and they read in that order.
     *
     * Addendum 1 charges a flat fee for every item on an attempted
     * delivery. That makes the dry run the line on an invoice most likely
     * to be queried, and this page the answer to the query. */
    if (data.attemptPhoto?.bytes) {
        photoPage(
            data.attemptPhoto.bytes, 'Ph3', 'The signed sheet for the attempt',
            /* NAMED FOR THE DOCUMENT, NOT FOR THE OUTCOME, since 8 November.
               The page was captioned "Why it could not be delivered" on the
               reading that a dry run is photographed at the door -- the shut
               office, the wrong house number. Operations put the sheet in
               that slot instead, so the caption described something the
               picture is not. "For the attempt" is the half that has to
               stay: the signed form two pages earlier is a HANDOVER, and a
               reader with both in front of them needs to know which stop
               each one belongs to. */
            'Uploaded by the courier when the delivery was recorded as attempted. '
            + 'It belongs to this delivery alone.',
            data.attemptPhoto.contentType, data.attemptPhoto.takenAt,
        );
    }
    if (data.returnPhoto?.bytes) {
        photoPage(
            data.returnPhoto.bytes, 'Ph4', 'The signed sheet for the return attempt',
            /* NAMED TO MATCH THE ATTEMPT PAGE, 9 November. The two pictures
               a failed delivery produces are the sheet at the door and the
               sheet at the counter it went back to, and a reader meeting
               "The signed sheet for the attempt" and "The pharmacy's return
               form" has to work out that they are the same kind of thing. */
            'Signed by the pharmacy when the undelivered packages were handed back, photographed by the '
            + 'courier at the counter. One form covers everything returned together, so it may list other '
            + 'deliveries brought back at the same time.',
            data.returnPhoto.contentType,
        );
    }

    return buildPdf(pages, {
        title: `Proof of delivery ${data.orderId}`,
        // No patient name in the metadata: it shows in a reader's title bar and
        // in the file properties of anything this is forwarded to.
        subject: 'University Health Pharmacy Courier',
    }, now, images);
}

/* -------------------------------------------------------------- gathering */

/**
 * What one proof of delivery is called.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PATIENT'S NAME IS IN IT, AND IT DID NOT USED TO BE.
 *
 * This read "a filename that names the delivery and nothing about the
 * patient" until 22 November 2026, which was a deliberate choice and is now
 * a deliberately different one. The bundle is extracted beside a stack of
 * paper waybills and matched against them by hand, and an order number is
 * the one thing on the screen that is not on the paper in a form anybody
 * reads. Five hundred files called proof-of-delivery-7948 are sorted by
 * opening them.
 *
 * THE NAME LEADS so a folder sorts by patient, which is the order the
 * paperwork is already in.
 *
 * WHAT THIS DOES AND DOES NOT CHANGE. The document has always carried the
 * name, the address and the signature on its first page, so nobody gains
 * access to anything by reading the filename. What is new is that the name
 * is legible WITHOUT opening the file: in a zip listing, in a downloads
 * folder, and in a screenshot of either. That is the point of the change
 * and it is also its whole cost.
 *
 * THE PDF METADATA IS STILL WITHOUT IT, and that is not an oversight --
 * see buildPdf above. Metadata rides inside the file wherever it is
 * forwarded and shows in a reader's title bar, which is a different
 * exposure from a filename somebody chose to download.
 *
 * toLatin THEN zipSafeName, in that order and both of them. toLatin turns
 * accents into their plain letters rather than dropping them, so a name is
 * still recognisable; zipSafeName removes what a zip, Windows or a
 * Content-Disposition header would choke on -- including the quote and the
 * control characters that would otherwise let a name injected into a
 * recipient field rewrite a response header.
 */
export function podFilename(orderId: number, serviceDate: string, patientName = ''): string {
    const delivery = `proof-of-delivery-${orderId}-${toLatin(serviceDate)}.pdf`;
    const who = toLatin(patientName).trim();
    /* An order with no recipient name keeps the old filename rather than
       growing an "unnamed" in front of it, which is what zipSafeName would
       hand back for an empty string. */
    return who === '' ? delivery : `${zipSafeName(who)} - ${delivery}`;
}

interface LoadOptions {
    projectId: number;
    orderId: number;
    timezone: string;
    /** Client viewers see a courier's first name; staff see the full record. */
    courierName: (username: string) => string;
    photoAvailable: boolean;
    /** Whether a proof photograph is stored for this delivery. The caller has
     *  already asked the files table in order to fetch the bytes; without it
     *  this module guesses from the text of an event. */
    hasPhoto?: boolean | undefined;
}

/**
 * Everything the document needs, in one place.
 *
 * Reads the signatures by the key on the custody event rather than by guessing
 * from the order: a pickup signature covers a batch, so several orders point at
 * the same row, and the event is what ties this order to that signature.
 */
export async function loadPodData(client: Client, opts: LoadOptions): Promise<PodData | null> {
    const orderRs = await client.execute({
        sql: `SELECT o.*, s.name AS site_name, s.address_line AS site_address, s.city AS site_city, s.zip AS site_zip,
                     r.name AS returned_site_name
              FROM orders o
              JOIN sites s ON s.id = o.site_id
              LEFT JOIN sites r ON r.id = o.returned_to_site_id
              WHERE o.project_id = ? AND o.id = ?`,
        args: [opts.projectId, opts.orderId],
    });
    const o = orderRs.rows[0];
    if (!o) return null;

    const packages = await client.execute({
        sql: `SELECT description, quantity, signature_required, outcome, failure_reason_code, failure_note
              FROM packages WHERE order_id = ? ORDER BY id`,
        args: [opts.orderId],
    });
    const events = await client.execute({
        sql: `SELECT type, at, actor, signed_name, signature_key, reason FROM custody_events
              WHERE order_id = ? ORDER BY at, id`,
        args: [opts.orderId],
    });

    /** The signature row a custody event points at, if any. */
    /* `column` picks which of the two marks on a handover to load: the
       receiving party's, or -- on a controlled drug -- the courier's
       countersignature beside it (ticket 7.13). */
    const signatureFor = async (
        type: string,
        column: 'signature_key' | 'countersignature_key' = 'signature_key',
    ): Promise<PodSignature | null> => {
        const nameColumn = column === 'signature_key' ? 'signed_name' : 'countersigned_name';
        const row = [...events.rows].reverse().find((e) => String(e['type']) === type && String(e[column] ?? '') !== '');
        if (!row) return null;
        const id = Number(String(row[column]).replace('local:signature:', ''));
        if (!Number.isInteger(id)) return null;
        const rs = await client.execute({
            sql: 'SELECT signed_name, strokes, captured_at FROM signatures WHERE id = ?',
            args: [id],
        });
        const sig = rs.rows[0];
        if (!sig) return null;
        let strokes: Array<Array<{ x: number; y: number }>> = [];
        try {
            const parsed: unknown = JSON.parse(String(sig['strokes'] ?? '[]'));
            if (Array.isArray(parsed)) strokes = parsed as Array<Array<{ x: number; y: number }>>;
        } catch {
            strokes = [];
        }
        return {
            strokes,
            signedName: String(sig['signed_name'] ?? row[nameColumn] ?? ''),
            capturedAt: String(sig['captured_at'] ?? row['at']),
        };
    };

/* WHETHER A PHOTOGRAPH EXISTS IS A QUESTION ABOUT THE FILES TABLE, NOT ABOUT
 * THE WORDING OF AN EVENT.
 *
 * This read `signed_name === 'Left at the door'`, which was true when the only
 * photograph in the system was a doorstep drop. University Health then moved
 * the signature onto their own paper form, so an ordinary handover carries a
 * photograph too and this saw none of them: delivery 137 printed its
 * identification and not the signed form, and 134 printed nothing at all,
 * while both pictures sat in the bucket and both loaded in the portal.
 *
 * The caller knows, because it has already looked the file up in order to
 * fetch the bytes. So it tells us, and a string comparison against a sentence
 * a courier could change stops deciding what is in a legal document. */
/* WAS ANYTHING ACTUALLY HANDED OVER.
 *
 * Three strings below used to assert a delivery outright -- the note on the
 * first page, the photograph's heading, and its caption, which said the
 * picture was taken "at the time of the handover recorded overleaf". On a
 * failed stop there is no handover recorded overleaf. The overleaf says
 * "Not delivered".
 *
 * A courier photographs the signed form at a stop that did not succeed too,
 * and 82 failed deliveries between 1 November and 10 December 2026 carried
 * one. Every one of those documents told University Health a handover had
 * happened, directly beneath the line saying it had not.
 *
 * stop.ts already fixed this exact mistake in the note it writes when a
 * photograph arrives late, and said so: "after the delivery was recorded"
 * on a stop where there was no delivery is the document describing the
 * wrong event. The document itself was still doing it. */
const handedOver = String(o['status']) === 'delivered';

const hasPhoto = opts.hasPhoto ?? events.rows.some(
    (e) => String(e['type']) === 'delivered' && String(e['signed_name']) === 'Left at the door',
);

    /* Built from the row the same way every other surface builds it, so the
       document and the screen cannot disagree about what was asked for.
    
       NOTHING IS PRINTED FOR AN ORDINARY DELIVERY. signingInstruction always
       returns a sentence -- "Anyone at this address may sign." is true and
       is what the courier's screen shows -- but a line saying it on every
       proof of delivery is a line people stop reading, and then do not read
       on the one that says Medicare. So the judgement about whether there is
       anything worth printing is made here, where the row is, rather than by
       the renderer inspecting a sentence.
    
       A named caregiver counts even with no flags: "the pharmacy also named
       Delphine Okonkwo" is exactly the fact somebody checks a proof of
       delivery to find. */
    const handling = presentHandling(o as unknown as HandlingRow);
    const flags = handlingFlags(handling);
    const notable = flags.length > 0 || handling.authorisedSigners.trim() !== '';

    return {
        orderId: Number(o['id']),
        reference: String(o['external_ref'] ?? ''),
        serviceType: String(o['service_type']),
        handling: notable
            ? { instruction: signingInstruction(handling, String(o['recipient_name'] ?? '')), flags }
            : { instruction: '', flags: [] },
        serviceDate: String(o['service_date']),
        timezone: opts.timezone,
        pickupLocation: String(o['site_name']),
        pickupAddress: [String(o['site_address']), String(o['site_city']), String(o['site_zip'])].filter(Boolean).join(', '),
        deliveryName: String(o['recipient_name']),
        deliveryAddress: [o['address_line'], o['address_line2'], o['city'], o['zip']].filter(Boolean).map(String).join(', '),
        status: String(o['status']),
        receivedAt: String(o['received_at']),
        dueAt: o['due_at'] === null ? null : String(o['due_at']),
        pickedUpAt: o['pickup_at'] === null ? null : String(o['pickup_at']),
        arrivedAt: o['arrived_at'] === null ? null : String(o['arrived_at']),
        deliveredAt: o['delivered_at'] === null ? null : String(o['delivered_at']),
        returnedAt: o['returned_at'] === null ? null : String(o['returned_at']),
        returnedTo: String(o['returned_site_name'] ?? ''),
        courier: opts.courierName(String(o['assigned_to_username'] ?? '')),
        receivedBy: String(o['received_by'] ?? ''),
        noSignatureReason: String(o['no_signature_reason'] ?? ''),
        failureReason: String(o['failure_reason'] ?? ''),
        packages: packages.rows.map((p) => ({
            description: String(p['description']),
            quantity: Number(p['quantity']),
            signatureRequired: Boolean(p['signature_required']),
            outcome: String(p['outcome']),
            failureReason: String(p['failure_reason_code'] ?? ''),
            failureNote: String(p['failure_note'] ?? ''),
        })),
        events: events.rows.map((e) => ({
            type: String(e['type']),
            at: String(e['at']),
            by: opts.courierName(String(e['actor'])),
            signedName: String(e['signed_name'] ?? ''),
            reason: String(e['reason'] ?? ''),
        })),
        pickupSignature: await signatureFor('picked_up'),
        deliverySignature: await signatureFor('delivered'),
        /* Null on every ordinary delivery, which is most of them. Present
           only where §6 required both parties to sign. */
        pickupCountersignature: await signatureFor('picked_up', 'countersignature_key'),
        deliveryCountersignature: await signatureFor('delivered', 'countersignature_key'),
        photo: {
            available: hasPhoto && opts.photoAvailable,
            /* Say what is missing and why. A doorstep delivery whose photo
               cannot be shown is a document with a hole in it, and a reader
               deserves to know that rather than wonder. */
            /* This document cannot print the photograph: the writer draws
               vectors and embeds no images (core/pdf/writer.ts). So it says
               the photograph exists and where to look, which is the portal
               beside the download button, rather than leaving a reader to
               wonder whether one was ever taken. */
            /* ── AND SAY WHEN THERE IS NONE ──────────────────────────
             *
             * This was the empty string until 15 December 2026, and the
             * silence was safe only because it could not happen on a
             * handover: /deliver refused a delivery with no photograph of
             * the signed form, so every delivered order had one. That
             * refusal was removed the same day, and without this line a
             * proof of delivery would assert the handover and say nothing
             * whatever about the evidence for it -- leaving a reader unable
             * to tell a photograph that was never taken from one that was
             * taken and lost. The same failure the sort bench had: hiding
             * something and never having it look identical.
             *
             * "YET", because the absence is not necessarily final. /evidence
             * appends a photograph to a finished stop and the proof takes
             * the newest of each kind, so a form photographed late still
             * lands on this document -- and a pharmacy reading this sentence
             * is being told what to ask for, not told the record is closed.
             *
             * ONLY ON A HANDOVER. An attempt keeps the empty string: there
             * is often nothing to photograph at a door nobody answered, the
             * attempt sheet has its own status elsewhere in this file, and a
             * missing-photograph line on a dry run would read as a failing
             * on the courier's part rather than a fact about the address. */
            note: hasPhoto
                ? opts.photoAvailable
                    ? handedOver
                        ? 'A photograph taken at the delivery is included with this document.'
                        : 'A photograph taken at the attempt is included with this document.'
                    : 'A photograph was taken at the door. File storage is not configured, so it cannot be shown.'
                : handedOver
                    ? 'No photograph of the signed form has been recorded for this delivery yet.'
                    : '',
        },
    };
}
