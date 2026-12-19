/* A pharmacy's signed sheets for one service date, as a single document.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY ONE FILE INSTEAD OF A FOLDER OF THEM.
 *
 * University Health asked for this on 16 December 2026, having been sent
 * the other thing first: a zip holding one proof-of-delivery document per
 * delivery, plus every photograph beside it. For a pharmacy with forty
 * stops that is upwards of a hundred files, and the person receiving them
 * is matching sheets against a stack of paper dockets by hand. They open
 * each file to find out which delivery it is about, and the format fights
 * the only thing they do with it.
 *
 * So: Southeast, 16 December, one PDF. Every sheet a courier uploaded that
 * day, one to a page, in the order the stops were completed, with an index
 * at the front saying which page a delivery is on.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IS IN IT, AND WHAT DELIBERATELY IS NOT.
 *
 * The SHEETS. The signed paper the pharmacy and the recipient put their
 * names on, the annotated docket brought back from a stop that could not be
 * completed, the part-3 signed over the counter when undelivered items went
 * home, and the stamped receipt that travels with a controlled item. Those
 * four kinds, named in SHEET_KINDS below.
 *
 * NOT the doorstep photograph. It is a picture of a porch, not a sheet, and
 * Addendum 2 clause 4 forbids unattended packages for this client anyway --
 * the UH stop route refuses a doorstep delivery outright -- so a sheetless
 * order here is a gap to be reported, not a porch to be photographed.
 *
 * NOT the identification photograph, decided 16 December 2026. It is a
 * government identity document tied by name to a patient collecting a
 * prescription, and the single most sensitive object this system holds. A
 * day's worth of them merged into one attachment is a folder of driver's
 * licences sitting in a mailbox, forwarded wherever that mailbox forwards.
 * The index says which deliveries have one on file; the portal, which is
 * audited, is where somebody who needs to see it goes.
 *
 * NOT the generated proof-of-delivery page. That document still exists per
 * delivery, unchanged, and pod.ts still renders it for the portal and for
 * anybody who downloads one. This is the paperwork the couriers collected,
 * not our account of it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * EVERY IMAGE NAME IS UNIQUE, AND THAT IS NOT A STYLE CHOICE.
 *
 * buildPdf keys embedded images by name in a Map. pod.ts names its pictures
 * Ph0, Ph1, Ph3, Ph4 -- fine in a document about one delivery, and in a
 * document about forty it would mean every page resolved to the FIRST
 * order's photograph. A proof of delivery showing the wrong patient's
 * signed sheet is worse than no proof at all, so the names here are the
 * sheet's position in the book and nothing else.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PATIENT IS NAMED ON THE SHEET PAGE, AND NOWHERE ELSE IN THE FILE.
 *
 * This file printed no patient name at all until 17 December 2026, which
 * read well and did not survive contact with the job. The person opening
 * this document is holding a stack of paper dockets and matching them to
 * it, and the docket carries a NAME and an ADDRESS. An order number is
 * ours; asking them to translate forty of them is asking them to do the
 * matching twice.
 *
 * It is also stricter than the rest of this system was: the per-delivery
 * proof of delivery has carried the name and the address on its face since
 * it was written, and has had the name in its FILENAME since 22 November
 * 2026, recorded in pod.ts for exactly this reason. University Health are
 * the covered entity these patients belong to. The document goes to them.
 *
 * WHAT STILL CARRIES NO PATIENT, and why each one is different:
 *
 *   the document properties   Shown in a reader's title bar and in the file
 *                             properties of anything this is forwarded to,
 *                             without the file being opened.
 *   the index                 A table read at a glance, and a column of
 *                             names is the part a passer-by takes in.
 *   the subject line          Shows in a notification, in a mailbox list
 *                             and on a lock screen.
 *   the attachment filename   Visible wherever the message is.
 *   manifest.csv              Sorted, filtered and forwarded on its own.
 *
 * The difference is that the sheet page is a page somebody has chosen to
 * open, about one delivery, beside a photograph of that delivery's paper.
 */

import {
    buildPdf, imageSize, Page, PAGE, wrap,
    type EmbeddedImage,
} from '../pdf/writer';

const MARGIN = 54;
const CONTENT_WIDTH = PAGE.width - MARGIN * 2;

/** The uploaded kinds that are a sheet. See the header for the exclusions. */
export const SHEET_KINDS = ['courier_form', 'exception', 'return_form', 'stamped_receipt'] as const;

