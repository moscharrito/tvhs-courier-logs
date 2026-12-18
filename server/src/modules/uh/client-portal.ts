/* What University Health sees.
 *
 *   GET /api/projects/:pid/uh/client/summary   what today looks like
 *   GET /api/projects/:pid/uh/client/orders    their deliveries, today or a range
 *   GET /api/projects/:pid/uh/client/orders/:id   one delivery and its proof
 *
 * Scope 1.2.6 asks for a tracking method giving the time, the location, the
 * description and the quantity. This is that, and deliberately nothing more.
 *
 * SCOPED TO PHARMACIES, NOT TO THE PROJECT. A client viewer is a pharmacist at
 * one counter, not an administrator of the contract. Their membership names
 * the sites they may see, and a viewer with no sites named sees nothing at all
 * and is told why. Defaulting an unscoped viewer to "everything" would mean a
 * mistake in a settings form silently hands one pharmacy the other eight
 * pharmacies' patients.
 *
 * NO COURIER PERSONAL DATA BEYOND A FIRST NAME. UH needs to know a person
 * carried it and who to ask about it; they do not need our staff's surnames,
 * usernames, phone numbers or positions. A courier is entitled to work without
 * their employer's client being handed their movements, and the ordinary way
 * that leaks is a field nobody thought about.
 *
 * NO MONEY. What a delivery cost is an invoicing question (Scope 1.2.11,
 * ticket 3.4) and belongs in an invoice that someone has checked, not in a
 * tracking screen where a pharmacist could quote a number at us that we never
 * meant as a bill.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { shrinkStatus } from '../../core/images/shrink';
import ExcelJS from 'exceljs';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { todayIn } from '../../core/dates';
import { resolveSettings } from '../../core/projects/settings';
import { searchFragment, CLIENT_SEARCH_COLUMNS } from './search';
import { mayReset, oversees } from './portal-capability';
import { presentHandling, handlingFlags } from './handling';
import { evaluateSla, type OrderStatus } from './lifecycle';
import { loadPodData, podFilename, renderPod } from './pod';
import {
    buildSheetBook, type BookOrder, type SheetKind, type SheetSource,
} from '../../core/podEmail/sheetBook';
import { etaFor, etasFor } from './eta';
import { scopedReport, GROUPINGS, type Grouping } from './reports';
import { ZipWriter, zipSafeName } from '../../core/zip/writer';
import type { FileStorage } from '../../core/files/storage';
import {
    PROOF_KINDS, ID_KIND, storedPhoto, hasProofPhoto, attachPhotos, returnPhoto, returnFormStatus,
    attemptPhoto, attemptPhotoStatus,
} from './pod-photos';

type Handler = (req: Request, res: Response) => Promise<void>;

/** Send a generated document. Inline rather than as an attachment: a
 *  pharmacist checking one delivery wants to look at it, not collect a
 *  downloads folder full of patient names. */
export function sendPdf(res: Response, pdf: Buffer, filename: string): void {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    /* Never cached by a proxy or a browser: this is PHI, and a shared machine
       at a pharmacy counter is exactly where a cached copy would be found. */
    res.setHeader('Cache-Control', 'no-store, private');
    res.end(pdf);
}
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

/** Longest window a client may ask for in one request. A year of a nine
 *  pharmacy contract is 95,000 rows, and nobody reads that in a browser. */
const MAX_RANGE_DAYS = 92;

/* ───────────────────────────────────────────── how many rows a list may be
 *
 * TWO NUMBERS, BECAUSE "THE FIRST PAGE" AND "ALL OF IT" ARE DIFFERENT ASKS.
 *
 * `DEFAULT_ROWS` is what a request that says nothing gets. It is small on
 * purpose: a pharmacist opening their counter wants today, and a counter's
 * day is forty deliveries.
 *
 * `MAX_ROWS` is the ceiling on an explicit `limit`, and it exists because
 * the contract manager is not a pharmacist. He oversees nine pharmacies and
 * reconciles invoices across a month, which is eight thousand deliveries,
 * and until 12 November 2026 the list simply stopped at five hundred of them
 * with "narrow the dates to see the rest" -- advice that does not help
 * somebody whose question IS the month. He could not see his own contract.
 *
 * So the screen may now ask for the lot, and the figure beside the list says
 * how many there are rather than only that there were more. What it cannot
 * do is ask for a quarter of a million: a browser given that renders nothing
 * and the reader concludes the portal is broken, which is where we started.
 * Ten thousand is a month of all nine counters with room over, it is 7 MB of
 * JSON, and it is past anything either party has asked a screen for.
 */
const DEFAULT_ROWS = 500;
const MAX_ROWS = 10_000;

/* ─────────────────────────────────────────────────── what "still out" means
 *
 * Everything that has not reached an outcome. Delivered, failed and cancelled
 * are outcomes; the other four are medication a pharmacy has handed over and
 * has not been told the end of.
 *
 * THE FIGURES AT THE TOP OF THE PAGE DID NOT ADD UP TO THE TOTAL, and the
 * missing one was CANCELLED. The page showed sent to us, still out, delivered
 * and not delivered; a cancelled order is in the total and was in none of the
 * other three, so on any day something was cancelled a pharmacist adding the
 * figures up got less than the total and no way to see where the difference
 * went. Cancelled is now its own figure.
 *
 * PENDING is in this list for completeness rather than because it occurs. It
 * is the column default and a real member of ORDER_STATUSES, and every insert
 * path in this module sets 'ready' explicitly, so nothing is in it today.
 * Leaving it out would mean a future import or a backfill that does take the
 * default quietly falls out of the arithmetic, which is the shape of the bug
 * above rather than a new one.
 *
 * It is one list, used by the count and by the filter behind it, because the
 * number and the rows it drills into have to be the same question. It also
 * matches stillOpen in reports.ts, so the figure on the performance page and
 * the figure on this one agree.
 */
const OPEN_STATUSES = ['pending', 'ready', 'assigned', 'picked_up'] as const;

/** The filter value that stands for all of them. Not a status, deliberately:
 *  a client asking for one real status still gets exactly that one. */
const OPEN_FILTER = 'open';

/**
 * A courier's first name, and nothing else.
 *
 * Splitting on the first space is crude, and for a name like "Mary Anne Smith"
 * it gives "Mary". That is the right failure: it can only ever return less
 * than the whole name, never more.
 */
export function courierFirstName(fullName: string | null | undefined, fallback = ''): string {
    const name = String(fullName ?? '').trim();
    if (name === '') return fallback;
    return name.split(/\s+/)[0] ?? fallback;
}

export interface ClientScope {
    /** Site ids this viewer may see. Empty means nothing, never everything. */
    siteIds: number[];
    /** True for staff, who see the whole project through this endpoint too. */
    wholeProject: boolean;
}

/**
 * What this caller is allowed to look at.
 *
 * Staff get the whole project, because they already see it everywhere else and
 * a portal they cannot check is a portal nobody trusts. A client viewer gets
 * exactly the sites their membership names.
 */
export function scopeFor(role: string | undefined, membershipSettings: Record<string, unknown>): ClientScope {
    if (role && ['admin', 'ops_manager', 'dispatcher'].includes(role)) {
        return { siteIds: [], wholeProject: true };
    }
    const raw = membershipSettings['siteIds'];
    const siteIds = Array.isArray(raw)
        ? raw.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
        : [];
    return { siteIds: [...new Set(siteIds)], wholeProject: false };
}

interface OrderRow {
    id: number; site_id: number; external_ref: string; service_type: string;
    recipient_name: string; address_line: string; address_line2: string; city: string; zip: string;
    status: string; received_at: string; due_at: string | null; pickup_at: string | null;
    arrived_at: string | null; delivered_at: string | null; returned_at: string | null;
    received_by: string; no_signature_reason: string; failure_reason: string;
    /* How the pharmacy handed it over (drizzle/0051). */
    signature_required: number; signature_rule: string; authorised_signers: string;
    refrigerated: number; controlled: number; id_required: number;
    assigned_to_username: string | null; service_date: string;
    /** The delivery this one is a second go at, if it is one (drizzle/0036). */
    reattempt_of_order_id: number | null;
    /** Null is out of area. */
    zone: number | null;
}

/** One delivery, as the pharmacy that sent it should see it. */
function present(o: OrderRow, siteName: string, courierName: string, courierPhone: string) {
    return {
        id: Number(o.id),
        reference: o.external_ref,
        serviceType: o.service_type,
        serviceDate: o.service_date,
        pharmacy: siteName,
        /* ON THE SCREEN AS WELL AS IN THE EXPORT, from 6 October 2026.
         *
         * I left this off `present` when the export was built, reasoning that
         * a zone is a contract term rather than something a pharmacist reads
         * off a row. University Health asked for it on the list: a zone is
         * how they think about where a delivery is going and how long it
         * ought to take, which makes it operational rather than commercial.
         * Null is out of area, which is the value that actually matters to
         * somebody scanning: it means nobody has agreed a price for it. */
        zone: o.zone === null ? null : Number(o.zone),
        recipientName: o.recipient_name,
        address: [o.address_line, o.address_line2].filter(Boolean).join(', '),
        city: o.city,
        zip: o.zip,
        status: o.status,
        /* The five timestamps Scope 1.2.6 and 1.2.8 ask about. */
        receivedAt: o.received_at,
        dueAt: o.due_at,
        pickedUpAt: o.pickup_at,
        arrivedAt: o.arrived_at,
        deliveredAt: o.delivered_at,
        returnedAt: o.returned_at,
        receivedBy: o.received_by,
        noSignatureReason: o.no_signature_reason,
        failureReason: o.failure_reason,
        /* How THEY handed it over, read back to them (drizzle/0051).
        
           A pharmacy checking a delivery is checking their own instruction
           was followed: they stamped it ID Required, they marked it fridge,
           they said Medicare. Showing the rule beside the outcome is what
           makes the row answer "did you do what we asked" rather than only
           "did it arrive". Through the shared presenter so this says the
           same thing as the courier's screen and the proof of delivery. */
        ...presentHandling(o),
        handlingFlags: handlingFlags(presentHandling(o)),
        /* A first name. See the header. */
        courier: courierName,
        /* And a number to ring them on, for a courier and nobody else.
           Empty is the normal case for an order nobody is carrying yet. */
        courierPhone,
        sla: evaluateSla({
            status: o.status as OrderStatus,
            dueAt: o.due_at ? new Date(o.due_at) : null,
            arrivedAt: o.arrived_at ? new Date(o.arrived_at) : null,
            deliveredAt: o.delivered_at ? new Date(o.delivered_at) : null,
        }),
    };
}

/* ──────────────────────────────────────────────────────── the spreadsheet
 *
 * ONE BUILDER, TWO ROUTES. The plain export hands this workbook over on its
 * own; the bundle below puts the same workbook in a zip beside the proof of
 * every delivery in it. They were briefly two copies of the same column list
 * and the second one was already missing the zone column, which is how the
 * proof-of-delivery lookup drifted for a fortnight in this same module.
 *
 * `proof` is the only difference between them: in a bundle each row names the
 * document that proves it, so a reconciliation can go from a line on an
 * invoice to the signature behind it without anybody searching a folder.
 */
interface WorkbookInput {
    timezone: string;
    sites: Array<{ id: number; code: string; name: string }>;
    from: string;
    to: string;
    rows: Array<OrderRow & { site_name: string }>;
    names: Map<string, PortalPerson>;
    /** Where this delivery's proof sits in the bundle, or why there is none.
     *  Null when the spreadsheet travels alone and the column is left off. */
    proof: ((row: OrderRow & { site_name: string }) => string) | null;
}

/**
 * How one person reads to a client: what they are called, and -- for a
 * courier, and only a courier -- a number to ring them on. See
 * displayNames() in the router for why the asymmetry is deliberate.
 */
