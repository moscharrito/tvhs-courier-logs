/* The real implementations behind PodEmailDeps: the database, the bucket and
 * the POD renderer, wired to what this application already has.
 *
 * Everything the rest of the module needs is behind this file so the zip,
 * the MIME and the refusals can be tested with stubs. Nothing here makes a
 * decision; it fetches. */

import type { Client } from '@libsql/client';
import type { FileStorage } from '../files/storage';
import { loadPodData, renderPod } from '../../modules/uh/pod';
import { attachPhotos, hasProofPhoto } from '../../modules/uh/pod-photos';
import type { PodEmailDeps, PodFileRef, PodKind, PodOrder } from './types';

/** The kinds this module will presign and fetch. Deliberately not
 *  'signature' (a row of strokes, not an object) and not 'pod' (the
 *  document this module renders for itself). */
const FETCHABLE: readonly PodKind[] = [
    'courier_form', 'patient_id', 'stamped_receipt', 'doorstep', 'return_form', 'exception',
];

export interface PodEmailDepsOptions {
    client: Client;
    storage: FileStorage;
    sendMail: PodEmailDeps['sendMail'];
    log?: PodEmailDeps['log'] | undefined;
}

export function createPodEmailDeps(o: PodEmailDepsOptions): PodEmailDeps {
    const { client, storage } = o;

    /* A thin shim, not an ORM and not a second query layer. libSQL answers
       with `rows` already; this exists so the service can be handed a stub
       in a test without a database behind it. */
    const db: PodEmailDeps['db'] = {
        async query<T = Record<string, unknown>>(sql: string, args: unknown[] = []) {
            const rs = await client.execute({ sql, args: args as never[] });
            return { rows: rs.rows as unknown as T[] };
        },
    };

    return {
        db,
        sendMail: o.sendMail,
        log: o.log ?? {
            info: (obj, msg) => console.log(JSON.stringify({ msg, ...obj })),
            warn: (obj, msg) => console.warn(JSON.stringify({ msg, ...obj })),
        },

        async siteName(projectId, siteId) {
            const rs = await client.execute({
                sql: 'SELECT name FROM sites WHERE project_id = ? AND id = ?',
                args: [projectId, siteId],
            });
            const row = rs.rows[0];
            if (!row) throw new Error(`Site ${siteId} not found in project ${projectId}`);
            return String(row['name']);
        },

        /* The existing signer, not a second one. core/files/storage.ts
           enforces SSE-KMS through the signature and builds every key; this
           asks it for a five-minute GET and nothing more. A bucket that is
           not configured throws FilesUnavailableError from there, which is
           the behaviour every other caller already gets. */
        async presignGet(key) {
            return storage.presignDownload(key).url;
        },

        async loadPodOrders(projectId, siteId, serviceDate) {
            /* INVOICING COUNTS AN ORDER, delivered or failed, and so does
               this: the zip is the evidence behind the invoice line, so the
               two have to select the same set or a month-end query finds
               proofs for deliveries it is not billing. See the status filter
               in modules/uh/invoices.ts. */
            const rs = await client.execute({
                sql: `SELECT o.id, o.status, o.recipient_name, o.delivered_at, o.failure_reason,
                             COALESCE(u.name, o.assigned_to_username, '') AS driver_name
                        FROM orders o
                        LEFT JOIN users u ON u.username = o.assigned_to_username
                       WHERE o.project_id = ? AND o.site_id = ? AND o.service_date = ?
                         AND o.status IN ('delivered', 'failed')
                       ORDER BY o.id`,
                args: [projectId, siteId, serviceDate],
            });
            if (rs.rows.length === 0) return [];

            const ids = rs.rows.map((r) => Number(r['id']));
            const placeholders = ids.map(() => '?').join(',');
            const kinds = FETCHABLE.map(() => '?').join(',');
            const fs = await client.execute({
                sql: `SELECT order_id, kind, s3_key FROM files
                       WHERE project_id = ? AND status = 'stored'
                         AND order_id IN (${placeholders}) AND kind IN (${kinds})
                       ORDER BY order_id, id`,
                args: [projectId, ...ids, ...FETCHABLE],
            });

            const byOrder = new Map<number, PodFileRef[]>();
            for (const f of fs.rows) {
                const orderId = Number(f['order_id']);
                const key = String(f['s3_key']);
                /* The extension off the key, which the server built, not off
                   anything a client supplied. buildKey puts it last after a
                   dot and nowhere else. */
                const ext = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : 'bin';
                const list = byOrder.get(orderId) ?? [];
                list.push({ orderId, kind: String(f['kind']) as PodKind, key, ext });
                byOrder.set(orderId, list);
            }

            return rs.rows.map((r): PodOrder => {
                const id = Number(r['id']);
                const deliveredAt = r['delivered_at'] ? new Date(String(r['delivered_at'])) : null;
                return {
                    id,
                    status: String(r['status']) as 'delivered' | 'failed',
                    recipientName: String(r['recipient_name'] ?? ''),
                    deliveredAt: deliveredAt && !Number.isNaN(deliveredAt.getTime()) ? deliveredAt : null,
                    driverName: String(r['driver_name'] ?? '') || null,
                    failureReason: String(r['failure_reason'] ?? ''),
                    files: byOrder.get(id) ?? [],
                };
            });
        },

        /* ── THE SAME DOCUMENT THE pod.pdf ROUTE SERVES, assembled the same
         * way: the courier name map, hasProofPhoto, loadPodData, then
         * attachPhotos before renderPod.
         *
         * `embedPhotos` CHANGES NOTHING, because the photographs were never
         * links. pod.ts takes Buffers (PodData.photo.bytes) and has since it
         * was written -- "this module renders, it does not reach for a
         * bucket" is its own comment. The specification for this feature
         * assumed signed URLs in the PDF and asked for an embedding mode so
         * the document would outlive the five-minute expiry; the document
         * already did. The option is kept because the requirement is real
         * and this is where it would break: if pod.ts ever starts linking,
         * this is the caller that must not follow it.
         *
         * NOT CHANGED: the route at modules/uh/orders.ts. It builds the same
         * document and is untouched by any of this. */
        async renderPodPdf(projectId, orderId, opts) {
            if (!opts.embedPhotos) throw new Error('renderPodPdf: only embedPhotos is supported');

            const project = await client.execute({
                sql: 'SELECT timezone FROM projects WHERE id = ?',
                args: [projectId],
            });
            const timezone = String(project.rows[0]?.['timezone'] ?? 'America/Chicago');

            const users = await client.execute({ sql: 'SELECT username, name FROM users', args: [] });
            const names = new Map(users.rows.map((u) => [String(u['username']), String(u['name'])]));

            const hasPhoto = await hasProofPhoto(client, projectId, orderId);
            const data = await loadPodData(client, {
                projectId,
                orderId,
                timezone,
                hasPhoto,
                courierName: (username) => names.get(username) ?? username,
                photoAvailable: storage.available,
            });
            if (!data) throw new Error(`Order ${orderId} not found in project ${projectId}`);

            await attachPhotos(client, storage, projectId, orderId, data);
            return renderPod(data);
        },
    };
}
