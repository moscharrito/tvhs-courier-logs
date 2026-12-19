/* The real implementations behind PodEmailDeps: the database and the bucket,
 * wired to what this application already has.
 *
 * Everything the rest of the module needs is behind this file so the
 * document, the MIME and the refusals can be tested with stubs. Nothing here
 * makes a decision; it fetches. */

import type { Client } from '@libsql/client';
import type { FileStorage } from '../files/storage';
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
               this: the document is the evidence behind the invoice line, so
               the two have to select the same set or a month-end query
               finds proofs for deliveries it is not billing. See the status
               filter in modules/uh/invoices.ts.

               ── THIS QUERY HAD NEVER RUN, 18 December 2026.

               It named `o.reference` and `o.address_line2`, and the orders
               table has neither: the reference is `external_ref`, and there
               is no second address line (`reference` is a column on
               invoice_lines, which is where it was copied from). Every
               press of "Email PODs to UH" since the feature shipped failed
               here, in under ten seconds, before a single photograph was
               fetched -- and reported "Internal server error", because the
               generic handler hides any message at or above 500. Three
               rounds of guessing went by before #14 made the fault name
               itself and the first press afterwards read: no such column:
               o.reference.

               HOW 3,474 PASSING TESTS SAT ON TOP OF IT: this file was the
               one piece of the module with no test, by design -- "nothing
               here makes a decision; it fetches" -- and every service test
               handed in a stub `db`. SQL a stub answers is SQL that is never
               parsed. test/pod-email-deps.test.mjs now runs both statements
               against the real schema, which is the only check that can
               catch a column name. */
            const rs = await client.execute({
                sql: `SELECT o.id, o.status, o.recipient_name, o.external_ref AS reference, o.delivered_at,
                             o.failure_reason, o.address_line, o.city, o.zip,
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
                sql: `SELECT order_id, kind, s3_key, content_type, created_at FROM files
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
                list.push({
                    orderId, kind: String(f['kind']) as PodKind, key, ext,
                    contentType: String(f['content_type'] ?? ''),
                    createdAt: String(f['created_at'] ?? ''),
                });
                byOrder.set(orderId, list);
            }

            return rs.rows.map((r): PodOrder => {
                const id = Number(r['id']);
                const deliveredAt = r['delivered_at'] ? new Date(String(r['delivered_at'])) : null;
                return {
                    id,
                    status: String(r['status']) as 'delivered' | 'failed',
                    recipientName: String(r['recipient_name'] ?? ''),
                    /* Joined as modules/uh/pod.ts joins it, so the two
                       documents about one delivery cannot disagree about
                       where it went. pod.ts also reads an `address_line2`
                       that does not exist; through `SELECT o.*` that is an
                       undefined that filter(Boolean) drops, so it never
                       failed there and never will here either. */
                    deliveryAddress: [r['address_line'], r['city'], r['zip']]
                        .filter(Boolean).map(String).join(', '),
                    reference: String(r['reference'] ?? ''),
                    deliveredAt: deliveredAt && !Number.isNaN(deliveredAt.getTime()) ? deliveredAt : null,
                    driverName: String(r['driver_name'] ?? '') || null,
                    failureReason: String(r['failure_reason'] ?? ''),
                    files: byOrder.get(id) ?? [],
                };
            });
        },
    };
}
