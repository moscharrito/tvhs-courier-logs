/* Fetching a day's sheets and binding them into one document per pharmacy.
 *
 * This is the half that talks to S3; sheetBook.ts is the half that draws.
 * Splitting them is what makes the drawing testable without a bucket, and
 * the document is the part most likely to be argued about later.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT REPLACED THE ZIP, AND WHY THE ZIP IS GONE RATHER THAN OPTIONAL.
 *
 * Until 16 December 2026 this built a zip: one rendered proof-of-delivery
 * document per delivery, every photograph beside it, and a manifest. It was
 * never sent to University Health. They said what they wanted on the day it
 * was ready -- one PDF for a pharmacy's whole service date -- and a zip of
 * a hundred files is not a smaller version of that, it is the thing they
 * asked us not to send.
 *
 * Keeping both would mean a flag nobody sets, a second code path nobody
 * exercises, and two answers to "what did we send on the sixteenth". The
 * per-delivery document still exists: pod.ts renders it, the portal serves
 * it, and anybody can download one. What is gone is the bundling.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * SPLITTING IS BY BYTES BEFORE RENDERING, NOT AFTER.
 *
 * A PDF carrying JPEGs is very nearly the sum of those JPEGs -- the writer
 * stores them as they came off the camera and adds a few hundred bytes of
 * structure per page -- so the sheets can be grouped into mailable parts by
 * adding up their sizes, and each group rendered once. Rendering first and
 * splitting afterwards would mean rendering a 60 MB document in order to
 * discover it is 60 MB.
 */

import { shrinkSheet } from '../images/shrink';
import { MAX_PART_BYTES, type PodEmailDeps, type PodOrder } from './types';
import {
    SHEET_KINDS, buildSheetBook,
    type BookOrder, type SheetKind, type SheetSource, type SkippedSheet,
} from './sheetBook';

/** Structure the writer adds per page: the object, its stream, its XObject. */
const PAGE_OVERHEAD = 1024;

/* Grouping works on sizes measured before the document exists, so it leaves
   room rather than aiming at the cap. A part that comes out 3% over is a
   message Gmail refuses after the work is done. */
const PACKING_HEADROOM = 0.95;

export interface BookPart {
    buffer: Buffer;
    orderIds: number[];
    sheetCount: number;
    pageCount: number;
    skipped: SkippedSheet[];
    /** One order's own sheets did not fit a part. Sent, and flagged. */
    oversize: boolean;
}

type BuilderDeps = Pick<PodEmailDeps, 'presignGet' | 'log'>;

interface Loaded {
    order: PodOrder;
    sheets: SheetSource[];
    bytes: number;
}

export interface BuiltBooks {
    parts: BookPart[];
    /** Orders with no sheet of any kind. The gap worth chasing. */
    missingSheet: number[];
    /** Sheets that exist but no document could carry. */
    skipped: SkippedSheet[];
    oversizeOrders: number[];
    /* HOW MANY SHEETS EACH ORDER CONTRIBUTED, counted from what was fetched
       and drawn rather than from the file rows. manifest.csv prints this, so
       a sheet that failed to fetch is absent from the spreadsheet and the
       index alike instead of being promised by one and missing from the
       other. */
    sheetsPer: Map<number, number>;
}

export async function buildPodBooks(
    deps: BuilderDeps,
    orders: PodOrder[],
    meta: { pharmacy: string; serviceDate: string },
    maxPartBytes = MAX_PART_BYTES,
    now: Date = new Date(),
): Promise<BuiltBooks> {
    const budget = Math.floor(maxPartBytes * PACKING_HEADROOM);
    const loaded: Loaded[] = [];
    const missingSheet: number[] = [];

    for (const order of orders) {
        const sheets = await fetchSheets(deps, order);
        if (sheets.length === 0) missingSheet.push(order.id);
        loaded.push({
            order,
            sheets,
            bytes: sheets.reduce((n, s) => n + s.bytes.length + PAGE_OVERHEAD, 0),
        });
    }

    /* Group by size. An order's sheets are never split across parts: a
       delivery whose signed sheet is in one file and whose return sheet is
       in another is the filing problem this document was built to end. */
    const groups: Loaded[][] = [];
    const oversizeOrders: number[] = [];
    let group: Loaded[] = [];
    let bytes = 0;
    for (const item of loaded) {
        if (item.bytes > budget) {
            if (group.length > 0) { groups.push(group); group = []; bytes = 0; }
            groups.push([item]);
            oversizeOrders.push(item.order.id);
            deps.log.warn(
                { orderId: item.order.id, bytes: item.bytes, maxPartBytes },
                'pod email: one order\'s sheets exceed a part',
            );
            continue;
        }
        if (bytes + item.bytes > budget && group.length > 0) {
            groups.push(group);
            group = [];
            bytes = 0;
        }
        group.push(item);
        bytes += item.bytes;
    }
    if (group.length > 0) groups.push(group);
    /* A date with orders but not one sheet between them still produces a
       document: an index saying so is the answer to "where are they", and
       silence is not. */
    if (groups.length === 0 && loaded.length > 0) groups.push(loaded);

    const parts: BookPart[] = [];
    const skipped: SkippedSheet[] = [];
    const sheetsPer = new Map<number, number>();
    for (const item of loaded) sheetsPer.set(item.order.id, 0);
    groups.forEach((items, i) => {
        const book = buildSheetBook(
            items.flatMap((it) => it.sheets),
            items.map((it) => bookOrder(it.order)),
            {
                pharmacy: meta.pharmacy,
                serviceDate: meta.serviceDate,
                part: i + 1,
                parts: groups.length,
            },
            now,
        );
        skipped.push(...book.skipped);
        /* Count the sheets the document kept, which is every sheet of these
           orders less the ones it could not read. */
        const lost = new Map<number, number>();
        for (const s of book.skipped) lost.set(s.orderId, (lost.get(s.orderId) ?? 0) + 1);
        for (const it of items) {
            sheetsPer.set(it.order.id, it.sheets.length - (lost.get(it.order.id) ?? 0));
        }
        parts.push({
            buffer: book.bytes,
            orderIds: items.map((it) => it.order.id),
            sheetCount: book.sheetCount,
            pageCount: book.pageCount,
            skipped: book.skipped,
            oversize: items.length === 1 && oversizeOrders.includes(items[0]!.order.id),
        });
    });

    return { parts, missingSheet, skipped, oversizeOrders, sheetsPer };
}