/* AND THE DOORSTEP, WHICH IS NOT A SHEET AND IS STILL EVIDENCE.
 *
 * The daily email carries sheets alone, and bookBuilder.ts filters to
 * SHEET_KINDS so a door photograph never reaches it. The client portal's
 * export is a different document: it replaced a per-delivery proof that DID
 * print the doorstep, and a delivery whose only evidence is a photograph of
 * the door would otherwise appear in the index with nothing behind it.
 *
 * So the renderer knows the kind and the callers decide. It is listed last
 * because a signed sheet outranks a photograph of a porch wherever both
 * exist. */
export const BOOK_KINDS = [...SHEET_KINDS, 'doorstep'] as const;
/* Widened to BOOK_KINDS on 17 December 2026. bookBuilder.ts still filters
   the daily email to SHEET_KINDS, so nothing the email sends changed. */
export type SheetKind = (typeof BOOK_KINDS)[number];

/* What each page is called. Named for the DOCUMENT rather than the outcome,
   which is the lesson pod.ts records at its own photoPage calls: a caption
   asserting something the picture is not is worse than no caption. */
const HEADING: Record<SheetKind, string> = {
    courier_form: 'Signed delivery sheet',
    exception: 'Signed sheet for the attempt',
    return_form: 'Signed sheet for the return',
    stamped_receipt: 'Stamped receipt, controlled item',
    doorstep: 'Photograph at the door',
};

export interface SheetSource {
    orderId: number;
    /** The pharmacy's own reference, which is what the paper is filed under. */
    reference: string;
    /** 'delivered' or 'failed'; anything else is presented verbatim. */
    status: string;
    /** The patient, printed on this sheet's page only. See the header. */
    patientName: string;
    /** Their address, as the POD document joins it. Printed beside it. */
    address: string;
    /** The stop's completion time, already in Central and already formatted.
     *  FOR PRINTING ONLY -- never sort on it, see sortAt. */
    completedAt: string;
    /* WHAT THE ORDER OF THE BOOK IS DECIDED BY, as epoch milliseconds; 0
     * when the stop has no completion time.
     *
     * It is not completedAt, and that is the whole reason this field exists.
     * completedAt is a formatted Central clock time -- "8:07 AM", "1:30 PM"
     * -- and sorting those as strings puts 10:28 AM before 8:07 AM and
     * ignores AM and PM entirely. A document whose front page says the
     * sheets are in the order the stops were completed has to be, or the
     * sentence is a lie and the reader matching it against a run sheet is
     * the one who finds out. */
    sortAt: number;
    driver: string;
    failureReason: string;
    kind: SheetKind;
    bytes: Buffer;
    contentType: string;
    /** When the upload reached us, server clock. Printed, see StoredPhoto. */
    takenAt: string;
}

/** An order as the index knows it, so a stop with no sheet can still be named. */
export interface BookOrder {
    id: number;
    reference: string;
    status: string;
    completedAt: string;
    /** Epoch milliseconds, for ordering. See SheetSource.sortAt. */
    sortAt: number;
    driver: string;
    failureReason: string;
    /** Whether an identification photograph exists, never the photograph. */
    hasIdPhoto: boolean;
    /** The patient and where it went, for the index. Printed only when
     *  BookMeta.withPatientNames is set -- see the note on the index row. */
    patientName?: string | undefined;
    address?: string | undefined;
}

export interface BookMeta {
    /** The pharmacy, as the site row names it. */
    pharmacy: string;
    /** The service date, ISO, as the orders were filtered on. */
    serviceDate: string;
    /** Set only when a day had to be split for size; 1-based. */
    part?: number;
    parts?: number;
    /** Name the patient and the address on each index row. The client
     *  portal's export sets this; the daily email does not.
     *
     *  The export also carried the captured signature and the chain of
     *  custody for about an hour on 17 December 2026, under the heading
     *  "SIGNED FOR, AND THE CHAIN OF CUSTODY". It was taken out again the
     *  same day: the delivery sheet is a signed piece of paper, so a second
     *  signature beside a photograph of the first one proved nothing the
     *  page did not already show. The index row is what remains, and it is
     *  there for a different reason -- see the note where it is drawn. */
    withPatientNames?: boolean | undefined;
    /** The spreadsheet that travels with this document, by name.
     *
     *  The daily email attached manifest.csv until 19 December 2026 and the
     *  document said so outright. The client portal's export carries an
     *  .xlsx instead and that sentence became a direction to a file that is
     *  not in the zip -- which is worse than saying nothing, because
     *  somebody goes looking. Absent, no companion is named at all.
     *  Defaults to the email's, which is what every caller before 17
     *  December 2026 meant. */
    companion?: string | undefined;
}