export interface PortalPerson { label: string; phone: string }

function buildWorkbook(input: WorkbookInput): ExcelJS.Workbook {
    const { timezone, sites, from, to, rows, names, proof } = input;
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Izy Global Services LLC';
    wb.created = new Date();

    const sheet = wb.addWorksheet('Deliveries');
    sheet.columns = [
        { header: 'Service date', key: 'serviceDate', width: 13 },
        { header: 'Pharmacy', key: 'pharmacy', width: 26 },
        { header: 'Zone', key: 'zone', width: 7 },
        { header: 'Reference', key: 'reference', width: 16 },
        { header: 'Service', key: 'serviceType', width: 10 },
        { header: 'Patient', key: 'patient', width: 24 },
        { header: 'Address', key: 'address', width: 34 },
        { header: 'City', key: 'city', width: 16 },
        { header: 'ZIP', key: 'zip', width: 8 },
        { header: 'Status', key: 'status', width: 14 },
        { header: 'Not delivered because', key: 'failureReason', width: 22 },
        { header: 'On time', key: 'onTime', width: 9 },
        { header: 'Requested', key: 'receivedAt', width: 22 },
        { header: 'Due', key: 'dueAt', width: 22 },
        { header: 'Collected', key: 'pickedUpAt', width: 22 },
        { header: 'Arrived', key: 'arrivedAt', width: 22 },
        { header: 'Delivered', key: 'deliveredAt', width: 22 },
        { header: 'Returned', key: 'returnedAt', width: 22 },
        { header: 'Received by', key: 'receivedBy', width: 22 },
        { header: 'No signature because', key: 'noSignatureReason', width: 22 },
        { header: 'Courier', key: 'courier', width: 14 },
        /* Last, and only in a bundle. A column of empty cells in the plain
           export would read as a missing document rather than as a column
           that does not apply to a spreadsheet with nothing beside it. */
        ...(proof === null ? [] : [{ header: 'Proof of delivery', key: 'proof', width: 54 }]),
    ];
    sheet.getRow(1).font = { bold: true };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];

    for (const r of rows) {
        const view = present(r, r.site_name, names.get(r.assigned_to_username ?? '')?.label ?? '',
            names.get(r.assigned_to_username ?? '')?.phone ?? '');
        sheet.addRow({
            serviceDate: view.serviceDate,
            pharmacy: view.pharmacy,
            /* The words, not a blank. A spreadsheet column that is
               empty for an out-of-area delivery reads as missing data;
               "out of area" is the fact. */
            zone: view.zone === null ? 'out of area' : view.zone,
            reference: view.reference,
            serviceType: view.serviceType,
            patient: view.recipientName,
            address: view.address,
            city: view.city,
            zip: view.zip,
            status: view.status,
            failureReason: (view.failureReason ?? '').replace(/_/g, ' '),
            /* Blank, not "no", while a delivery is still open. A column
               of "no" against work in progress reads as failure. */
            onTime: view.sla.onTime === null ? '' : view.sla.onTime ? 'yes' : 'no',
            receivedAt: view.receivedAt ?? '',
            dueAt: view.dueAt ?? '',
            pickedUpAt: view.pickedUpAt ?? '',
            arrivedAt: view.arrivedAt ?? '',
            deliveredAt: view.deliveredAt ?? '',
            returnedAt: view.returnedAt ?? '',
            receivedBy: view.receivedBy ?? '',
            noSignatureReason: view.noSignatureReason ?? '',
            courier: view.courier,
            ...(proof === null ? {} : { proof: proof(r) }),
        });
    }

    /* What this file is, on the file itself. A spreadsheet outlives the
       conversation that produced it, and somebody opening it in six
       months should be able to tell what range it covers, which
       pharmacies, and whose clock the times are on. */
    const about = wb.addWorksheet('About');
    about.columns = [{ width: 26 }, { width: 76 }];
    about.addRow(['University Health Pharmacy Courier']).font = { bold: true, size: 14 };
    about.addRow(['Service dates', `${from} to ${to}`]);
    about.addRow(['Pharmacies', sites.length === 0 ? 'none on this account' : sites.map((x) => x.name).join(', ')]);
    about.addRow(['Deliveries', rows.length]);
    about.addRow(['Times', `${timezone}. Timestamps are ISO 8601 with a zone offset.`]);
    about.addRow(['Produced', new Date().toISOString()]);
    about.addRow(['By', 'Izy Global Services LLC']);
    if (proof !== null) {
        about.addRow([]);
        about.addRow([
            'Proof of delivery',
            'Each row names its own document in the last column. The documents are in this '
            + 'archive, in a folder per pharmacy. A delivery still in progress has no proof '
            + 'yet and the column says so rather than pointing at nothing.',
        ]);
    }
    about.addRow([]);
    about.addRow([
        'Contains patient data',
        'Patient names and delivery addresses are in the Deliveries sheet. Handle and store this '
        + 'file as you would any other record of your patients.',
    ]).font = { bold: true };

    return wb;
}

/* PROOF_KINDS and ID_KIND now live in pod-photos.ts, with the lookup that
 * uses them. Identification stays apart from the proof kinds and served by its
 * own route, so that reading a government ID is a distinct, separately audited
 * act rather than something that happens because somebody opened a delivery.
 *
 * They moved because the administrator's copy of this same document needs the
 * identical lookup and had its own, which said no photograph existed. */