/** What the index may print. The recipient name is read and discarded here. */
function bookOrder(o: PodOrder): BookOrder {
    return {
        id: o.id,
        reference: o.reference,
        status: o.status,
        completedAt: centralTime(o.deliveredAt),
        sortAt: o.deliveredAt?.getTime() ?? 0,
        driver: o.driverName ?? '',
        failureReason: o.failureReason,
        hasIdPhoto: o.files.some((f) => f.kind === 'patient_id'),
    };
}

/** The clock time in Central, which is the only clock the pharmacy keeps. */
export function centralTime(at: Date | null): string {
    if (at === null) return '';
    return at.toLocaleTimeString('en-US', {
        timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit',
    });
}

/** Date and time in Central, for a sheet that may have arrived another day. */
export function centralStamp(iso: string): string {
    if (iso === '') return '';
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return '';
    return at.toLocaleString('en-US', {
        timeZone: 'America/Chicago',
        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
}

const IS_SHEET = new Set<string>(SHEET_KINDS);

/**
 * One order's sheets, bytes and all.
 *
 * NEVER THROWS. A fetch that fails leaves the sheet out and says so in the
 * log; the order then counts as having one fewer, and an order left with
 * none counts as missing, which is the number the caller refuses on.
 */
async function fetchSheets(deps: BuilderDeps, order: PodOrder): Promise<SheetSource[]> {
    const out: SheetSource[] = [];
    for (const f of order.files) {
        if (!IS_SHEET.has(f.kind)) continue;
        const url = await deps.presignGet(f.key);
        const res = await fetch(url);
        if (!res.ok) {
            deps.log.warn({ orderId: order.id, kind: f.kind, status: res.status }, 'pod sheet fetch failed');
            continue;
        }
        /* SHRUNK HERE, BEFORE IT IS WEIGHED. The grouping below adds up
           these sizes to decide how many parts a day needs, so shrinking
           after it would pack the parts against the wrong number and send
           four where one would do. What is in the bucket is untouched. */
        const raw = Buffer.from(await res.arrayBuffer());
        const small = await shrinkSheet(raw, f.contentType);
        out.push({
            orderId: order.id,
            reference: order.reference,
            patientName: order.recipientName,
            address: order.deliveryAddress,
            status: order.status,
            completedAt: centralTime(order.deliveredAt),
            sortAt: order.deliveredAt?.getTime() ?? 0,
            driver: order.driverName ?? '',
            failureReason: order.failureReason,
            kind: f.kind as SheetKind,
            bytes: small.bytes,
            contentType: small.contentType,
            takenAt: centralStamp(f.createdAt),
        });
    }
    return out;
}

/**
 * The spreadsheet beside the document.
 *
 * Order id, status, time, courier, reason and sheet count. NOTHING ELSE:
 * no patient name, no address, no telephone number. It is the thing a
 * reader sorts and filters, and the reason it can be forwarded freely is
 * that there is nothing in it to protect.
 */
export function manifestCsv(orders: PodOrder[], sheetsPer: Map<number, number>): string {
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows: string[][] = [[
        'order', 'reference', 'status', 'completed_ct', 'driver', 'failure_reason', 'sheets', 'id_on_file',
    ]];
    for (const o of orders) {
        rows.push([
            String(o.id),
            o.reference,
            o.status,
            centralTime(o.deliveredAt),
            o.driverName ?? '',
            o.failureReason,
            String(sheetsPer.get(o.id) ?? 0),
            o.files.some((f) => f.kind === 'patient_id') ? 'yes' : 'no',
        ]);
    }
    return `${rows.map((r) => r.map(esc).join(',')).join('\r\n')}\r\n`;
}