/** A sheet that exists but could not be put in the document. */
export interface SkippedSheet {
    orderId: number;
    kind: SheetKind;
    contentType: string;
}

export interface SheetBook {
    bytes: Buffer;
    pageCount: number;
    /** Sheets actually embedded, which is the number of sheet pages. */
    sheetCount: number;
    /** Sheets the writer could not read. Reported, never silently dropped. */
    skipped: SkippedSheet[];
    /** Orders with no sheet at all, which is the gap worth chasing. */
    ordersWithoutSheet: number[];
}

/* Kinds in the order a reader expects to meet them for one delivery: what
   was signed at the door, then why it could not be, then what went back. */
const KIND_ORDER: Record<SheetKind, number> = {
    courier_form: 0,
    stamped_receipt: 1,
    exception: 2,
    return_form: 3,
    doorstep: 4,
};

/** A date as the document writes it: 16 December 2026. */
export function longDate(iso: string): string {
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (m === null) return iso;
    const month = months[Number(m[2]) - 1];
    if (month === undefined) return iso;
    return `${Number(m[3])} ${month} ${m[1]}`;
}

/**
 * The document.
 *
 * `sources` are the sheets with their bytes already fetched; `orders` is
 * every delivered and failed order of the day, including the ones that
 * produced no sheet, because the index has to be able to say so.
 *
 * NEVER THROWS ON A BAD PICTURE, for the reason pod-photos.ts gives: a
 * document missing one sheet is worth sending, and an exception in place of
 * the day's paperwork is not. An unreadable sheet is listed at the front.
 */