export function createClientPortalRouter(
    { client, storage }: { client: Client; storage: FileStorage },
): Router {
    const router = Router({ mergeParams: true });
    /* Staff are allowed in so they can see exactly what the client sees. A
     * courier is not: they have no business reading a whole pharmacy's day. */
    const viewer = requireProjectRole('admin', 'pharmacy');

    /**
     * One delivery, if this viewer is entitled to it.
     *
     * NOT FOUND, NEVER FORBIDDEN, when it belongs to another pharmacy. A 403
     * would confirm the delivery exists, and that is itself something this
     * viewer is not entitled to know.
     *
     * Extracted when the photo route became the third place needing exactly
     * this check. A scope test written out three times is a scope test that
     * eventually differs in one of them.
     */
    async function orderInScope(req: Request, id: number) {
        if (!Number.isInteger(id) || id <= 0) return null;
        const { scope, sites } = await scopedSites(req);
        const rs = await client.execute({
            sql: `SELECT o.*, s.name AS site_name FROM orders o JOIN sites s ON s.id = o.site_id
                  WHERE o.project_id = ? AND o.id = ?`,
            args: [req.project!.id, id],
        });
        const order = rs.rows[0] as unknown as (OrderRow & { site_name: string }) | undefined;
        if (!order) return null;
        if (!scope.wholeProject && !sites.some((s) => s.id === Number(order.site_id))) return null;
        return order;
    }

    /** Sites the caller may see, with their names, ordered for display. */
    async function scopedSites(req: Request) {
        const scope = scopeFor(req.membership?.role, req.membership?.settings ?? {});
        const rs = await client.execute(
            scope.wholeProject
                ? { sql: 'SELECT id, code, name FROM sites WHERE project_id = ? ORDER BY name', args: [req.project!.id] }
                : scope.siteIds.length === 0
                    ? { sql: 'SELECT id, code, name FROM sites WHERE 1 = 0', args: [] }
                    : {
                        sql: `SELECT id, code, name FROM sites WHERE project_id = ? AND id IN (${scope.siteIds.map(() => '?').join(',')}) ORDER BY name`,
                        args: [req.project!.id, ...scope.siteIds],
                    },
        );
        return {
            scope,
            sites: rs.rows.map((r) => ({ id: Number(r['id']), code: String(r['code']), name: String(r['name']) })),
        };
    }

    /**
     * The doorstep photograph for one delivery, if there is one.
     *
     * `kind = 'doorstep'` and `status = 'stored'` together: a pending row is
     * an upload that was started and never finished, and offering the client
     * a link to it would produce a broken image and a support call.
     *
     * Newest wins. A courier who photographed twice did so because the first
     * one was no good.
     */
    async function storedDoorstepPhoto(projectId: number, orderId: number, kinds: readonly string[] = PROOF_KINDS) {
        /* THE SIGNED FORM COUNTS, NOT ONLY A DOORSTEP PICTURE.
         *
         * This looked for kind = 'doorstep' alone, which was right until
         * University Health moved the signature onto their own paper form.
         * After that a courier could photograph the form, the upload would
         * succeed, and the pharmacy would be told no photograph existed. The
         * proof of the handover would have been invisible to the only people
         * who need it.
         *
         * The query is in pod-photos.ts now, because the administrator's copy
         * of this document needs the same one and had a different answer. */
        return storedPhoto(client, projectId, orderId, kinds);
    }

    /**
     * Which delivery this one follows, and which one followed it.
     *
     * Both directions because the question arrives from either end: a
     * pharmacist looking at the failure wants to know whether anybody went
     * back, and one looking at the second attempt wants to know why there is
     * a second attempt. Ids only. The other attempt is in the same portal,
     * scoped the same way, so nothing here widens what they can see.
     */
    async function reattemptLinks(projectId: number, id: number, order: OrderRow) {
        const after = await client.execute({
            sql: 'SELECT id, status FROM orders WHERE project_id = ? AND reattempt_of_order_id = ? ORDER BY id',
            args: [projectId, id],
        });
        return {
            /** The delivery this one is a second go at, if it is one. */
            of: order.reattempt_of_order_id === null || order.reattempt_of_order_id === undefined
                ? null
                : Number(order.reattempt_of_order_id),
            /** Attempts made after this one. More than one is a third go. */
            attempts: after.rows.map((r) => ({ id: Number(r['id']), status: String(r['status']) })),
        };
    }

    /* The return form's three states live in pod-photos.ts, because our own
       copy of this delivery shows the same thing and the two must not learn
       about a photograph separately. See returnFormStatus. */
    const returnFormFor = (projectId: number, orderId: number, returnedAt: string | null) =>
        returnFormStatus(client, storage, projectId, orderId, returnedAt);

    /** What to tell the client about the photograph, asked rather than assumed. */
    async function photoFor(projectId: number, orderId: number) {
        const found = await storedDoorstepPhoto(projectId, orderId);
        if (!found) return { available: false, reason: '' };
        if (!storage.available) {
            return {
                available: false,
                reason: 'A photograph was taken at the door. File storage is not configured on this server, so it cannot be shown.',
            };
        }
        return { available: true, reason: '' };
    }

    /**
     * How each person in these rows is named to the client, and how to
     * reach them.
     *
     * A courier becomes their first name. Anybody else becomes "Dispatch":
     * when a dispatcher records an event because a courier's phone died, the
     * client's question is still "who handled my medication", and the answer
     * is our office, not a named employee of ours. Our staff's names are not
     * the client's business at all.
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE NUMBER GOES TO COURIERS ONLY, and the asymmetry is the point.
     *
     * A pharmacist with a question about a delivery in progress needs the
     * person holding it, and was being given a first name and nothing else
     * -- so the call went to our office, who looked up the number and read
     * it out. That is a telephone game with a patient's medication in the
     * middle of it.
     *
     * Everybody who is not a courier is already "Dispatch" here rather than
     * a person, and giving a number to a label that is not a person would
     * be publishing one of our staff's personal telephones to a client
     * under a name that is not theirs. They get '' and the client rings the
     * office, which is what "Dispatch" means.
     */
    async function displayNames(projectId: number, usernames: Array<string | null>): Promise<Map<string, PortalPerson>> {
        const wanted = [...new Set(usernames.filter((u): u is string => typeof u === 'string' && u !== ''))];
        if (wanted.length === 0) return new Map();
        const rs = await client.execute({
            sql: `SELECT u.username, u.name, u.phone, m.role FROM users u
                  LEFT JOIN memberships m ON m.user_id = u.id AND m.project_id = ?
                  WHERE u.username IN (${wanted.map(() => '?').join(',')})`,
            args: [projectId, ...wanted],
        });
        const out = new Map<string, PortalPerson>();
        for (const r of rs.rows) {
            const courier = String(r['role']) === 'courier';
            out.set(String(r['username']), {
                label: courier ? courierFirstName(String(r['name'])) : 'Dispatch',
                phone: courier ? String(r['phone'] ?? '').trim() : '',
            });
        }
        return out;
    }

    /** The scope, said out loud, so a viewer with none is not left guessing. */
    /* ── WHAT TO CALL A FILE SOMEBODY DOWNLOADS, asked for on 18
     *    December 2026 after a real export was opened.
     *
     * The bundle named the pharmacy on the FOLDER and the date on the
     * file -- `University Hospital Discharge Pharmacy/2026-12-17-proofs.pdf`
     * -- and the spreadsheet beside it named neither. The moment anything
     * is extracted, or dragged out of the archive, or attached to a reply,
     * the folder is gone and the file says only that it is some proofs
     * from some date. These are matched by hand against paper waybills on
     * a desk; a name that only works in place is not a name.
     *
     * THE PHARMACY ONLY WHEN THERE IS EXACTLY ONE. A range across three
     * counters labelled with the first of them would be worse than no
     * label, because it reads as true. */
    const onePharmacy = (rows: Array<{ site_name?: unknown }>): string => {
        const named = new Set(rows.map((r) => String(r.site_name ?? '')).filter((n) => n !== ''));
        const only = [...named];
        return named.size === 1 && only[0] !== undefined ? zipSafeName(only[0]) : '';
    };
    /* "2026-12-17", not "2026-12-17-to-2026-12-17". A day asked for as one
       day should be named as one. */
    const span = (from: string, to: string): string => (from === to ? from : `${from} to ${to}`);
    const stem = (label: string, what: string, dates: string): string =>
        (label === '' ? `${what} ${dates}` : `${label} - ${what} ${dates}`);

    const scopeNote = (sites: Array<{ name: string }>, scope: ClientScope) =>
        scope.wholeProject || sites.length > 0
            ? []
            : ['No pharmacies are assigned to this account yet. Ask Izy dispatch to set them up.'];

    /* ------------------------------------------------------------- summary */

    router.get('/summary', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const serviceDate = typeof req.query['date'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['date'])
            ? req.query['date']
            : todayIn(project.timezone);

        const where = scope.wholeProject
            ? { sql: 'o.project_id = ?', args: [project.id] as InValue[] }
            : sites.length === 0
                ? { sql: '1 = 0', args: [] as InValue[] }
                : { sql: `o.project_id = ? AND o.site_id IN (${sites.map(() => '?').join(',')})`, args: [project.id, ...sites.map((s) => s.id)] };

        const rs = await client.execute({
            sql: `SELECT status, COUNT(*) AS n FROM orders o
                  WHERE ${where.sql} AND o.service_date = ? GROUP BY status`,
            args: [...where.args, serviceDate],
        });
        const byStatus: Record<string, number> = {};
        for (const r of rs.rows) byStatus[String(r['status'])] = Number(r['n']);
        const total = Object.values(byStatus).reduce((n, v) => n + v, 0);

        await req.audit('client.summary', 'order', serviceDate, { sites: sites.length, orders: total });

        res.json({
            serviceDate,
            timezone: project.timezone,
            pharmacies: sites,
            byStatus,
            total,
            /* See OPEN_STATUSES. The four figures on the page reconcile to
               the total now: outstanding + delivered + notDelivered +
               cancelled is every order there is. */
            outstanding: OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] ?? 0), 0),
            cancelled: byStatus['cancelled'] ?? 0,
            /* Whether this contract takes its lists through the portal. The
               screen reads this rather than deciding for itself, so the link
               and the endpoint behind it cannot disagree: the same setting
               refuses the upload in imports.ts. */
            canUploadList: resolveSettings(project.settings).listRelease.allowPortalUpload,
            /* Whether this account is the contract manager, which here means
               exactly one thing: it may set a new password for its own
               counters (portal-reset.ts). Read from the membership rather
               than guessed from the number of pharmacies, and reported so the
               screen and the endpoint cannot disagree -- a link to a page the
               server would refuse is worse than no link. */
            canResetPortalPasswords: mayReset(req.membership?.settings ?? {}),
            /* Whether this account oversees the contract rather than
               standing at a counter. It gates nothing -- see
               portal-capability.ts -- it only tells the screen whether the
               counter's own panels are this reader's. Reported rather than
               guessed from the number of pharmacies, for the reason written
               there: the guess is wrong the day a counter is given its
               neighbour's deliveries to watch. */
            overseesContract: oversees(req.membership?.settings ?? {}),
            delivered: byStatus['delivered'] ?? 0,
            notDelivered: byStatus['failed'] ?? 0,
            notes: scopeNote(sites, scope),
        });
    }));

    /* --------------------------------------------------------------- list */

    /* ───────────────────────────────────────── the deliveries, once
     *
     * The list and the export ask the same question and must get the same
     * answer. Two copies of this drifted once already in this codebase, in
     * the proof-of-delivery lookup, where a fixed bug stayed fixed in one
     * route and not the other for a fortnight.
     *
     * It returns null having already answered the request when the range,
     * the pharmacy or the scope is wrong, so neither caller has to repeat the
     * refusals and neither can forget one.
     *
     * `limit` differs on purpose: the list is a screen, and an export is a
     * file somebody keeps where truncating silently would be worse than
     * refusing outright.
     */
    async function gatherOrders(req: Request, res: Response, limit: number) {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const q = req.query as Record<string, string | undefined>;

        const today = todayIn(project.timezone);
        const isDate = (v: string | undefined) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        /* WHICHEVER END IS GIVEN ANCHORS THE OTHER. `from` used to fall back
           to today and `to` to `from`, so a To date on its own -- everything
           up to the tenth, with the From box left empty -- became from=today,
           to=the tenth: a range running backwards, refused, and the page
           renders that refusal as "Invalid request" with the filter boxes
           gone, so the only way back is the browser button. A box a person
           can fill on its own has to work on its own.

           /reports has anchored on `to` since it was written, which is why
           the same dates worked on one screen and not the other. The four
           cases are unchanged apart from the broken one: neither given is
           today, `from` alone is that day, `to` alone is now that day, and
           both given is the range. */
        const day = isDate(q['date']) ? q['date']! : undefined;
        const from = isDate(q['from']) ? q['from']! : day ?? (isDate(q['to']) ? q['to']! : today);
        const to = isDate(q['to']) ? q['to']! : day ?? from;
        if (to < from) {
            res.status(400).json({ error: 'Invalid request', details: ['to: is before from'] });
            return null;
        }
        const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
        if (days > MAX_RANGE_DAYS) {
            res.status(400).json({
                error: `That is ${days} days. Ask for ${MAX_RANGE_DAYS} or fewer at a time.`,
                code: 'client.rangeTooLong',
            });
            return null;
        }

        const filters: string[] = [];
        const args: InValue[] = [];
        if (scope.wholeProject) {
            filters.push('o.project_id = ?');
            args.push(project.id);
        } else if (sites.length === 0) {
            filters.push('1 = 0');
        } else {
            filters.push(`o.project_id = ? AND o.site_id IN (${sites.map(() => '?').join(',')})`);
            args.push(project.id, ...sites.map((s) => s.id));
        }
        filters.push('o.service_date >= ? AND o.service_date <= ?');
        args.push(from, to);

        if (q['siteId']) {
            const asked = Number(q['siteId']);
            if (!scope.wholeProject && !sites.some((s) => s.id === asked)) {
                res.status(403).json({ error: 'That pharmacy is not on this account' });
                return null;
            }
            filters.push('o.site_id = ?');
            args.push(asked);
        }
        /* "open" is the one value that is a group rather than a status, and it
           exists so the "still out" figure at the top of the page is a link.
           A count somebody cannot click is a count they ring us about. */
        if (q['status'] === OPEN_FILTER) {
            filters.push(`o.status IN (${OPEN_STATUSES.map(() => '?').join(',')})`);
            args.push(...OPEN_STATUSES);
        } else if (q['status']) {
            filters.push('o.status = ?');
            args.push(String(q['status']));
        }
        /* The performance page slices by service level, so that slice has to
           be able to drill into its own rows like every other one. */
        if (q['serviceType']) { filters.push('o.service_type = ?'); args.push(String(q['serviceType'])); }
        /* ── FRIDGE AND CONTROLLED, UNDERSTOOD HERE BECAUSE THE STAFF
           SCREEN'S PROOF BUNDLE COMES THROUGH THIS FUNCTION.

           Added 2 December 2026 beside the staff filter in modules/uh/
           orders.ts. The order screen's "Export with proof of delivery"
           button hands this route the filters that were on screen, so
           without this a dispatcher who narrowed to fridge items and asked
           for their proof would get a bundle of everything -- the file
           disagreeing with the list it was asked for from, which is worse
           than the button refusing.

           No new disclosure: a pharmacy already sees these two on their own
           rows as Fridge and Controlled pills, and this filters their own
           orders and nothing else. Same OR semantics as the staff side, and
           the same reason unknown names are dropped rather than passed. */
        if (q['handling']) {
            const columns: Record<string, string> = {
                refrigerated: 'o.refrigerated',
                controlled: 'o.controlled',
            };
            const wanted = [...new Set(String(q['handling']).split(',').map((v) => v.trim()))]
                .filter((v) => v in columns)
                .map((v) => columns[v]!);
            if (wanted.length > 0) filters.push(`(${wanted.map((c) => `${c} = 1`).join(' OR ')})`);
        }
        /* ── OUT OF AREA, FOR THE SAME REASON THE TWO ABOVE ARE HERE ────
         *
         * Added 3 December 2026 with the order screen's Out of zone box.
         * That screen's "Export with proof of delivery" button comes
         * through this function, so a filter it understands and this one
         * does not is a bundle of the whole day under a heading that says
         * thirty-nine deliveries.
         *
         * `o.zone IS NULL` is the same definition the staff list uses and
         * the same one the board's Zone dropdown sends. A numeric zone is
         * taken too, because the parameter already carries both there and
         * a route that honoured half of it would be the next surprise.
         *
         * No new disclosure: the zone is on a pharmacy's own rows and on
         * their invoice, and this filters their own orders. */
        if (q['zone'] === 'out_of_area') filters.push('o.zone IS NULL');
        else if (q['zone'] && /^\d+$/.test(String(q['zone']))) {
            filters.push('o.zone = ?');
            args.push(Number(q['zone']));
        }

        /* By reference only, never by patient name. A name in a query string
         * reaches browser history, proxies and referrer headers; the pharmacy
         * reference is what a caller reads out anyway. The staff-facing search
         * made the same choice for the same reason (ticket 1.7). */
        if (q['reference']) { filters.push('o.external_ref = ?'); args.push(String(q['reference'])); }

        /* The one box, the same one the staff list has, minus our couriers'
           usernames: a client sees a courier's first name and has no business
           searching our roster. Patient names are absent here for the reason
           written above, and modules/uh/search.ts holds the allow list so
           there is one place to argue with. */
        if (q['q']) {
            const search = searchFragment(q['q'], CLIENT_SEARCH_COLUMNS);
            /* Nothing rather than everything when a term matches no column:
               a search that quietly became "all of it" is how somebody reads
               a list they believe was filtered. */
            if (search) { filters.push(search.sql); args.push(...search.args); }
            else filters.push('1 = 0');
        }

        const rs = await client.execute({
            sql: `SELECT o.*, s.name AS site_name FROM orders o
                  JOIN sites s ON s.id = o.site_id
                  WHERE ${filters.join(' AND ')}
                  ORDER BY o.service_date DESC, o.due_at IS NULL, o.due_at, o.id
                  LIMIT ?`,
            args: [...args, limit],
        });
        const rows = rs.rows as unknown as Array<OrderRow & { site_name: string }>;
        const names = await displayNames(project.id, rows.map((r) => r.assigned_to_username));

        /* HOW MANY THERE ACTUALLY ARE, asked only when it is not already
           known. A list that came back short of its own limit is the whole
           answer and counting it again would be a second round trip to learn
           something we are holding.

           It matters when the list IS cut short. "Showing the first 500.
           Narrow the dates to see the rest" tells a reader that something is
           missing and not how much, so the only way to find out was to keep
           halving the range -- and a reader who stops halving too early
           reconciles an invoice against a list they believe is complete. */
        const truncated = rows.length === limit;
        const total = truncated
            ? Number(
                (await client.execute({
                    sql: `SELECT COUNT(*) AS n FROM orders o
                          JOIN sites s ON s.id = o.site_id
                          WHERE ${filters.join(' AND ')}`,
                    args,
                })).rows[0]?.['n'] ?? rows.length,
            )
            : rows.length;

        return { project, scope, sites, q, from, to, rows, names, truncated, total };
    }

    /** The row ceiling this request asked for, within what a browser can
     *  take. See DEFAULT_ROWS: absent means the first page. */
    function askedLimit(req: Request): number {
        const raw = (req.query as Record<string, string | undefined>)['limit'];
        if (raw === undefined || raw === '') return DEFAULT_ROWS;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1) return DEFAULT_ROWS;
        return Math.min(Math.floor(n), MAX_ROWS);
    }

    router.get('/orders', viewer, wrap(async (req, res) => {
        const got = await gatherOrders(req, res, askedLimit(req));
        if (!got) return;
        const { project, scope, sites, q, from, to, rows, names, truncated, total } = got;

        await req.audit('client.list', 'order', null, {
            from, to, rows: rows.length, total, sites: sites.length,
            filters: Object.keys(q).filter((k) => ['status', 'siteId', 'reference'].includes(k)),
        });

        /* ───────────────────────── how far away each one is, on the list
         *
         * This was computed for a single delivery and nowhere else, which
         * made "track their own deliveries in real time" a thing you could
         * only do one delivery at a time: a pharmacy watching a dozen had to
         * open each in turn to find out which was next. The estimate was
         * already being worked out and then shown to nobody, because the
         * screen never read it either.
         *
         * Not in the export. A spreadsheet is opened tomorrow and a queue
         * position is true for about ten minutes; a stale ETA in a file
         * somebody keeps is worse than no column.
         *
         * Three queries for the whole page, not three per row. See etasFor.
         */
        const etas = await etasFor(client, project.id, rows.map((r) => ({
            projectId: project.id, orderId: Number(r.id), status: r.status,
            arrivedAt: r.arrived_at, pickupAt: r.pickup_at,
        })));

        res.json({
            from,
            to,
            pharmacies: sites,
            orders: rows.map((r) => ({
                ...present(r, r.site_name, names.get(r.assigned_to_username ?? '')?.label ?? '',
            names.get(r.assigned_to_username ?? '')?.phone ?? ''),
                eta: etas.get(Number(r.id)) ?? null,
            })),
            truncated,
            /* What the range holds, whether or not it all came back, so the
               screen can offer "show all 7,812" instead of "narrow the
               dates". */
            total,
            /* And the ceiling that produced it, so a screen asking for
               everything can tell "all of it" from "all we will serve": a
               range holding more than MAX_ROWS is still truncated, and
               saying so is the difference between a limit and a silence. */
            limit: askedLimit(req),
            maxRows: MAX_ROWS,
            notes: scopeNote(sites, scope),
        });
    }));

    /* ────────────────────────────────────────────────────── the export
     *
     * Karthik Munnam's people keep their own records, and until this the only
     * way to get the deliveries out of here was to read a screen and retype
     * it. That is the manual process this ends, and a retyped record is a
     * second source of truth that disagrees with the first inside a week.
     *
     * EXACTLY WHAT THE SCREEN IS SHOWING. Same query, same filters, same
     * scope, through gatherOrders. An export that quietly covered a different
     * range or a different set of pharmacies than the list above it would be
     * worse than no export, because nobody would check.
     *
     * IT CARRIES PATIENT NAMES AND ADDRESSES. A decision taken on 6 October
     * 2026, not a default. University Health are the covered entity and this
     * is their own patients' data going back to them, which is the ordinary
     * and lawful direction for it to travel. It is still PHI leaving this
     * system as a file we no longer control, so:
     *
     *   the audit row records who, when, which range, and HOW MANY ROWS, so
     *   there is a record of every copy ever taken;
     *
     *   the scope comes from the caller's membership and never from the
     *   query, so a pharmacist at one counter exports one counter;
     *
     *   nothing caches it.
     *
     * IT REFUSES RATHER THAN TRUNCATES. The list stops at 500 rows because a
     * screen nobody scrolls past is harmless. A spreadsheet that silently
     * stopped at 500 of 1,400 deliveries is a record somebody files and later
     * relies on, so this asks for a narrower range instead.
     */
    const EXPORT_MAX_ROWS = 20_000;

    router.get('/orders.xlsx', viewer, wrap(async (req, res) => {
        const got = await gatherOrders(req, res, EXPORT_MAX_ROWS + 1);
        if (!got) return;
        const { project, sites, from, to, rows, names } = got;

        if (rows.length > EXPORT_MAX_ROWS) {
            refuse(req, res, {
                error: `That is more than ${EXPORT_MAX_ROWS.toLocaleString()} deliveries. `
                    + 'Ask for a narrower range, so the file you keep is the whole of what you asked for.',
                code: 'client.exportTooLarge',
            });
            return;
        }

        const wb = buildWorkbook({
            timezone: project.timezone, sites, from, to, rows, names, proof: null,
        });


        /* Before the bytes, so a copy that was taken is recorded even if the
           download is interrupted. The count is the point: this is the record
           of how much patient data left this system, and when. */
        await req.audit('client.export', 'order', `${from}..${to}`, {
            rows: rows.length,
            sites: sites.length,
            containedPatientData: true,
        });

        const buffer = Buffer.from(await wb.xlsx.writeBuffer());
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Length', String(buffer.length));
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${stem(onePharmacy(rows), 'deliveries', span(from, to))}.xlsx"`,
        );
        /* Patient names and addresses: no proxy and no shared browser keeps a
           copy of this. */
        res.setHeader('Cache-Control', 'no-store, private');
        res.end(buffer);
    }));

    /* ──────────────────────────────────── the spreadsheet AND every proof
     *
     * THE MANUAL PROCESS THIS ENDS.
     *
     * The export above gives University Health's billing staff the rows.
     * Checking those rows against the proof behind them meant opening each
     * delivery in turn and downloading its document one at a time: a week of
     * one pharmacy is two hundred deliveries, so reconciling a week was two
     * hundred clicks, and reconciling a month across nine counters was not
     * something anybody was ever going to finish. They asked for it in bulk
     * on 12 November 2026 and they were right to.
     *
     * ONE ZIP: the same spreadsheet the export produces, and beside it the
     * proof of every delivery in it, in a folder per pharmacy. The
     * spreadsheet's last column names each row's own document, so the path
     * from an invoice line to the signature behind it is a column rather
     * than a search.
     *
     * A DOCUMENT FOR EVERY DELIVERY THAT REACHED AN OUTCOME, and none for one
     * still in the air. A proof of delivery for a delivery that has not
     * happened is a page saying nothing happened, and a folder full of those
     * teaches a reader that the documents are not worth opening.
     *
     * SCOPED AND COUNTED EXACTLY LIKE THE EXPORT. Same gatherOrders, so the
     * bundle covers what the screen covers; the audit row records how many
     * rows AND how many documents, because this is the largest quantity of
     * patient data that leaves this system in one act and the trail should
     * say so in those terms.
     *
     * IT STREAMS. See core/zip/writer.ts: several hundred documents is a few
     * hundred megabytes and two minutes of work, and a server that buffers
     * that is a server that falls over on a Tuesday afternoon. The cost of
     * streaming is that the ceiling has to be enforced BEFORE the first byte,
     * because there is no way to refuse half way through a download -- hence
     * the check below rather than a guard inside the loop.
     */

    /* Documents, not rows. Five hundred proofs is a fortnight of one of the
     * big counters or a week of all nine, it is the figure the request was
     * made about, and it is about two minutes and a couple of hundred
     * megabytes. Past that the honest answer is a narrower range: a download
     * somebody abandons at eight minutes has reconciled nothing. */
    /**
     * A REFUSAL A PERSON CAN READ.
     *
     * Both exports are ordinary links, so a browser NAVIGATES to them. A 400
     * carrying JSON therefore arrives as a page of braces in a tab with no
     * filters on it and no way back but the browser button -- which is what
     * the contract manager met on 16 November with 3,684 documents behind
     * it. The message was already written for a person; it was being
     * delivered to a parser.
     *
     * The API answer is unchanged. Anything that asks for JSON, which is
     * every test and every script, still gets the same body with the same
     * `code`. Only a client that asked for HTML is given HTML.
     */
    function refuse(req: Request, res: Response, body: { error: string; code: string } & Record<string, unknown>): void {
        res.status(400);
        if (req.accepts(['json', 'html']) !== 'html') {
            res.json(body);
            return;
        }
        const safe = body.error.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] ?? c));
        res.type('html').send([
            '<!doctype html><html lang="en"><head><meta charset="utf-8">',
            '<meta name="viewport" content="width=device-width,initial-scale=1">',
            '<title>That export was not made</title><style>',
            'body{font:16px/1.6 system-ui,sans-serif;margin:0;background:#f6f7f6;color:#14241a}',
            'main{max-width:34rem;margin:12vh auto;padding:2rem;background:#fff;border-radius:12px;',
            'box-shadow:0 1px 3px rgba(0,0,0,.12)}h1{font-size:1.25rem;margin:0 0 1rem}',
            'a{color:#0f6b3d}@media(prefers-color-scheme:dark){body{background:#101512;color:#e8efe9}',
            'main{background:#17201b;box-shadow:none}a{color:#7fd6a4}}</style></head><body><main>',
            '<h1>That export was not made</h1><p>', safe, '</p>',
            '<p><a href="#" onclick="history.back();return false">Back to the deliveries</a></p>',
            '</main></body></html>',
        ].join(''));
    }

    /**
     * WHAT A BUNDLE IS ACTUALLY LIMITED BY.
     *
     * Not the number of documents. A proof of delivery is a few kilobytes of
     * text and whatever photographs were taken at the door, and pdf-images
     * copies a JPEG in whole -- so one document can be four pictures at the
     * 20 MB upload ceiling, and another can be 4 KB. Counting them says
     * almost nothing about the file somebody is about to wait for.
     *
     * What it is limited by is the container. This writer is ZIP32: offsets
     * in the central directory are four bytes, so past 4 GB an archive is
     * not large, it is WRONG -- and wrong after several minutes of
     * downloading, which is the worst way to find out. Hence a budget well
     * under it, checked before the first byte.
     *
     * And that figure is knowable in advance: files.bytes is written when an
     * upload is presigned and corrected when it is confirmed, so the sum of
     * the photographs in a range is a query rather than a guess. The refusal
     * can therefore say "about 2.4 GB" instead of "more than 500", which is
     * the difference between a reader who knows what to do next and one who
     * does not.
     *
     * The count ceiling stays as a second bound, raised to where it binds on
     * TIME rather than size: five thousand documents is minutes of rendering
     * even before the bytes move.
     */
    const BUNDLE_MAX_DOCUMENTS = 5_000;
    /* ── 25 MB, NOT 3 GB. Lowered 17 December 2026.
     *
     * The old budget was set by what the zip FORMAT can address, which is
     * the wrong question: a 2 GB download is inside the format and outside
     * what anybody can use. University Health said the files were
     * incredibly large, and a bundle sized by the format is how they got
     * that way.
     *
     * 25 MB is what an ordinary mailbox accepts and what a browser
     * downloads without anyone watching a progress bar. A range that does
     * not fit is refused BEFORE the first byte, with its real size and the
     * suggestion to narrow it -- which is the same bargain as before, at a
     * figure that means something. */
    const BUNDLE_MAX_BYTES = 25 * 1024 * 1024;
    /** The non-photograph part of one document: text, vectors, the signature. */
    const DOCUMENT_BASE_BYTES = 6 * 1024;
    /* What the photographs will weigh once core/images/shrink.ts has been
     * over them, as a fraction of what is stored.
     *
     * Measured at 0.53 on a 2,048 px sheet re-encoded to 1,600 px at
     * quality 75. Rounded UP to 0.6 because the estimate decides a refusal:
     * being pessimistic turns a bundle that would have fitted into one more
     * request for a shorter range, and being optimistic sends somebody a
     * file bigger than the limit they were promised.
     *
     * A photograph uploaded after the browser change is already at that
     * size and will not shrink again. It is also already small, so the
     * estimate is high for it in the safe direction. */
    const EXPECTED_SHRINK = 0.6;
    /* AND 1.0 WHEN NOTHING IS SHRINKING ANYTHING.
     *
     * core/images/shrink.ts is allowed to fail: sharp is an
     * optionalDependency so that an install which cannot build its binary
     * leaves the server running with larger files rather than not running.
     * But the figure above is then a lie in the UNSAFE direction -- the
     * documents come out at full size while the estimate still takes 40%
     * off, so a range passes this check and arrives about 1.7x the limit it
     * was promised. The one guarantee this endpoint makes is the one that
     * would break, and silently. */
    const shrinkFactor = () => (shrinkStatus().available ? EXPECTED_SHRINK : 1);


    /* ── AND A CEILING ON WHAT IS FETCHED, which is a different question
     *    from what is sent.
     *
     * Compressing to a budget removed the only check that ever looked at
     * the STORED size, and that check was doing a second job quietly: a
     * photograph has to be pulled out of the bucket and decoded before it
     * can be made smaller, so a range of absurd originals is minutes of
     * downloading before the first byte reaches the reader, however small
     * the result would be.
     *
     * The count is already bounded -- the floor above means no more than
     * about 180 photographs can each get a legible share -- so this only
     * has to catch the other shape: a few enormous files. At 180 pictures
     * this allows an average of nearly 3 MB, which is what a phone
     * actually produces; it is a camera that has gone wrong, or a scan
     * nobody meant to upload, that trips it. */
    const RAW_MAX_BYTES = 512 * 1024 * 1024;

    /* How many proofs are built at once. The cost of one is a dozen round
     * trips -- the order, its packages, its custody chain, its signatures,
     * then its photographs out of the bucket -- and nearly all of that is
     * waiting. Sequentially a week of one pharmacy took over a minute of
     * almost pure latency. Five at a time, written in order, because a zip
     * is a sequence and the reader should find the pharmacies in the order
     * the spreadsheet lists them. */
    const BUNDLE_CONCURRENCY = 5;

    /* ── WHO MAY ASK FOR A BUNDLE, WHICH IS WIDER THAN THE REST OF THIS
     *
     * `viewer` is admin and pharmacy: this router is University Health's own
     * portal and dispatch has its own screens. The bundle is the exception,
     * asked for on 22 November 2026. When UH ring about a week's proofs it
     * is dispatch who answer, and the alternative was telling them to find
     * an administrator -- or building a second bundler on the orders router,
     * which is how the two proof-of-delivery documents drifted apart before
     * pod-photos.ts was written to stop it. One bundler, one definition of
     * what proves a delivery.
     *
     * IT IS NOT A WIDENING OF SCOPE. gatherOrders runs scopeFor on the
     * membership like every other route here, and a lead is not in its staff
     * list -- so a lead gets exactly the sites their membership names and an
     * unconfigured one gets nothing, which is lead-scope.ts's rule and the
     * reason the role exists. A dispatcher does not see a counter here that
     * they cannot already see on the board. */
    const bundleViewer = requireProjectRole('admin', 'pharmacy', 'lead');

    router.get('/orders-with-pod.zip', bundleViewer, wrap(async (req, res) => {
        const got = await gatherOrders(req, res, EXPORT_MAX_ROWS + 1);
        if (!got) return;
        const { project, sites, from, to, rows, names } = got;

        if (rows.length > EXPORT_MAX_ROWS) {
            refuse(req, res, {
                error: `That is more than ${EXPORT_MAX_ROWS.toLocaleString()} deliveries. `
                    + 'Ask for a narrower range, so the file you keep is the whole of what you asked for.',
                code: 'client.exportTooLarge',
            });
            return;
        }

        /* Which rows get a document. OPEN_STATUSES is the same list the
           figure at the top of the page counts, so "still out" on the screen
           and "no proof yet" in the spreadsheet are one definition. */
        const settled = rows.filter((r) => !OPEN_STATUSES.includes(r.status as typeof OPEN_STATUSES[number]));

        if (settled.length === 0) {
            refuse(req, res, {
                error: 'Nothing in that range has finished yet, so there is no proof to bundle. '
                    + 'The Excel export has the rows.',
                code: 'client.bundleEmpty',
            });
            return;
        }
        if (settled.length > BUNDLE_MAX_DOCUMENTS) {
            refuse(req, res, {
                error: `That range holds ${settled.length.toLocaleString()} completed deliveries, and a `
                    + `bundle carries ${BUNDLE_MAX_DOCUMENTS.toLocaleString()} documents at a time. `
                    + 'Ask for a shorter range, or one pharmacy at a time. '
                    + 'The Excel export alone has no such limit.',
                code: 'client.bundleTooLarge',
                deliveries: rows.length,
                documents: settled.length,
                maxDocuments: BUNDLE_MAX_DOCUMENTS,
            });
            return;
        }

        /* THE SIZE, BEFORE ANYTHING IS BUILT. Asked in batches because the
           settled list can hold thousands of ids and a parameter list has a
           ceiling; the sum is the same either way.

           A photograph whose row lost its byte count contributes nothing
           here, and that used to be defended by the budget sitting a full
           gigabyte under what the format can carry. IT NO LONGER IS: the
           budget is 25 MB as of 17 December 2026 and there is no headroom
           left to absorb a row that under-reports. No stored row in
           production has a zero byte count -- it is written when an upload
           is presigned and corrected when it is confirmed -- so the hole is
           empty rather than closed, and that is the whole of the defence.

           The sum counts every stored file on a delivery, while the
           document embeds only the NEWEST of each kind (see storedPhoto).
           Measured against November's files that makes this about 1.28x
           the truth, which refuses some ranges that would have fitted and
           is the direction to be wrong in. */
        const settledIds = settled.map((r) => Number(r.id));
        let photoBytes = 0;
        let photoCount = 0;
        for (let i = 0; i < settledIds.length; i += 400) {
            const batch = settledIds.slice(i, i + 400);
            const rs = await client.execute({
                sql: `SELECT COALESCE(SUM(bytes), 0) AS n, COUNT(*) AS c FROM files
                      WHERE project_id = ? AND status = 'stored'
                        AND order_id IN (${batch.map(() => '?').join(',')})`,
                args: [project.id, ...batch],
            });
            photoBytes += Number(rs.rows[0]?.['n'] ?? 0);
            photoCount += Number(rs.rows[0]?.['c'] ?? 0);
        }

        /* ── WHAT ONE PHOTOGRAPH MAY WEIGH, which is the limit divided by
         *    the photographs rather than a ratio guessed in advance.
         *
         * Asked for on 17 December 2026, after a single pharmacy's day --
         * 119 documents -- was refused at an estimated 51 MB. The refusal
         * was right and the way it got there was not: EXPECTED_SHRINK was
         * 0.6, a figure measured against a synthetic fixture that turned
         * out to be mostly flat white and to compress five times better
         * than a photograph of a real sheet. Worse, the browser now
         * downscales on upload, so how much is left to take off depends on
         * whether a picture was taken before or after that shipped.
         *
         * So nothing is predicted. Each photograph is given a share of the
         * budget and core/images/shrink.ts encodes it down until it fits,
         * measuring as it goes. The arithmetic that used to decide whether
         * to refuse now decides how hard to compress.
         *
         * 0.88 leaves room for the PDF structure around the pictures and
         * for a delivery that carries two photographs rather than one. */
        const perPhoto = photoCount === 0 ? 0 : Math.floor(
            (BUNDLE_MAX_BYTES * 0.88 - settled.length * DOCUMENT_BASE_BYTES) / photoCount,
        );

        /* ── AND IT STILL REFUSES, just much later than it did.
         *
         * The floor is in shrink.ts: 1,200 px and grey, about 140 dpi
         * across a letter sheet. Below that the sheet stops being evidence
         * somebody can read a signature off, and a bundle that fits
         * because the proof is illegible has not solved anything. When the
         * share falls under what that floor produces, this says so instead
         * of shipping mush. */
        const estimate = photoCount === 0
            ? settled.length * DOCUMENT_BASE_BYTES
            : Math.min(photoBytes, photoCount * perPhoto) + settled.length * DOCUMENT_BASE_BYTES;
        if (photoBytes > RAW_MAX_BYTES) {
            const gb = (n: number) => `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
            refuse(req, res, {
                error: `That range holds ${gb(photoBytes)} of photographs before compression. They `
                    + 'have to be fetched and re-encoded one at a time, which would take longer than '
                    + 'this request can wait -- try a shorter range, or one pharmacy at a time. The '
                    + 'Excel export has no such limit.',
                code: 'client.bundleTooLarge',
                deliveries: rows.length,
                documents: settled.length,
                storedBytes: photoBytes,
                maxBytes: BUNDLE_MAX_BYTES,
            });
            return;
        }
        /* ── NO REFUSAL ON LEGIBILITY. ASKED FOR ON 18 DECEMBER 2026.
         *
         * This refused when a range's share per photograph fell under
         * 120 KB, on the grounds that a proof nobody can read a signature
         * off has not proved anything. A 354-delivery range was turned
         * away at 58 KB a picture.
         *
         * THAT 120 KB WAS A GUESS AND IS NOW GONE. It was never measured
         * -- it said so where it was declared -- and the company's answer
         * was the right one: ship the file and let somebody LOOK at the
         * photographs, rather than have the server decide in advance what
         * a person would have found readable.
         *
         * WHAT STOPS IT GOING TOO FAR IS STILL THERE, and it is in the
         * encoder rather than here: core/images/shrink.ts bottoms out at
         * 1,200 px and q50 and will not go below it however small the
         * share. So the quality has a hard floor and the SIZE is what
         * gives -- a range like that arrives well over 25 MB. That is the
         * trade this endpoint now makes, and it is the one that was
         * asked for: a large file somebody can check beats no file.
         *
         * The fetch ceiling above is untouched. It is about the minutes
         * spent pulling originals out of the bucket, which no decision
         * about quality changes. */
        /* ── ONE DOCUMENT A PHARMACY A DAY, FROM 17 DECEMBER 2026.
         *
         * This used to write one PDF per delivery, foldered by pharmacy --
         * five hundred files in an archive, which is what University Health
         * asked us to stop sending. A day at one counter is now a single
         * document: an index, then every sheet behind it, in the order the
         * deliveries completed.
         *
         * The same renderer as the daily email, with its evidence band
         * switched on. The per-delivery proof this replaces carried the
         * captured signature and the chain of custody, and this export is
         * what somebody checks an INVOICE against -- dropping them to save
         * paper would have removed the evidence a disputed line is defended
         * with. See DeliveryEvidence in core/podEmail/sheetBook.ts.
         *
         * THE PATH IS KNOWN WITHOUT RENDERING ANYTHING, which is what lets
         * the spreadsheet go in first and still carry a working path: it is
         * the pharmacy and the date, both of which are on the row. That was
         * not true of a per-delivery filename built from a document that
         * might fail to render. */
        const folder = new Map(sites.map((s) => [s.id, zipSafeName(s.name)]));
        const bookPath = (siteId: number, siteName: string, serviceDate: string): string => {
            const where = folder.get(siteId) ?? zipSafeName(siteName);
            /* The pharmacy twice -- once as the folder, once in the name --
               and that repetition is the point. Inside the archive the
               folder answers it; outside, nothing else does. */
            return `${where}/${where} ${serviceDate} proofs.pdf`;
        };

        const pathOf = new Map<number, string>();
        /** (site, date) -> the deliveries that belong in that document. */
        const groups = new Map<string, { siteId: number; siteName: string; date: string; ids: number[] }>();
        for (const r of settled) {
            const siteId = Number(r.site_id);
            const date = String(r.service_date);
            const key = `${siteId}|${date}`;
            const group = groups.get(key)
                ?? { siteId, siteName: String(r.site_name ?? ''), date, ids: [] };
            group.ids.push(Number(r.id));
            groups.set(key, group);
            pathOf.set(Number(r.id), bookPath(siteId, group.siteName, date));
        }

        /* Every courier on the project, once. The documents name the people
           on their own timelines, and asking per document would be five
           hundred copies of the same query. */
        const couriers = await client.execute({
            sql: `SELECT u.username FROM users u JOIN memberships m ON m.user_id = u.id
                  WHERE m.project_id = ?`,
            args: [project.id],
        });
        const courierNames = await displayNames(project.id, couriers.rows.map((r) => String(r['username'])));

        interface Gathered {
            id: number;
            order: BookOrder | null;
            sheets: SheetSource[];
            why: string;
        }

        /** Everything one delivery contributes to its pharmacy's document, or
         *  why it contributes nothing. Never throws: a delivery that could
         *  not be read is a line in a text file at the end of the bundle,
         *  not a half-written zip. */
        async function gather(id: number): Promise<Gathered> {
            try {
                const hasPhoto = await hasProofPhoto(client, project.id, id);
                const data = await loadPodData(client, {
                    projectId: project.id,
                    orderId: id,
                    timezone: project.timezone,
                    hasPhoto,
                    courierName: (username) => courierNames.get(username)?.label ?? '',
                    photoAvailable: storage.available,
                });
                if (!data) return { id, order: null, sheets: [], why: 'the delivery could not be read' };
                /* The same call the per-delivery proof made, which is the
                   point: it already fetches the sheet, the attempt, the
                   return and the identification, and it already puts them
                   through core/images/shrink.ts. Nothing new reaches for the
                   bucket. */
                /* THE BUDGET REACHES THE ENCODER HERE, and this line is
                   the whole of the change at the call site: every
                   photograph in this bundle is compressed until it fits
                   its share rather than to a fixed quality. */
                await attachPhotos(client, storage, project.id, id, data, perPhoto || undefined);

                /* The clock face a reader sees, and the instant the sheets
                   are ordered by. Both come from deliveredAt: a failed
                   delivery has none, which prints as nothing and sorts
                   first, the same as the daily email.

                   A TIME, NOT A TIMESTAMP. The whole document is one day at
                   one counter and says so on every footer, so "Dec 16," on
                   every index row is noise -- and at 8.5pt it is noise wide
                   enough to run the Outcome column into the Courier column,
                   which is how this was noticed. The daily email has always
                   printed the bare clock face here. */
                const completedAt = data.deliveredAt === null ? '' : new Date(data.deliveredAt)
                    .toLocaleTimeString('en-US', {
                        timeZone: data.timezone, hour: 'numeric', minute: '2-digit',
                    });
                const sortAt = Date.parse(data.deliveredAt ?? '') || 0;
                const common = {
                    orderId: id,
                    reference: data.reference,
                    patientName: data.deliveryName,
                    address: data.deliveryAddress,
                    status: data.status,
                    completedAt,
                    sortAt,
                    driver: data.courier,
                    failureReason: data.failureReason,
                };

                const sheets: SheetSource[] = [];
                const add = (
                    kind: SheetKind,
                    got: { bytes?: Buffer | undefined; contentType?: string | undefined; takenAt?: string | undefined },
                ): void => {
                    if (!got.bytes) return;
                    sheets.push({
                        ...common, kind,
                        bytes: got.bytes,
                        contentType: got.contentType ?? '',
                        takenAt: got.takenAt ?? '',
                    });
                };

                /* THE PROOF PHOTOGRAPH IS ONE OF TWO THINGS and they are
                   captioned differently -- a signed delivery sheet, or a
                   photograph of a front door. attachPhotos reports which. */
                add(data.photo.kind === 'doorstep' ? 'doorstep' : 'courier_form', data.photo);
                if (data.attemptPhoto) add('exception', data.attemptPhoto);
                if (data.returnPhoto) add('return_form', data.returnPhoto);

                const order: BookOrder = {
                    id,
                    reference: common.reference,
                    status: data.status,
                    completedAt,
                    sortAt,
                    driver: common.driver,
                    failureReason: common.failureReason,
                    hasIdPhoto: Boolean(data.idPhoto?.bytes),
                    patientName: common.patientName,
                    address: common.address,
                };
                return { id, order, sheets, why: '' };
            } catch {
                /* Same rule as pod-photos.ts: the record is worth more than
                   the picture, and 499 deliveries are worth more than a
                   refusal because one of them would not read. */
                return { id, order: null, sheets: [], why: 'the document could not be produced' };
            }
        }

        const wb = buildWorkbook({
            timezone: project.timezone,
            sites,
            from,
            to,
            rows,
            names,
            proof: (r) => pathOf.get(Number(r.id)) ?? 'no proof yet — still in progress',
        });
        const sheet = Buffer.from(await wb.xlsx.writeBuffer());

        /* Before the bytes, so a copy that was taken is recorded even if the
           download is interrupted. Documents as well as rows: this is the
           record of how much patient data left here, and a bundle is a
           different quantity from a spreadsheet. */
        await req.audit('client.export_bundle', 'order', `${from}..${to}`, {
            rows: rows.length,
            documents: settled.length,
            sites: sites.length,
            containedPatientData: true,
        });

        res.setHeader('Content-Type', 'application/zip');
        const label = onePharmacy(settled);
        const dates = span(from, to);
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${stem(label, 'deliveries and proof', dates)}.zip"`,
        );
        /* Patient names, addresses, signatures and photographs of front
           doors. Nothing between here and the browser keeps a copy. */
        res.setHeader('Cache-Control', 'no-store, private');
        /* No Content-Length: the size is not known until the last document
           has been rendered, and a wrong one is worse than none. */

        const zip = new ZipWriter(res);
        const failures: string[] = [];
        try {
            await zip.add(`${stem(label, 'deliveries', dates)}.xlsx`, sheet);

            /* ONE PHARMACY-DAY AT A TIME, and the buffering is deliberate
               where it used to be avoided.
               
               A document cannot be written until every sheet in it has been
               fetched, so a whole day for one counter is held in memory
               before a byte of it goes out. That is bounded by the same
               25 MB this route refuses above, and it is the price of the
               thing that was asked for: a hundred files streamed one by one
               were cheap to serve and are what the client told us to stop
               sending.
               
               Groups are written in a settled order -- pharmacy, then date
               -- rather than whatever order the map happened to be built
               in, so two exports of the same range produce the same
               archive. */
            const ordered = [...groups.values()].sort((a, b) => (
                (folder.get(a.siteId) ?? a.siteName).localeCompare(folder.get(b.siteId) ?? b.siteName)
                || a.date.localeCompare(b.date)
            ));

            for (const group of ordered) {
                /* Five in flight within the group. Each one taken off starts
                   the next, so there are never more than
                   BUNDLE_CONCURRENCY awaiting the database. */
                const gathered: Gathered[] = [];
                const queue: Array<Promise<Gathered>> = [];
                let next = 0;
                const start = () => {
                    const id = group.ids[next];
                    if (id === undefined) return;
                    next += 1;
                    queue.push(gather(id));
                };
                for (let i = 0; i < BUNDLE_CONCURRENCY; i += 1) start();
                while (queue.length > 0) {
                    const done = await queue.shift()!;
                    start();
                    if (done.order === null) {
                        failures.push(`delivery ${done.id} — ${done.why}`);
                        continue;
                    }
                    gathered.push(done);
                }

                const name = bookPath(group.siteId, group.siteName, group.date);
                if (gathered.length === 0) {
                    failures.push(`${name} — none of its deliveries could be read`);
                    continue;
                }

                const book = buildSheetBook(
                    gathered.flatMap((g) => g.sheets),
                    gathered.map((g) => g.order!),
                    {
                        pharmacy: group.siteName,
                        serviceDate: group.date,
                        /* The patient on each index row. The per-delivery
                           files this replaces led with the patient's name so
                           the bundle could be matched against paper by hand;
                           one file a day leaves no filename to carry it. */
                        withPatientNames: true,
                        /* The spreadsheet in THIS zip, not the daily
                           email's manifest.csv. */
                        companion: `${stem(label, 'deliveries', dates)}.xlsx`,
                    },
                );
                await zip.add(name, book.bytes);

                /* A sheet the writer could not read is reported, never
                   silently absent -- the same rule the daily email follows,
                   and the reason this document can be trusted to be
                   complete. */
                for (const sk of book.skipped) {
                    failures.push(
                        `${name} — the ${sk.kind.replace(/_/g, ' ')} on delivery ${sk.orderId} `
                        + `is a ${sk.contentType || 'format'} this cannot draw`,
                    );
                }
            }

            /* Only when there is something to say. An empty file named
               "proof-not-available" in every bundle is a file people learn
               to ignore, and then do not read on the one that matters. */
            if (failures.length > 0) {
                await zip.add('proof-not-available.txt', Buffer.from(
                    'These deliveries are in the spreadsheet and their proof of delivery could not be\n'
                    + 'produced for this bundle. The documents themselves are still available one at a\n'
                    + 'time in the portal, and nothing here means the delivery did not happen.\n\n'
                    + failures.map((f) => `  ${f}\n`).join('')
                    + '\nPlease tell us about any of these: they are our fault, not yours.\n',
                    'utf8',
                ));
            }

            await zip.finish();
            res.end();
        } catch {
            /* The response has already begun, so there is no status code left
               to send and no honest way to finish the file. Destroying the
               socket is what tells the browser the download failed, which is
               the one thing a reader must not be left guessing about: a zip
               that opens and is missing documents is worse than one that did
               not arrive. */
            res.destroy();
        }
    }));

    /* ---------------------------------------------------------- reports ----
     *
     * Karthik Munnam's list of 29 September 2026, which the client could
     * previously only receive as a workbook somebody emailed them:
     *
     *   Total number of deliveries
     *   Completed and on-time deliveries
     *   Delayed and failed deliveries
     *   Reasons for failed or unsuccessful deliveries
     *   Delivery turnaround times
     *   Deliveries by location, service level, and date range
     *   Reattempted, cancelled, or returned deliveries
     *   Report frequency, customization options
     *
     * The last one is why this is a range and a grouping rather than a fixed
     * daily page: "customization" in his terms is choosing the window and how
     * it is broken up, and a client who can ask for last quarter by month
     * does not need us to run anything for them.
     *
     * SCOPED IN THE SQL, NOT AFTERWARDS. A pharmacist at one counter gets
     * their own numbers; a contract manager scoped to every pharmacy gets the
     * contract. Neither can ask for the other's by changing a parameter,
     * because the scope comes from their membership and never from the query.
     *
     * NO MONEY, and he did not ask for any. What a delivery cost belongs on
     * an invoice somebody has checked rather than in a screen where a figure
     * could be quoted back at us as a bill.
     */
    router.get('/reports', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const q = req.query as Record<string, string | undefined>;

        const isDate = (v: string | undefined): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        const to = isDate(q['to']) ? q['to'] : todayIn(project.timezone);
        const from = isDate(q['from']) ? q['from'] : to;
        if (to < from) {
            res.status(400).json({ error: 'Invalid request', details: ['to: is before from'] });
            return;
        }
        /* A year is the most anybody reads in one go, and the same ceiling the
           administrator's report uses. */
        const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
        if (days > 400) {
            res.status(400).json({ error: `That is ${days} days. Ask for 400 or fewer.`, code: 'reports.rangeTooLong' });
            return;
        }
        const grouping: Grouping = GROUPINGS.includes(q['groupBy'] as Grouping) ? (q['groupBy'] as Grouping) : 'day';

        const report = await scopedReport(client, {
            projectId: project.id,
            from, to, grouping,
            siteIds: scope.wholeProject ? null : sites.map((s) => s.id),
        });

        /* Counts only. A report is aggregate by nature, but say so explicitly
           rather than leaving a reader of the trail to assume it. */
        await req.audit('client.reports', 'report', `${from}..${to}`, {
            orders: report.totals.orders, grouping, sites: scope.wholeProject ? 0 : sites.length,
        });

        res.json({
            ...report,
            timezone: project.timezone,
            generatedAt: new Date().toISOString(),
            pharmacies: sites.map((s) => s.name),
            notes: scopeNote(sites, scope),
        });
    }));

    /* ------------------------------------------------------------- drivers */

    /**
     * Who is carrying this pharmacy's deliveries today, and every stop of
     * theirs that this pharmacy sent.
     *
     * ──────────────────────────────────────────────────────────────────────
     * BUILT ON THE 24TH, TAKEN OFF ON THE 25TH, BACK ON THE 26TH FOR
     * COUNTERS ONLY -- AND THE NARROWING IS THE WHOLE OF WHAT CHANGED.
     *
     * The note that stood here said not to rebuild it without asking, and
     * kept the reason: a client does not want a roster of which of our
     * staff is carrying their parcels. That reading was right about who
     * was looking. The accounts that rejected it oversee nine counters
     * between them -- the contract manager and billing -- and for them it
     * is exactly a staff roster. A PHARMACY is not in that position: four
     * of its parcels are in one van this afternoon and the question "who
     * has them" is about its own work.
     *
     * So the route is back, and exactly one kind of account is kept out:
     *
     *   overseesContract -- the contract manager and the billing staff.
     *   The same setting already takes the two counter panels off their
     *   screen, asked for on 12 November; portal-capability.ts sets out
     *   why it is a written setting and not a guess at "watches more than
     *   one pharmacy". They get an empty lane list rather than a 403:
     *   nothing here is forbidden to them, it is simply not theirs, and a
     *   portal that errors is a portal nobody checks. The query does not
     *   run at all for them.
     *
     * ── AND OUR OWN STAFF SEE IT, WHICH THEY DID NOT FOR THE FIRST HOUR
     * OF ITS LIFE. I shipped this gated on `wholeProject` as well, on the
     * reasoning that every figure in a lane means "of YOUR deliveries"
     * and a viewer with no counter silently turns that into the whole
     * contract. The reasoning was sound and the decision was wrong: it
     * made the section invisible to the only people who could check it,
     * and the first thing that happened was somebody looking at the
     * portal as an administrator, seeing nothing, and reporting the
     * feature broken. The note this route carried before it was removed
     * said staff see the portal "because a portal they cannot check is a
     * portal nobody trusts", and that was the better judgement.
     *
     * So staff get lanes over the whole project, and `forCounter` says
     * which of the two things the figures are. The caption on the page
     * is written from it, so the screen never claims one counter's
     * arithmetic over the contract's.
     *
     * ──────────────────────────────────────────────────────────────────────
     * IT IS THE DISPATCH BOARD'S LANE LIST, MINUS EVERY CONTROL.
     *
     * Asked for on 24 November, and asked for again the same day once the
     * first answer turned out to be a summary table: a counter wants the
     * board's lane, folded the same way, with the stops inside it, and
     * with nothing on it they can press.
     *
     * WHAT CAME OUT. Return to pool is gone, which is what was asked.
     * Sequence by distance and sequence by deadline are gone too, and that
     * is a decision rather than an omission: both rewrite the order of a
     * run that is carrying other counters' work as well, so a pharmacy
     * pressing one would reorder somebody else's afternoon. "View only"
     * was the standing instruction and it outranks "copy it as it is" on
     * the two buttons that write. Dragging between lanes went with them.
     * The courier's last position is also not here; a map pin on a member
     * of staff is a different thing to hand a client than a list of their
     * own parcels.
     *
     * WHAT STAYED, AND IS THE POINT. The collapsible lane keyed by run, so
     * one driver's two waves fold separately. Every stop as a row, in run
     * sequence, with the stop they are working marked. The pager inside
     * the lane. The shift pill.
     *
     * ── THE COUNTS ARE OVER THIS PHARMACY'S OWN ORDERS, NOT THE ROUND.
     *
     * The board says "19 of 23 done" meaning the driver's whole day. A
     * driver carries Wheatley's work and Robert B. Green's in one van, so
     * that number would tell Wheatley how much Green sent. Here the
     * arithmetic is done over the caller's scoped sites only, and the
     * stops listed are that pharmacy's stops: "3 of 5 done" means five of
     * YOUR deliveries, and a counter cannot size another counter's day by
     * subtraction. It also means the sequence numbers have gaps in them.
     * They are the real positions on the run, and a gap is another
     * pharmacy's stop, which is the honest way to show it.
     *
     * For a member of our staff there is no counter to narrow to, so the
     * same arithmetic runs over the whole project and the gaps close up.
     * That is the dispatch board's own figure, and `forCounter` is false
     * so the page says as much above it.
     *
     * ── A FIRST NAME, through the same displayNames() every other route
     * in this file uses. Not an exception made for this screen: the
     * deliveries list directly below the lane has shown a first name since
     * the portal was built, and a lane headed with a surname would
     * disagree with the row under it.
     *
     * ── AND NO LAST-SEEN CLOCK. The dispatch board carries one beside
     * the shift pill. Whether somebody is working today is operationally
     * fair to tell the counter whose parcels they are holding; roughly
     * where a member of our staff was eleven minutes ago is not, and the
     * field is not sent rather than not drawn.
     */
    router.get('/drivers', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const serviceDate = typeof req.query['date'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['date'])
            ? req.query['date']
            : todayIn(project.timezone);

        /* WHOSE ARITHMETIC THE FIGURES ARE, which is not the same
           question as who may see them. A counter's lane says "3 of 5 of
           YOUR deliveries"; the same lane for a member of our staff is
           the whole contract. Both are honest as long as the page is
           told which it is holding, and this is what tells it. */
        const forCounter = !scope.wholeProject;

        /* AND WHO IS NOT SHOWN LANES AT ALL. The contract manager and
           billing asked for this off on 25 November -- see the header --
           and an unscoped viewer has no counter to count over, which is
           the fourth of the disclosure properties and is handled here
           rather than by a 1 = 0 WHERE clause. Neither case runs a
           query. */
        const noLanes = oversees(req.membership?.settings ?? {})
            || (!scope.wholeProject && sites.length === 0);
        if (noLanes) {
            res.json({
                serviceDate,
                timezone: project.timezone,
                lanes: [],
                forCounter,
                notes: scopeNote(sites, scope),
            });
            return;
        }

        /* Staff see the project; a counter sees its own sites. The
           branch is here and nowhere else, so there is one place to read
           when asking what a given account's figures cover. */
        const where = scope.wholeProject
            ? { sql: 'o.project_id = ?', args: [project.id] as InValue[] }
            : {
                sql: `o.project_id = ? AND o.site_id IN (${sites.map(() => '?').join(',')})`,
                args: [project.id, ...sites.map((s) => s.id)] as InValue[],
            };

        /* THROUGH THE RUN, not through orders.assigned_to_username. The run
           is what dispatch actually built and what the driver's phone is
           reading; the column on the order is a denormalisation of it. A
           cancelled run carries nobody.

           One row per stop, ordered so the grouping below is a single pass:
           driver, then run, then position on that run. */
        const rs = await client.execute({
            sql: `SELECT o.*, s.name AS site_name,
                         st.sequence AS seq,
                         r.id AS run_id, r.label AS run_label,
                         r.courier_username AS courier_username,
                         u.name AS courier_name,
                         CASE WHEN sh.id IS NULL THEN 0 ELSE 1 END AS on_shift
                    FROM orders o
                    JOIN sites s ON s.id = o.site_id
                    JOIN run_stops st ON st.order_id = o.id
                    JOIN runs r ON r.id = st.run_id AND r.status != 'cancelled'
                    LEFT JOIN users u ON u.username = r.courier_username
                    LEFT JOIN shifts sh ON sh.courier_username = r.courier_username
                                       AND sh.project_id = ? AND sh.ended_at IS NULL
                   WHERE ${where.sql}
                     AND o.service_date = ? AND o.status != 'cancelled'
                   ORDER BY u.name, r.courier_username, r.id, st.sequence, o.id`,
            args: [project.id, ...where.args, serviceDate] as InValue[],
        });

        const rows = rs.rows as unknown as Array<OrderRow & {
            site_name: string; seq: number; run_id: number; run_label: string;
            courier_username: string; courier_name: string | null; on_shift: number;
        }>;
        /* The same first-name map the deliveries list is built from, so the
           lane header and the rows under it say one name between them. */
        const names = await displayNames(project.id, rows.map((r) => r.courier_username));

        interface PortalLane {
            run: { id: number; label: string };
            courier: { name: string; onShift: boolean };
            stops: Array<{ sequence: number; order: ReturnType<typeof present> }>;
            currentStopOrderId: number | null;
            counts: { total: number; remaining: number; done: number; overdue: number };
        }
        const byRun = new Map<number, PortalLane>();
        for (const r of rows) {
            const person = names.get(r.courier_username);
            let lane = byRun.get(Number(r.run_id));
            if (!lane) {
                lane = {
                    run: { id: Number(r.run_id), label: String(r.run_label ?? '') },
                    courier: {
                        /* No username. It is the handle our staff sign in
                           with and it is not a client's to hold. */
                        name: person?.label || courierFirstName(r.courier_name, 'A courier'),
                        onShift: Number(r.on_shift) === 1,
                    },
                    stops: [],
                    currentStopOrderId: null,
                    counts: { total: 0, remaining: 0, done: 0, overdue: 0 },
                };
                byRun.set(Number(r.run_id), lane);
            }
            /* Through the same presenter as every other delivery this
               pharmacy is shown, so a stop in a lane and the same stop in
               the list below cannot drift apart. */
            const order = present(r, r.site_name, person?.label ?? '', person?.phone ?? '');
            lane.stops.push({ sequence: Number(r.seq), order });
            lane.counts.total += 1;
            if ((OPEN_STATUSES as readonly string[]).includes(order.status)) {
                lane.counts.remaining += 1;
                /* The first stop still to do, which is where they are
                   working -- of THIS pharmacy's stops. The driver may well
                   be standing at somebody else's door in between. */
                if (lane.currentStopOrderId === null) lane.currentStopOrderId = order.id;
            } else {
                lane.counts.done += 1;
            }
            if (order.sla.state === 'overdue') lane.counts.overdue += 1;
        }
        const lanes = [...byRun.values()];

        await req.audit('client.drivers', 'order', serviceDate, {
            sites: sites.length, lanes: lanes.length, stops: rows.length,
        });

        res.json({
            serviceDate,
            timezone: project.timezone,
            lanes,
            forCounter,
            notes: scopeNote(sites, scope),
        });
    }));

    /* ------------------------------------------------------------- detail */

    router.get('/orders/:id', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const rs = await client.execute({
            sql: `SELECT o.*, s.name AS site_name FROM orders o JOIN sites s ON s.id = o.site_id
                  WHERE o.project_id = ? AND o.id = ?`,
            args: [project.id, id],
        });
        const order = rs.rows[0] as unknown as (OrderRow & { site_name: string }) | undefined;
        /* Not found, not forbidden, when it belongs to another pharmacy. A 403
         * would confirm the delivery exists, which is itself something this
         * viewer is not entitled to know. */
        if (!order || (!scope.wholeProject && !sites.some((s) => s.id === Number(order.site_id)))) {
            res.status(404).json({ error: 'Delivery not found' });
            return;
        }

        const packages = await client.execute({
            sql: 'SELECT description, quantity, signature_required, outcome, failure_reason_code, failure_note FROM packages WHERE order_id = ? ORDER BY id',
            args: [id],
        });
        const events = await client.execute({
            sql: `SELECT type, at, actor, signed_name, reason FROM custody_events
                  WHERE order_id = ? AND type IN ('picked_up','arrived','delivered','attempted','returned')
                  ORDER BY at, id`,
            args: [id],
        });
        const names = await displayNames(project.id, [order.assigned_to_username, ...events.rows.map((e) => String(e['actor']))]);
        const photo = await photoFor(project.id, id);
        const reattempt = await reattemptLinks(project.id, id, order);
        /* An estimate from the courier's queue, not from a routing service:
           the destination is a patient's address and it is not sent anywhere.
           See modules/uh/eta.ts. */
        const eta = await etaFor(client, {
            projectId: project.id, orderId: id, status: order.status,
            arrivedAt: order.arrived_at, pickupAt: order.pickup_at,
        });

        // Reading one delivery means reading patient data; record that it happened.
        await req.audit('client.read', 'order', String(id), { events: events.rows.length });

        res.json({
            ...present(order, order.site_name, names.get(order.assigned_to_username ?? '')?.label ?? '',
                names.get(order.assigned_to_username ?? '')?.phone ?? ''),
            packages: packages.rows.map((p) => ({
                description: String(p['description']),
                quantity: Number(p['quantity']),
                signatureRequired: Boolean(p['signature_required']),
                outcome: String(p['outcome']),
                failureReason: String(p['failure_reason_code'] ?? ''),
                failureNote: String(p['failure_note'] ?? ''),
            })),
            /* The chain of custody, with our people reduced to first names and
             * the positions left out entirely: where a courier was standing is
             * our record for a dispute, not the client's to browse. */
            timeline: events.rows.map((e) => ({
                type: String(e['type']),
                at: String(e['at']),
                by: names.get(String(e['actor']))?.label ?? '',
                signedName: String(e['signed_name']),
                reason: String(e['reason']),
            })),
            /* The document itself is at .../pod.pdf. The note beside it is only
               for what the document cannot show: the PDF writer draws vectors
               and cannot embed an image (core/pdf/writer.ts), so a doorstep
               photograph is served from .../photo instead of printed. */
            proofOfDelivery: {
                available: true,
                reason: photo.available
                    ? 'A photograph was taken at the door. The document cannot reproduce an image, so it is shown alongside.'
                    : photo.reason,
            },
            /* THIS USED TO BE A HARDCODED SENTENCE saying storage was not
               configured, true when it was written and false the moment S3
               was turned on. A portal that tells University Health something
               untrue about their own delivery is worse than one that says
               nothing, so it now asks. */
            photo,
            /* WHETHER THE MEDICATION GOT BACK, as something to look at.
               A pharmacy's question about a failed delivery is "where is my
               medication", and the signed part 3 answering it has been
               photographed on every return and shown on no screen. Asked
               rather than assumed, like `photo` above: a flag the server
               guesses is a link to a 404. */
            returnForm: await returnFormFor(project.id, id, order.returned_at),
            /* AND WHY IT COULD NOT BE DELIVERED. "Where is my medication"
               is the first question a pharmacy asks about a failed
               delivery; "what happened" is the second, and until now the
               only answer on screen was a reason code chosen from a list.
               Addendum 1 bills the attempt, so the client paying for it may
               see the picture it rests on. */
            attemptPhoto: await attemptPhotoStatus(client, storage, project.id, id),
            /* "Procedures for reattempting delivery", which a pharmacy could
               previously only answer by noticing a second order with a
               similar reference and guessing. Both directions, because the
               question is asked from whichever attempt somebody opened. */
            reattempt,
            /* "Estimated delivery time", which the client asked for by name.
               It is a position in a queue rather than a routed arrival, and
               the note says so in words a pharmacist reads: the destination
               is a patient's address and sending it to a routing service is
               the thing core/geo/provider.ts exists to refuse. */
            eta,
        });
    }));

    /* --------------------------------------------------- the doorstep photo */

    /*
     * Scope 1.2.8 asks for photographs in the proof of delivery, and until
     * now University Health could not see one at all: the PDF writer cannot
     * embed an image, and every route in core/files is gated on admin and
     * courier. The photograph existed and its owner could not look at it.
     *
     * A REDIRECT, NOT A PROXY. The bytes go from S3 to the browser and never
     * through this server, which is the same reason uploads are presigned: a
     * photograph of a patient's front door that never touches the application
     * cannot end up in a request log, a heap dump or a crash report.
     *
     * The signed URL lasts five minutes. Pasting one into an email is not a
     * way to share a patient's address with somebody who should not have it,
     * because by the time they open it, it is expired.
     */
    router.get('/orders/:id/photo', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const id = Number(req.params['id']);
        const order = await orderInScope(req, id);
        /* Not found rather than forbidden, for the same reason as the detail
           route: a 403 confirms the delivery exists. */
        if (!order) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const found = await storedDoorstepPhoto(project.id, id);
        if (!found) { res.status(404).json({ error: 'No photograph was taken for this delivery' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        /* Looking at a photograph of a patient's home is reading patient data.
           It is recorded with the file id, so "who looked at this, and when"
           has an answer that does not depend on anybody's memory. */
        await req.audit('client.photo', 'file', String(found.id), { orderId: id });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    /* ------------------------------------------------ identification ----
     *
     * "If the courier form has ID Required stamped, courier is to ask for an
     * ID/DL, take a picture of it and send back to pharmacy." (University
     * Health, 29 September 2026.) This is the sending back.
     *
     * ITS OWN ROUTE, NOT A PARAMETER ON THE ONE ABOVE. A photograph of a
     * government identity document tied by name to a patient receiving a
     * prescription is the most sensitive object this system holds. Reading
     * one should be a deliberate act with its own line in the audit trail,
     * not something that happens because a pharmacist opened a delivery and
     * the page fetched everything attached to it.
     *
     * Same scoping as everything else here: their own pharmacy only, not
     * found rather than forbidden, and a URL that expires in five minutes. */
    router.get('/orders/:id/id-photo', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const id = Number(req.params['id']);
        const order = await orderInScope(req, id);
        if (!order) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const found = await storedDoorstepPhoto(project.id, id, ID_KIND);
        if (!found) { res.status(404).json({ error: 'No identification was photographed for this delivery' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        /* Its own audit action, separate from client.photo, so "who looked at
           a patient's driving licence" is answerable on its own rather than
           by filtering a general photograph log. */
        await req.audit('client.id_photo', 'file', String(found.id), { orderId: id });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    /* ----------------------------------------------- the return form ----
     *
     * THE PROOF THE MEDICATION CAME BACK.
     *
     * A pharmacy's question about a failed delivery is not "where is the
     * photograph of the door" -- it is "where is my medication". The
     * courier has photographed part 3 of the docket, signed at the counter,
     * on every return since the signature came off glass, and no screen
     * anywhere showed it. The picture existed and its owner could not look
     * at it, which is the same hole the doorstep photograph was in before
     * ticket 1.2.8.
     *
     * ITS OWN ROUTE, like identification, because it is a different fact
     * from the handover and belongs in its own audit line: "who checked
     * that a return actually happened" is a question somebody will ask
     * during a dispute, and it should not be answerable only by filtering a
     * general photograph log.
     *
     * A BATCH DOCUMENT, SO IT NAMES OTHER PATIENTS. One sheet covers
     * everything handed back together, and the screen says so. It goes to
     * the covered entity, who are entitled to their own patients' data, and
     * the scope check below is still the pharmacy's own sites only.
     */
    router.get('/orders/:id/return-form', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const id = Number(req.params['id']);
        const order = await orderInScope(req, id);
        if (!order) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const found = await returnPhoto(client, project.id, id);
        if (!found) { res.status(404).json({ error: 'No return form was photographed for this delivery' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        await req.audit('client.return_form', 'file', String(found.id), { orderId: id });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    /* ----------------------------------------------- the attempt photograph */

    router.get('/orders/:id/attempt-photo', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const id = Number(req.params['id']);
        const order = await orderInScope(req, id);
        if (!order) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const found = await attemptPhoto(client, project.id, id);
        if (!found) { res.status(404).json({ error: 'No photograph was taken when this delivery was attempted' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        await req.audit('client.attempt_photo', 'file', String(found.id), { orderId: id });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    /* ------------------------------------------------------ proof of delivery */

    router.get('/orders/:id/pod.pdf', viewer, wrap(async (req, res) => {
        const project = req.project!;
        const { scope, sites } = await scopedSites(req);
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Delivery not found' }); return; }

        const check = await client.execute({
            sql: 'SELECT site_id FROM orders WHERE project_id = ? AND id = ?',
            args: [project.id, id],
        });
        const row = check.rows[0];
        // Same rule as the detail view: not found rather than forbidden.
        if (!row || (!scope.wholeProject && !sites.some((s) => s.id === Number(row['site_id'])))) {
            res.status(404).json({ error: 'Delivery not found' });
            return;
        }

        /* Every courier on the project, because the document names the
               people on its own timeline and they are not known until it is
               built. A dozen rows. */
        const couriers = await client.execute({
            sql: `SELECT u.username FROM users u JOIN memberships m ON m.user_id = u.id
                  WHERE m.project_id = ?`,
            args: [project.id],
        });
        const names = await displayNames(project.id, couriers.rows.map((r) => String(r['username'])));
        /* Looked up before the document is built, because whether a
           photograph exists decides what the document says as well as what it
           carries. */
        const hasPhoto = await hasProofPhoto(client, project.id, id);

        const data = await loadPodData(client, {
            projectId: project.id,
            orderId: id,
            timezone: project.timezone,
            hasPhoto,
            courierName: (username) => names.get(username)?.label ?? '',
            /* Was hardcoded false, which was true before there was a file
               service and became a lie the moment one was configured. The
               document now says what is actually so. */
            photoAvailable: storage.available,
        });
        if (!data) { res.status(404).json({ error: 'Delivery not found' }); return; }

        /* FETCHED HERE, NOT IN pod.ts. That module renders a document; it does
           not reach for a bucket. Keeping the network on this side means the
           renderer stays a pure function of its input, which is why it can be
           tested without a bucket at all.
           A photograph that will not come back is not an error: the page says
           it could not be read and the rest of the document, which is the part
           that proves the handover, still prints. */
        await attachPhotos(client, storage, project.id, id, data);

        await req.audit('client.pod', 'order', String(id), { status: data.status });
        sendPdf(res, renderPod(data), podFilename(id, data.serviceDate, data.deliveryName));
    }));

    return router;
}
