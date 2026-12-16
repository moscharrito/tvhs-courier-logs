/* Fetching a day's proofs and packing them into email-sized zips.
 *
 * THIS IS THE ONE PLACE BYTES PASS THROUGH THE SERVER. Everywhere else a
 * photograph goes browser-to-S3 and back on a signed URL, for the reasons
 * set out at the head of core/files/storage.ts. An email attachment cannot
 * be a signed URL -- it expires in five minutes and University Health open
 * these in their own time -- so the pictures are fetched here, held in
 * memory for the length of the send and dropped. Nothing is written to
 * disk, nothing is logged, and no filename or key is ever derived from a
 * patient's name.
 */

import archiver = require('archiver');
import { PassThrough } from 'node:stream';
import { MAX_PART_BYTES, type PodEmailDeps, type PodOrder } from './types';

export interface ZipPart {
    buffer: Buffer;
    orderIds: number[];
    fileCount: number;
    /** True when this part holds one order that did not fit on its own.
     *  Gmail will probably refuse it; the caller records that it tried. */
    oversize: boolean;
}

interface Fetched { name: string; data: Buffer }

/** A zip entry costs a local header, a central directory entry and the
 *  filename twice. A hundred bytes is generous and keeps the estimate on
 *  the safe side of the limit rather than the hopeful side. */
const ENTRY_OVERHEAD = 100;

type BuilderDeps = Pick<PodEmailDeps, 'presignGet' | 'renderPodPdf' | 'log'>;

export async function buildPodZips(
    deps: BuilderDeps,
    projectId: number,
    orders: PodOrder[],
    maxPartBytes = MAX_PART_BYTES,
): Promise<{ parts: ZipPart[]; missingPod: number[]; oversizeOrders: number[] }> {
    const parts: ZipPart[] = [];
    const missingPod: number[] = [];
    const oversizeOrders: number[] = [];
    let group: { orders: PodOrder[]; files: Fetched[]; bytes: number } = { orders: [], files: [], bytes: 0 };

    const flush = async (oversize = false) => {
        if (group.orders.length === 0) return;
        const buffer = await zipFiles(group.files, manifestCsv(group.orders));
        parts.push({ buffer, orderIds: group.orders.map((o) => o.id), fileCount: group.files.length, oversize });
        group = { orders: [], files: [], bytes: 0 };
    };

    for (const order of orders) {
        const files = await fetchOrderFiles(deps, projectId, order);
        if (files.length === 0) missingPod.push(order.id);
        const bytes = files.reduce((n, f) => n + f.data.length + ENTRY_OVERHEAD, 0);

        /* ── AN ORDER TOO BIG FOR ANY PART GETS ITS OWN, rather than ending
         * the send. The design this came from threw here, which meant one
         * pathological delivery -- six photographs off a phone that does not
         * compress them -- stopped a whole pharmacy's day from going out and
         * left dispatch with an exception instead of twenty-nine good PODs.
         *
         * It is sent on its own and flagged. Gmail will very likely refuse
         * it, the log row for that part records the refusal, and the screen
         * shows it: a part that failed for a nameable reason beats a send
         * that never happened. Splitting an order across two attachments
         * would be worse than either, because then neither zip is the proof
         * of anything. */
        if (bytes > maxPartBytes) {
            await flush();
            group.orders.push(order);
            group.files.push(...files);
            group.bytes = bytes;
            oversizeOrders.push(order.id);
            deps.log.warn({ orderId: order.id, bytes, maxPartBytes }, 'pod email: order exceeds one part');
            await flush(true);
            continue;
        }

        if (group.bytes + bytes > maxPartBytes) await flush();
        group.orders.push(order);
        group.files.push(...files);
        group.bytes += bytes;
    }
    await flush();
    return { parts, missingPod, oversizeOrders };
}

async function fetchOrderFiles(deps: BuilderDeps, projectId: number, order: PodOrder): Promise<Fetched[]> {
    const out: Fetched[] = [];
    const seen: Record<string, number> = {};
    for (const f of order.files) {
        const url = await deps.presignGet(f.key);
        const res = await fetch(url);
        /* A missing object is not a failed send. It is one order short of a
           photograph, which the manifest's file count and the caller's
           missing-POD check both already account for. */
        if (!res.ok) {
            deps.log.warn({ orderId: order.id, kind: f.kind, status: res.status }, 'pod file fetch failed');
            continue;
        }
        const n = (seen[f.kind] = (seen[f.kind] ?? 0) + 1);
        const suffix = n > 1 ? `_${n}` : '';
        /* ORDER NUMBER AND KIND, NEVER A NAME. The filename is the one part
           of this that a person reads before opening anything. */
        out.push({ name: `${order.id}_${f.kind}${suffix}.${f.ext}`, data: Buffer.from(await res.arrayBuffer()) });
    }
    if (deps.renderPodPdf) {
        try {
            out.push({ name: `${order.id}_pod.pdf`, data: await deps.renderPodPdf(projectId, order.id, { embedPhotos: true }) });
        } catch (e) {
            deps.log.warn({ orderId: order.id, err: String(e) }, 'pod pdf render failed');
        }
    }
    return out;
}

/* ── WHAT THE MANIFEST MAY SAY.
 *
 * Order number, status, the delivery time in Central, the driver, the
 * failure reason and a file count. No patient name, no address, no phone
 * number, no MRN: the attachment is a billing record, and the zip travels
 * by email.
 *
 * `failureReason` IS A REASON CODE on anything recorded since 15 December --
 * stop.ts builds it by joining the per-package codes, which come from a
 * fixed list. Rows older than that may hold whatever a driver typed, which
 * is why this is the one column here worth watching: if free text ever comes
 * back to that field, it is a patient name away from being a disclosure. */
export function manifestCsv(orders: PodOrder[]): string {
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows: string[][] = [['order', 'status', 'delivered_ct', 'driver', 'failure_reason', 'files']];
    for (const o of orders) {
        rows.push([
            String(o.id),
            o.status,
            o.deliveredAt ? o.deliveredAt.toLocaleString('en-US', { timeZone: 'America/Chicago' }) : '',
            o.driverName ?? '',
            o.failureReason,
            String(o.files.length),
        ]);
    }
    return `${rows.map((r) => r.map(esc).join(',')).join('\r\n')}\r\n`;
}

function zipFiles(files: Fetched[], manifest: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const sink = new PassThrough();
        sink.on('data', (c: Buffer) => chunks.push(c));
        sink.on('end', () => resolve(Buffer.concat(chunks)));
        sink.on('error', reject);
        /* Level 1. JPEGs are already compressed, so anything higher spends
           processor time on a server that is also serving the board, for a
           saving measured in single-digit kilobytes. */
        const zip = archiver('zip', { zlib: { level: 1 } });
        zip.on('error', reject);
        zip.pipe(sink);
        zip.append(manifest, { name: 'manifest.csv' });
        for (const f of files) zip.append(f.data, { name: f.name });
        zip.finalize().catch(reject);
    });
}