export function buildSheetBook(
    sources: SheetSource[],
    orders: BookOrder[],
    meta: BookMeta,
    now: Date = new Date(),
): SheetBook {
    const images: EmbeddedImage[] = [];
    const skipped: SkippedSheet[] = [];
    const sheetPages: Page[] = [];

    /* Completion time first, so the book reads as the day ran, then the
       order number, then the kind, so one delivery's sheets stay together
       and in the sequence above. */
    const ordered = [...sources].sort((a, b) => (
        a.sortAt - b.sortAt
        || a.orderId - b.orderId
        || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    ));

    /** Sheet index -> the order it belongs to, for the index page. */
    const placed: { orderId: number; kind: SheetKind }[] = [];

    /* EVERY SIZE READ BEFORE ANYTHING IS DRAWN.
     *
     * Not for speed -- reading a JPEG header twice costs nothing. The band
     * below has to go under a delivery's LAST sheet, and a sheet in a format
     * this cannot draw is not it. Deciding "last" from a list that still
     * contained sheets which never appear would put the band under a page
     * that does not exist, which is to say it would drop the signature of
     * every delivery whose final sheet happened to be a webp. */
    const prepared: Array<{ sheet: SheetSource; size: { width: number; height: number } }> = [];
    for (const sheet of ordered) {
        const size = imageSize(sheet.bytes);
        if (size === null || size.width <= 0 || size.height <= 0) {
            /* webp, heic and PDF are all accepted on upload and none of them
               can be drawn here. The web app converts heic to JPEG before it
               uploads, so this is rare rather than routine -- but a sheet
               that silently did not appear is exactly the kind of gap this
               document exists to close. */
            skipped.push({ orderId: sheet.orderId, kind: sheet.kind, contentType: sheet.contentType });
            continue;
        }
        prepared.push({ sheet, size });
    }

    for (const { sheet, size } of prepared) {
        const name = `S${placed.length}`;
        const page = new Page();
        let y = PAGE.height - MARGIN;

        page.text(HEADING[sheet.kind], MARGIN, y, { font: 'Helvetica-Bold', size: 14 });
        y -= 16;

        const outcome = sheet.status === 'delivered' ? 'delivered'
            : sheet.status === 'failed' ? 'undelivered'
                : sheet.status;
        const bits = [`Delivery ${sheet.orderId}`];
        if (sheet.reference !== '') bits.push(`Pharmacy reference ${sheet.reference}`);
        if (sheet.completedAt !== '') bits.push(`${outcome} ${sheet.completedAt}`);
        else bits.push(outcome);
        if (sheet.driver !== '') bits.push(`Courier ${sheet.driver}`);
        page.text(bits.join('   '), MARGIN, y, { size: 9.5, grey: 0.3 });
        y -= 12;

        /* WHO AND WHERE, in the same faint hand as the rest of the caption.
           It is here to be found when a reader is looking for it, not to be
           the first thing on the page: the sheet is the evidence and this is
           the label on it. Wrapped, because an apartment address with a unit
           number is longer than the page is wide. */
        const who = [sheet.patientName.trim(), sheet.address.trim()].filter(Boolean).join('  -  ');
        if (who !== '') {
            for (const line of wrap(who, 'Helvetica', 8.5, CONTENT_WIDTH)) {
                page.text(line, MARGIN, y, { size: 8.5, grey: 0.45 });
                y -= 11;
            }
        }

        if (sheet.takenAt !== '') {
            page.text(`Sheet recorded ${sheet.takenAt}`, MARGIN, y, { size: 8.5, grey: 0.45 });
            y -= 11;
        }
        if (sheet.status === 'failed' && sheet.failureReason !== '') {
            for (const line of wrap(`Reason given: ${sheet.failureReason}`, 'Helvetica', 8.5, CONTENT_WIDTH)) {
                page.text(line, MARGIN, y, { size: 8.5, grey: 0.45 });
                y -= 11;
            }
        }

        y -= 6;
        page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.3, width: 0.75 });
        y -= 12;

        /* The box keeps the sheet's own proportions. A docket squashed to
           fill the page is a document a reader will say looks wrong, and
           being right about the pixels does not help when somebody is
           deciding whether to believe it. */
        const maxH = y - MARGIN - 14;
        const scale = Math.min(CONTENT_WIDTH / size.width, maxH / size.height);
        const w = size.width * scale;
        const h = size.height * scale;
        page.image(name, MARGIN + (CONTENT_WIDTH - w) / 2, y - h, w, h);

        images.push({ name, bytes: sheet.bytes });
        placed.push({ orderId: sheet.orderId, kind: sheet.kind });
        sheetPages.push(page);
    }

    const withSheet = new Set(placed.map((p) => p.orderId));
    const ordersWithoutSheet = orders
        .filter((o) => !withSheet.has(o.id))
        .map((o) => o.id)
        .sort((a, b) => a - b);

    /* The index has to print the page a sheet is on, and that depends on how
       many pages the index itself takes. Settle it rather than guess: the
       count only ever grows by a page or two, so this converges at once and
       the bound is there to make it impossible to spin. */
    let front = renderFront(meta, orders, placed, skipped, ordersWithoutSheet, 1, sheetPages.length);
    for (let i = 0; i < 5 && front.length !== 0; i += 1) {
        const settled = renderFront(
            meta, orders, placed, skipped, ordersWithoutSheet, front.length, sheetPages.length,
        );
        if (settled.length === front.length) { front = settled; break; }
        front = settled;
    }

    const pages = [...front, ...sheetPages];

    /* Footers last, now that the total is known. The pages are objects and
       the writer appends operations, so this is an ordinary second pass and
       not a reason to render anything twice. */
    const partLabel = meta.part !== undefined && meta.parts !== undefined && meta.parts > 1
        ? `   Part ${meta.part} of ${meta.parts}`
        : '';
    pages.forEach((page, i) => {
        page.text(
            `${meta.pharmacy} - ${longDate(meta.serviceDate)}${partLabel}`,
            MARGIN, MARGIN - 22, { size: 8, grey: 0.5 },
        );
        page.textRight(`Page ${i + 1} of ${pages.length}`, PAGE.width - MARGIN, MARGIN - 22, { size: 8, grey: 0.5 });
    });

    return {
        bytes: buildPdf(pages, {
            title: `Proofs of delivery - ${meta.pharmacy} - ${longDate(meta.serviceDate)}`,
            // No patient name in the metadata, for the reason pod.ts gives.
            subject: 'University Health Pharmacy Courier',
        }, now, images),
        pageCount: pages.length,
        sheetCount: sheetPages.length,
        skipped,
        ordersWithoutSheet,
    };
}

/**
 * The front of the book: what this is, what it covers, and where to find a
 * delivery in it. `frontPages` is how many pages this is being told it will
 * occupy, which is what makes the page numbers in the index true.
 */
function renderFront(
    meta: BookMeta,
    orders: BookOrder[],
    placed: { orderId: number; kind: SheetKind }[],
    skipped: SkippedSheet[],
    ordersWithoutSheet: number[],
    frontPages: number,
    sheetPages: number,
): Page[] {
    /** Order -> the first page its sheets appear on. */
    const firstPage = new Map<number, number>();
    placed.forEach((p, i) => {
        if (!firstPage.has(p.orderId)) firstPage.set(p.orderId, frontPages + i + 1);
    });
    const sheetsPer = new Map<number, number>();
    for (const p of placed) sheetsPer.set(p.orderId, (sheetsPer.get(p.orderId) ?? 0) + 1);

    const pages: Page[] = [];
    let page = new Page();
    pages.push(page);
    let y = PAGE.height - MARGIN;

    page.text('Proofs of delivery', MARGIN, y, { font: 'Helvetica-Bold', size: 18 });
    page.textRight('Izy Global Services LLC', PAGE.width - MARGIN, y, { font: 'Helvetica-Bold', size: 10 });
    page.textRight('University Health Pharmacy Courier', PAGE.width - MARGIN, y - 12, { size: 9, grey: 0.4 });
    y -= 26;
    page.text(`${meta.pharmacy}   ${longDate(meta.serviceDate)}`, MARGIN, y, { size: 11, grey: 0.2 });
    y -= 8;
    page.line(MARGIN, y, PAGE.width - MARGIN, y, { grey: 0.25, width: 1 });
    y -= 20;

    const delivered = orders.filter((o) => o.status === 'delivered').length;
    const failed = orders.filter((o) => o.status === 'failed').length;
    const idOnFile = orders.filter((o) => o.hasIdPhoto).length;

    const summary = [
        `${orders.length} ${orders.length === 1 ? 'delivery' : 'deliveries'} on this date`
        + `: ${delivered} delivered, ${failed} undelivered.`,
        `${placed.length} signed ${placed.length === 1 ? 'sheet' : 'sheets'} in this document,`
        + ` one to a page, from page ${frontPages + 1}.`,
    ];
    if (meta.part !== undefined && meta.parts !== undefined && meta.parts > 1) {
        summary.push(`This is part ${meta.part} of ${meta.parts}; the date was split to keep each file mailable.`);
    }
    for (const line of summary) {
        for (const wrapped of wrap(line, 'Helvetica', 10, CONTENT_WIDTH)) {
            page.text(wrapped, MARGIN, y, { size: 10, grey: 0.15 });
            y -= 13;
        }
    }
    y -= 6;

    /* What a reader will otherwise write and ask. Both of these are the
       document admitting a gap in itself, which is the only reason anybody
       trusts the rest of it. */
    const notes: string[] = [];
    if (ordersWithoutSheet.length > 0) {
        notes.push(
            /* "1 of these deliveries", never "1 of these delivery": the
               set is plural however many were picked out of it. */
            `No sheet was uploaded for ${ordersWithoutSheet.length} of these deliveries:`
            + ` ${ordersWithoutSheet.join(', ')}.`
            + ` ${ordersWithoutSheet.length === 1 ? 'It is' : 'They are'} listed in the index below`
            + `${meta.companion ? ` and in ${meta.companion}` : ''}, and the delivery record itself is`
            + ' in the portal.',
        );
    }
    if (skipped.length > 0) {
        notes.push(
            `${skipped.length} ${skipped.length === 1 ? 'sheet was' : 'sheets were'} supplied in a format`
            + ' this document cannot carry and could not be merged'
            + ` (${skipped.map((s) => `${s.orderId} ${s.contentType}`).join('; ')}).`
            + ' They are in the portal.',
        );
    }
    if (idOnFile > 0) {
        notes.push(
            `${idOnFile} ${idOnFile === 1 ? 'delivery was' : 'deliveries were'} marked ID Required and`
            + ` ${idOnFile === 1 ? 'has' : 'have'} identification photographed and held with the delivery`
            + ' record. Identification is not included in this document and is available through the'
            + ' portal on request.',
        );
    }
    for (const note of notes) {
        for (const wrapped of wrap(note, 'Helvetica', 8.5, CONTENT_WIDTH)) {
            page.text(wrapped, MARGIN, y, { size: 8.5, grey: 0.4 });
            y -= 10.5;
        }
        y -= 4;
    }

    y -= 8;
    page.text('Index', MARGIN, y, { font: 'Helvetica-Bold', size: 11 });
    y -= 14;
    const header = (p: Page, top: number): number => {
        p.text('Delivery', MARGIN, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.text('Reference', MARGIN + 70, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.text('Outcome', MARGIN + 190, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.text('Courier', MARGIN + 290, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.textRight('Sheets', MARGIN + 420, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.textRight('Page', PAGE.width - MARGIN, top, { font: 'Helvetica-Bold', size: 8.5, grey: 0.3 });
        p.line(MARGIN, top - 4, PAGE.width - MARGIN, top - 4, { grey: 0.4, width: 0.5 });
        return top - 14;
    };
    y = header(page, y);

    const rows = [...orders].sort((a, b) => a.sortAt - b.sortAt || a.id - b.id);
    for (const o of rows) {
        if (y < MARGIN + 24) {
            page = new Page();
            pages.push(page);
            y = PAGE.height - MARGIN;
            page.text('Index, continued', MARGIN, y, { font: 'Helvetica-Bold', size: 11 });
            y -= 16;
            y = header(page, y);
        }
        const count = sheetsPer.get(o.id) ?? 0;
        const at = firstPage.get(o.id);
        page.text(String(o.id), MARGIN, y, { size: 8.5, grey: 0.1 });
        page.text(clip(o.reference, 110), MARGIN + 70, y, { size: 8.5, grey: 0.25 });
        /* CLIPPED TO THE COLUMN, both of them. The outcome ran into the
           courier the first time a caller passed a fuller timestamp than
           the daily email does -- the text simply kept going, because
           nothing here was stopping it. A column that can be overrun will
           be, by the next caller with a longer string. */
        page.text(
            clip(
                o.status === 'delivered' ? `delivered ${o.completedAt}`
                    : o.status === 'failed' ? `undelivered ${o.completedAt}`
                        : o.status,
                94,
            ),
            MARGIN + 190, y, { size: 8.5, grey: 0.25 },
        );
        page.text(clip(o.driver, 120), MARGIN + 290, y, { size: 8.5, grey: 0.25 });
        page.textRight(count === 0 ? 'none' : String(count), MARGIN + 420, y, {
            size: 8.5, grey: count === 0 ? 0.1 : 0.25,
        });
        page.textRight(at === undefined ? '-' : String(at), PAGE.width - MARGIN, y, { size: 8.5, grey: 0.25 });
        y -= 11.5;

        /* ── WHO IT WAS FOR, ON THE INDEX ROW ITSELF.
         *
         * On 22 November 2026 the per-delivery documents were renamed to
         * lead with the patient, because the bundle is extracted next to a
         * stack of paper waybills and matched against them BY HAND: the
         * order number is on the screen and not on the paper in any form
         * somebody reads.
         *
         * Replacing those files with one document a day would have thrown
         * that away -- there is no filename left to carry a name. The sheet
         * PAGES are captioned with the patient, but a delivery with no sheet
         * has no page, and those are exactly the rows somebody is hunting
         * for. So the name goes on the index row, which every delivery has
         * whether or not anything was photographed.
         *
         * A second line rather than a seventh column: six are already on
         * this width, and a name squeezed into 60 points is a name nobody
         * can read.
         *
         * The daily email leaves it off. It goes to the pharmacy that
         * already has the list, and its own header note explains at length
         * where in this document a patient is named and where deliberately
         * not. The export goes to somebody holding paper. */
        if (meta.withPatientNames === true) {
            const who = [o.patientName?.trim(), o.address?.trim()].filter(Boolean).join('  -  ');
            if (who !== '') {
                page.text(clip(who, CONTENT_WIDTH - 10), MARGIN + 12, y, { size: 7.5, grey: 0.45 });
                y -= 10.5;
            }
        }
    }

    if (sheetPages === 0) {
        y -= 10;
        for (const line of wrap(
            'No sheet was uploaded for any delivery on this date, so this document has an index and'
            + ' nothing to index. The delivery records themselves are in the portal.',
            'Helvetica', 9, CONTENT_WIDTH,
        )) {
            page.text(line, MARGIN, y, { size: 9, grey: 0.35 });
            y -= 11;
        }
    }

    return pages;
}

/** Truncate to a column width, in points, with an ellipsis the fonts have. */
function clip(value: string, maxWidth: number): string {
    const text = value.trim();
    if (text === '') return '';
    const lines = wrap(text, 'Helvetica', 8.5, maxWidth);
    const first = lines[0] ?? '';
    return lines.length > 1 ? `${first}...` : first;
}
