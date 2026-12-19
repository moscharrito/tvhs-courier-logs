/* Orders and their chain of custody.
 *
 *   GET    /api/projects/:pid/uh/orders          staff and couriers, filtered
 *   POST   /api/projects/:pid/uh/orders          staff, manual STAT or ad hoc
 *   GET    /api/projects/:pid/uh/orders/:id      staff and couriers, with the timeline
 *   POST   /api/projects/:pid/uh/orders/:id/events  staff and couriers, then per event type
 *
 * Every status change in the system goes through POST .../events, which asks
 * lifecycle.ts what the event means and refuses anything the transition table
 * does not allow. There is deliberately no endpoint that sets a status
 * directly: a status you can PATCH is a status that will drift away from the
 * custody record that is supposed to explain it.
 *
 * Couriers see and touch only their own assigned orders. That is both the
 * minimum-necessary rule for PHI and the obvious operational one.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { loadPodData, podFilename, renderPod } from './pod';
import { namesFor, displayName, displayPhone } from './people';
import {
    hasProofPhoto, attachPhotos, returnPhoto, returnFormStatus, attemptPhoto, attemptPhotoStatus,
    PROOF_KINDS, ATTEMPT_KIND,
} from './pod-photos';
import { leadScope, leadMaySee } from './lead-scope';
import type { FileStorage } from '../../core/files/storage';
import { priceOrder, flatZoneFor, FLAT_ZONE_SITES } from './order-pricing';
import { sendPdf } from './client-portal';
import { presentHandling, signingInstruction, handlingFlags } from './handling';
import { SIGNATURE_RULES, SERVICE_TYPES } from '../../db/schema/uh';
import { dateIn, instantAt, todayIn } from '../../core/dates';
import { resolveSettings } from '../../core/projects/settings';
import { resolveZone, pricingSettingsFrom } from './pricing';
import { zipZoneMap, scheduleOn, siteZipMileMap, payKey } from './zones';
import { payZoneForMiles } from './driver-pay';
import { dedupeKeyFor, normalizePhone, normalizeZip } from './import-parse';
import { phoneMatch, MIN_PHONE_DIGITS } from './phone-match';
import { sendSpreadsheet, tooManyRows, EXPORT_MAX_ROWS } from '../../core/http/spreadsheet';
import { searchFragment, ORDER_SEARCH_COLUMNS } from './search';
import { recordOrderEvent, insertCustodyEvent } from './order-events';
import { deleteOrders, emptyPlannedRuns, removeObjects, WORKED_STATUSES, DELETE_REASON_MIN } from './order-delete';
import { directionsFor, parseOrigin } from './directions';
import { getConfig } from '../../config';
import {
    availableEvents, dueForNewOrder, evaluateSla, EVENT_RULES, TransitionError,
    CUSTODY_EVENT_TYPES, ORDER_STATUSES,
    type CustodyEventType, type OrderStatus,
} from './lifecycle';

const zipSchema = z.string().trim().regex(/^\d{5}(-\d{4})?$/, 'five digit ZIP, optionally ZIP+4');

/* ───────────────────────────────────────────────────────────────── paging
 *
 * University Health run between five hundred and fifteen hundred deliveries a
 * day across eight pharmacies; the day they quoted us was 1,755 prescriptions,
 * about 875 orders. This list returned at most two hundred rows, capped at
 * five hundred, with nothing in the response to say that more existed. Staff
 * reading a day's work saw under a quarter of it and had no reason to doubt
 * what was on screen.
 *
 * THE SORT KEY IS NORMALISED so it can be compared.
 *
 * The old order was `due_at IS NULL, due_at, id`, which is three expressions
 * and includes a NULL. A cursor has to say "everything after this point", and
 * every comparison against NULL is NULL, so the nulls-last group could never
 * be paged through. COALESCE to a sentinel that sorts after any timestamp
 * gives one comparable key with identical ordering: ISO timestamps begin with
 * a digit, and '~' is above every digit and letter in ASCII.
 */
const DUE_SENTINEL = '~';
/* EXPORTED ONLY SO A TEST CAN ASSERT THE INDEX MATCHES IT.
   drizzle/0075 indexes this exact expression, and an expression index that
   stops matching its query is not an error -- the planner just quietly goes
   back to sorting the whole project in a temp B-tree, which is the thing
   that made every search slow in the first place. See the plan test in
   test/uh-orders-search.test.mjs. */
export const DUE_KEY = `COALESCE(o.due_at, '${DUE_SENTINEL}')`;

/**
 * WHAT EVERY FILTERED QUERY SELECTS FROM, and why it is a constant.
 *
 * filterFor emits SQL against two aliases, not one. Most clauses are
 * `o.something`, but the search box looks at the pharmacy name and emits
 * `s.name LIKE ?` -- so a caller that builds its own FROM and forgets the
 * join gets a WHERE referencing a table it never named.
 *
 * That is not hypothetical. The summary query selected `FROM orders o` with
 * no join from the day the search box was added until 2 December 2026, so
 * GET /summary?q= and POST /search carrying a q both answered
 * "SQLITE_ERROR: no such column: s.name". The list beside them joined and
 * worked perfectly, which is what hid it: the screen fires both at once and
 * fails whole, so a dispatcher typing a reference into Search saw "Could
 * not load orders." and an empty table rather than anything naming a
 * pharmacy column.
 *
 * So the FROM travels with the filters. A new query that uses filterFor and
 * this constant cannot reintroduce it, and one that does not use this
 * constant is the thing to look at first.
 *
 * LEFT, and that is load-bearing rather than cautious. The counts in the
 * header have to be over exactly the set in the table under them -- the
 * module says so twice -- and an inner join would silently drop an order
 * whose site row went missing from one of them and not the other.
 */
const ORDERS_FROM = 'orders o LEFT JOIN sites s ON s.id = o.site_id';

/** The default page. Large enough that a quiet pharmacy needs one request. */
const PAGE_DEFAULT = 200;
/** The most one response may carry. A dispatcher does not read two thousand
 *  rows; a script asking for them is better served by paging. */
const PAGE_MAX = 1000;

/** Where a page stopped: the sort key of its last row. */
interface Cursor { due: string; id: number }

function encodeCursor(row: OrderRow): string {
    const due = row.due_at === null || row.due_at === undefined ? DUE_SENTINEL : String(row.due_at);
    return Buffer.from(JSON.stringify([due, Number(row.id)]), 'utf8').toString('base64url');
}

/** Opaque on the way in: a malformed or hand-edited cursor starts from the
 *  beginning rather than erroring, because the alternative is a dispatch board
 *  that shows a stack trace when somebody edits the address bar. */
function decodeCursor(raw: string | undefined): Cursor | null {
    if (!raw) return null;
    try {
        const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
        if (!Array.isArray(parsed) || parsed.length !== 2) return null;
        const [due, id] = parsed as [unknown, unknown];
        if (typeof due !== 'string' || typeof id !== 'number' || !Number.isInteger(id)) return null;
        return { due, id };
    } catch {
        return null;
    }
}

/* Manual creation is for the non-scheduled work: a STAT call from a pharmacy,
 * or an ad hoc request from a department. Scheduled orders come from a daily
 * list; creating one by hand would sidestep the import's duplicate detection. */
const CreateOrder = z.object({
    siteId: z.number().int().positive(),
    serviceType: z.enum(['stat', 'adhoc']),
    recipientName: z.string().trim().min(1).max(160),
    recipientPhone: z.string().trim().max(40).default(''),
    addressLine: z.string().trim().min(1).max(200),
    addressLine2: z.string().trim().max(200).default(''),
    city: z.string().trim().max(80).default('San Antonio'),
    state: z.string().trim().length(2).default('TX'),
    zip: zipSchema,
    deliveryNotes: z.string().trim().max(500).default(''),
    description: z.string().trim().max(300).default(''),
    quantity: z.number().int().min(1).max(500).default(1),
    signatureRequired: z.boolean().default(true),
    /* Whether there is a patient on the other end. 'facility' is medication
     * moving between two University Health buildings: thirteen a day in their
     * own extract, Discharge and Pavilion to Business Center III. */
    deliveryKind: z.enum(['patient', 'facility']).default('patient'),
    /* WHICH OF OUR OWN BUILDINGS, for a facility transfer. The site code
     * rather than an id, because a dispatcher knows 'bc3' and nobody knows
     * the primary key -- and because a code is what the pharmacies' own
     * paperwork says.
     *
     * Supplying it fills recipient_name and address_line from the site, so
     * the destination stops being a string somebody retypes. Before this,
     * "Business Center III" and "BC3" were different places as far as the
     * database was concerned. */
    destinationSiteCode: z.string().trim().min(1).max(40).optional(),
    /* The earliest the medication is there to collect. "Employee
     * prescription, pickup ready 11AM" (Izy Business, 26 October 2026).
     * Not a deadline: every other time on an order is a moment to beat and
     * this is one to wait for. */
    readyAt: z.string().datetime({ offset: true }).optional(),
    /* The pharmacy's form is stamped ID Required, so the courier must
     * photograph the recipient's identification before this can be recorded
     * as delivered (University Health, 29 September 2026). Defaults false:
     * most deliveries are not stamped, and defaulting the other way would
     * block every ordinary handover on a photograph nobody asked for. */
    idRequired: z.boolean().default(false),
    /* How the pharmacy is handing it over (drizzle/0051). All optional with
       the column defaults, because an order typed in by a dispatcher taking
       a telephone call is the one case where nobody is reading a form. */
    signatureRule: z.enum(SIGNATURE_RULES).default('anyone'),
    authorisedSigners: z.string().trim().max(300).default(''),
    refrigerated: z.boolean().default(false),
    controlled: z.boolean().default(false),
    externalRef: z.string().trim().max(80).default(''),
    /** When the request actually came in. The SLA clock starts here. */
    requestedAt: z.string().datetime({ offset: true }).optional(),
    serviceDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const RecordEvent = z.object({
    type: z.enum(CUSTODY_EVENT_TYPES),
    at: z.string().datetime({ offset: true }).optional(),
    courierUsername: z.string().trim().min(1).max(80).optional(),
    signedName: z.string().trim().min(1).max(160).optional(),
    signatureKey: z.string().trim().max(300).optional(),
    reason: z.string().trim().min(1).max(300).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    packageIds: z.array(z.number().int().positive()).max(500).optional(),
});


/* A courier's phone or a dispatcher's typing can be a little ahead of the
 * server, so a few minutes of skew is tolerated. Beyond that a future
 * timestamp is refused: `received_at` in the future would push the SLA
 * deadline out, and a future delivery time would make an on-time calculation
 * say yes when the answer is no. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

function rejectFuture(at: Date, field: string, res: Response): boolean {
    if (at.getTime() > Date.now() + CLOCK_SKEW_MS) {
        res.status(400).json({ error: 'Invalid request', details: [`${field}: cannot be in the future`] });
        return true;
    }
    return false;
}

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown, res: Response): z.output<S> | null {
    const r = schema.safeParse(body);
    if (r.success) return r.data as z.output<S>;
    res.status(400).json({ error: 'Invalid request', details: r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) });
    return null;
}

interface OrderRow {
    id: number; project_id: number; site_id: number; daily_list_id: number | null;
    external_ref: string; service_type: string; service_date: string;
    recipient_name: string; recipient_phone: string; address_line: string; address_line2: string;
    city: string; state: string; zip: string; delivery_notes: string;
    lat: number | null; lng: number | null; geocode_status: string;
    zone: number | null; out_of_area_miles: number | null; signature_required: number;
    /** THE PHARMACY'S CODE, joined in rather than looked up, and REQUIRED
     *  rather than optional on purpose.
     *
     *  present() needs it to answer what a delivery actually bills at, and
     *  present() is fed from five different queries. An optional field would
     *  have let the three that do not join `sites` -- findOrder's bare
     *  SELECT, the create response, the update response -- compute "no flat
     *  rule applies" in silence and send the ZIP's band as the billing band.
     *  That is the exact bug this is fixing, so the compiler is made to
     *  enumerate the call sites instead of trusting anybody to remember. */
    site_code: string | null;
    /** THE COURIER'S BAND, which is not `zone` above. `zone` is University
     *  Health's bid-table band for the destination ZIP and is what they are
     *  invoiced on; this is the offer letter's distance from the pickup
     *  pharmacy and is what somebody is paid on. 78247 is zone 1 to the
     *  first and fourteen road miles to the second (drizzle/0066). */
    pay_zone: number | null; pay_miles: number | null; pay_basis: string | null;
    /** The pharmacy stamped the form ID Required (drizzle/0038). */
    id_required: number;
    /** How it was handed over (drizzle/0051). See modules/uh/handling.ts. */
    signature_rule: string; authorised_signers: string;
    refrigerated: number; controlled: number;
    delivery_kind: string;
    destination_site_id: number | null;
    ready_at: string | null;
    out_of_area_authorised_by: string;
    out_of_area_authorised_at: string | null;
    out_of_area_reference: string;
    received_at: string; due_at: string | null; pickup_due_at: string | null;
    pickup_at: string | null; arrived_at: string | null; delivered_at: string | null;
    assigned_to_username: string | null; assigned_at: string | null;
    picked_up_by: string; received_by: string; failure_reason: string; returned_at: string | null;
    no_signature_reason: string;
    returned_to_site_id: number | null; returned_by: string;
    dedupe_key: string; status: string; created_at: string | null; updated_at: string | null;
    /** The first attempt, when this row is the second one. Written only by
     *  modules/uh/reattempt.ts. See `present` for why it is reported. */
    reattempt_of_order_id: number | null;
}

const present = (o: OrderRow) => ({
    id: Number(o.id),
    siteId: Number(o.site_id),
    dailyListId: o.daily_list_id === null ? null : Number(o.daily_list_id),
    /* ───────────────────────── WHICH DOOR THIS ORDER CAME IN THROUGH.
     *
     * These two travel with `dailyListId` above because the three of them
     * are one fact between them, and only together: a list id means a
     * spreadsheet import, a reattempt id means the driver-failed button,
     * and neither set means somebody typed it into the manual form.
     *
     * ADDED 1 DECEMBER 2026 FOR duplicate-deliveries.mjs, which could find
     * a duplicate and not say how it was made -- so the report named the
     * money and could not name the cause, and every fix proposed off it
     * was a guess about which door. The note above that script's grouping
     * says it keys on recipient and address rather than on the reattempt
     * column precisely BECAUSE this endpoint did not carry it; that reason
     * is now gone, and the grouping stays as it is for the better reason
     * it also gives, which is that it catches a duplicate however it arose.
     *
     * `createdAt` is here for the same question and is not `receivedAt`
     * beside it. receivedAt is when the pharmacy handed the medication
     * over -- a fact about the delivery, backdated freely on an import --
     * and this is when the ROW was written. The gap between them is the
     * whole signal: a duplicate born an hour after a driver recorded the
     * original is dispatch re-typing an order they could not edit, and one
     * born in the same second is a list entered twice or a double submit.
     *
     * No new disclosure. The client portal has reported the reattempt link
     * to pharmacies since 4 November (client-portal.ts), and an order id
     * and a row timestamp say nothing about a patient. */
    reattemptOfOrderId: o.reattempt_of_order_id === null || o.reattempt_of_order_id === undefined
        ? null
        : Number(o.reattempt_of_order_id),
    createdAt: o.created_at ?? null,
    externalRef: o.external_ref,
    serviceType: o.service_type,
    serviceDate: o.service_date,
    recipientName: o.recipient_name,
    recipientPhone: o.recipient_phone,
    address: [o.address_line, o.address_line2].filter(Boolean).join(', '),
    addressLine: o.address_line,
    addressLine2: o.address_line2,
    city: o.city,
    state: o.state,
    zip: o.zip,
    deliveryNotes: o.delivery_notes,
    zone: o.zone === null ? null : Number(o.zone),
    /* ── WHAT IT BILLS AT, WHICH IS NOT ALWAYS THE ZIP'S BAND ─────────
     *
     * `zone` above is the destination ZIP's band off the bid table, and it
     * stays exactly that: the pay row is measured against it, geocoding
     * fills it, and rewriting the column would destroy the record of what
     * the address actually mapped to.
     *
     * But a pharmacy can bill flat regardless of it -- BC3 despatches by
     * FedEx, so its patient addresses are identification and not a
     * destination -- and until now nothing told a screen that. The order
     * page drew `zone` under the heading "Zone (billing)" while the charges
     * table under it, priced by the same function the invoice uses, said
     * Zone 1. Two answers, one page, and the hospital only ever sees one of
     * them.
     *
     * So the server answers it once, here, from the rule in
     * order-pricing.ts. `zipZone` is kept alongside so the screen can show
     * the band it would otherwise have billed rather than quietly swapping
     * one number for another. */
    billingZone: ((): {
        zone: number | null; flat: boolean; zipZone: number | null; because: string;
    } => {
        const zipZone = o.zone === null || o.zone === undefined ? null : Number(o.zone);
        const flat = flatZoneFor(o.site_code ?? null, o.service_date);
        return flat === null
            ? { zone: zipZone, flat: false, zipZone, because: '' }
            : { zone: flat.zone, flat: true, zipZone, because: flat.because };
    })(),
    /* SENT BESIDE `zone` AND NEVER INSTEAD OF IT. A screen showing one
       unlabelled "Zone 1" is how a fourteen-mile stop was paid the bottom
       rate for a week, and the order page is where somebody goes to argue
       about exactly that. Null means the pharmacy-and-ZIP pair has no
       measured distance yet, which the screen has to say rather than
       falling back to the billing band in silence. */
    payZone: o.pay_zone === null || o.pay_zone === undefined ? null : Number(o.pay_zone),
    payMiles: o.pay_miles === null || o.pay_miles === undefined ? null : Number(o.pay_miles),
    payBasis: o.pay_basis ?? null,
    outOfAreaMiles: o.out_of_area_miles === null ? null : Number(o.out_of_area_miles),
    geocodeStatus: o.geocode_status,
    /* Through the shared presenter, which also carries signatureRequired
       and idRequired, so the dispatcher's page cannot describe a handover
       differently from the courier's screen or the proof of delivery. */
    ...presentHandling(o),
    signingInstruction: signingInstruction(presentHandling(o), o.recipient_name),
    handlingFlags: handlingFlags(presentHandling(o)),
    deliveryKind: String(o.delivery_kind ?? 'patient'),
    /* Which of our own buildings a transfer is going to, and the earliest
       it is there to collect. Both null on a patient delivery, which is
       every row but about thirteen a day. The run screen shows readyAt so
       a courier is not sent to Pavilion at a quarter past ten for employee
       prescriptions that do not exist until eleven. */
    destinationSiteId: o.destination_site_id ?? null,
    readyAt: o.ready_at ?? null,
    /* Addendum 2 clause 9. A destination outside every zone is a zone of
       null, and it may not be driven or billed until University Health have
       said yes. Reported on every order so a board can show the ones waiting
       rather than a dispatcher finding out from an invoice. */
    /* NULL ONCE A FLAT RULE COVERS IT. A delivery billing zone 1 with no
       mileage is not outside a priced zone, whatever its ZIP mapped to, and
       a board showing it as one is a board sending somebody to chase an
       authorisation that cannot change a figure. */
    outOfArea: o.zone !== null || flatZoneFor(o.site_code ?? null, o.service_date) !== null ? null : {
        authorised: o.out_of_area_authorised_at !== null,
        authorisedBy: String(o.out_of_area_authorised_by ?? ''),
        authorisedAt: o.out_of_area_authorised_at,
        reference: String(o.out_of_area_reference ?? ''),
    },
    status: o.status,
    receivedAt: o.received_at,
    dueAt: o.due_at,
    pickupDueAt: o.pickup_due_at,
    pickupAt: o.pickup_at,
    arrivedAt: o.arrived_at,
    deliveredAt: o.delivered_at,
    returnedAt: o.returned_at,
    returnedToSiteId: o.returned_to_site_id === null ? null : Number(o.returned_to_site_id),
    returnedBy: o.returned_by,
    assignedTo: o.assigned_to_username,
    assignedAt: o.assigned_at,
    pickedUpBy: o.picked_up_by,
    receivedBy: o.received_by,
    /* WHY NOBODY SIGNED, and the only thing that tells a doorstep drop from
       a handover with nobody's name on it (16 December 2026).
     *
     * Both leave `received_by` empty, and until the delivery screen started
     * chasing a missing name that difference cost nothing. Now it decides
     * what the stop is chased FOR: a doorstep delivery has nobody to name
     * by definition and wants its photograph, a handover wants the person.
     * Getting it wrong means nagging a driver for a name that cannot
     * exist, which is how a warning becomes wallpaper. */
    noSignatureReason: o.no_signature_reason,
    failureReason: o.failure_reason,
    sla: evaluateSla({
        status: o.status as OrderStatus,
        dueAt: o.due_at ? new Date(o.due_at) : null,
        arrivedAt: o.arrived_at ? new Date(o.arrived_at) : null,
        deliveredAt: o.delivered_at ? new Date(o.delivered_at) : null,
    }),
});

export function createOrdersRouter(
    { client, storage }: { client: Client; storage: FileStorage },
): Router {
    const router = Router({ mergeParams: true });
    const staff = requireProjectRole('admin');
    /* ─────────────────────────────────────────────────────────────────────
     * TAKING A STAT BY PHONE IS DISPATCH.
     *
     * `lead` is the contract's dispatcher since 7.20 and took the daily list
     * on 7 November; a pharmacy ringing to say "this one has to go now" is
     * the same job arriving by a different route, and queueing it behind an
     * administrator means the order is typed late or not at all.
     *
     * DELETING ONE TOO, from 7 November. It was held back a day on the
     * argument that creating work is recoverable and destroying it is not,
     * which is true and was the wrong place to draw the line: the order
     * dispatch most needs to remove is the one dispatch just mistyped, and
     * making them ring an administrator to undo their own typo is how a
     * wrong STAT stays on a board. The protections that matter are the ones
     * on the act itself -- two steps on the screen, the row named in the
     * confirmation, and an audit line recording who, what and why that
     * outlives everything it describes.
     *
     * THE SCOPE CHECK IS NEW AND HAD TO BE. This handler only ever asked
     * whether the site belonged to the PROJECT, which was enough while the
     * one role that could reach it saw every counter anyway. Opening it to
     * a lead without more would have let a lead named on three counters
     * take an order for the other five -- a guard widened into a hole,
     * because the narrowing that made the old guard safe lived in the
     * guard itself. leadMaySee now says, below, which counters are theirs.
     */
    const dispatch = requireProjectRole('admin', 'lead');
    /* Reading an order means reading a patient's name and address. Couriers
     * are included and then narrowed to their own work further down; a client
     * viewer is not, because this endpoint is the whole project and their view
     * of their own pharmacy is the portal (ticket 3.1). */
    /* A lead reads their own pharmacies' work. Every query behind this guard
       is scoped by leadScope or leadMaySee; the guard only says who may
       knock. */
    const readers = requireProjectRole('admin', 'lead', 'courier');
    /* Everyone who may record any event at all. Which event is a second
     * question, answered per type below against EVENT_RULES. */
    /* 'lead' carries a load when a driver does not turn up. See the note
       on `operate` in modules/uh/stop.ts for why one person cannot have a
       second login for it. */
    const records = requireProjectRole('admin', 'lead', 'courier');

    const roleOf = (req: Request) => req.membership?.role ?? '';
    const isCourier = (req: Request) => roleOf(req) === 'courier';

    async function findOrder(projectId: number, id: number): Promise<OrderRow | null> {
        /* o.* AND THE PHARMACY'S CODE. A bare SELECT * was enough while
           present() only echoed columns; it answers what a delivery bills
           at now, and that needs to know which counter it came from. */
        const rs = await client.execute({
            sql: `SELECT o.*, s.code AS site_code FROM ${ORDERS_FROM} WHERE o.project_id = ? AND o.id = ?`,
            args: [projectId, id],
        });
        const r = rs.rows[0];
        return r ? (Object.fromEntries(Object.entries(r)) as unknown as OrderRow) : null;
    }

    /** Load an order, 404 if it is not this project's, 403 if a courier is
     *  reaching for one that is not theirs. */
    async function loadOr404(req: Request, res: Response): Promise<OrderRow | null> {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Order not found' }); return null; }
        const order = await findOrder(req.project!.id, id);
        if (!order) { res.status(404).json({ error: 'Order not found' }); return null; }
        if (isCourier(req) && order.assigned_to_username !== (req.session.user?.username ?? null)) {
            res.status(403).json({ error: 'That order is not assigned to you' });
            return null;
        }
        /* 404, not 403, for a lead reaching outside their pharmacies. A 403
           confirms the order exists, which is the one bit a lead at another
           site should not learn by guessing ids. The courier case above says
           403 because they were told the id by us in the first place. */
        if (!leadMaySee(req, order.site_id === null ? null : Number(order.site_id))) {
            res.status(404).json({ error: 'Order not found' });
            return null;
        }
        return order;
    }

    /* -------------------------------------------------------------- create */

    router.post('/', dispatch, wrap(async (req, res) => {
        const body = parse(CreateOrder, req.body, res);
        if (!body) return;

        const project = req.project!;
        const siteRs = await client.execute({
            sql: 'SELECT id, code FROM sites WHERE project_id = ? AND id = ?',
            args: [project.id, body.siteId],
        });
        const site = siteRs.rows[0];
        if (!site) { res.status(404).json({ error: 'Site not found in this project' }); return; }

        /* WHOSE COUNTER THIS IS. An administrator passes through; a lead
           gets the pharmacies their membership names, which is the same
           rule every read on this router already follows. 403 rather than
           404 because the site is not a secret -- a dispatcher knows the
           pharmacy exists, they are simply not the person who takes its
           orders, and telling them that is actionable. */
        if (!leadMaySee(req, Number(site['id']))) {
            res.status(403).json({
                error: 'That pharmacy is not one this account takes orders for.',
                code: 'order.siteNotYours',
            });
            return;
        }

        /* ───────────────────────────── where a facility transfer is going
         *
         * Resolved before anything is written, so a code nobody recognises
         * is a refusal rather than an order with a destination that does
         * not exist. The recipient name and address come FROM THE SITE and
         * not from the request: that is the whole point of referencing one.
         * Two spellings of the same building were two buildings, and the
         * only way to count the Pavilion-to-BC3 leg was to guess at them. */
        let destination: { id: number; name: string; addressLine: string } | null = null;
        if (body.destinationSiteCode !== undefined) {
            if (body.deliveryKind !== 'facility') {
                res.status(400).json({
                    error: 'A destination site is for a facility transfer. A patient delivery goes to an address.',
                    code: 'order.destinationNeedsFacility',
                });
                return;
            }
            const rs = await client.execute({
                sql: 'SELECT id, name, address_line FROM sites WHERE project_id = ? AND code = ?',
                args: [project.id, body.destinationSiteCode.toLowerCase()],
            });
            const row = rs.rows[0];
            if (!row) {
                res.status(404).json({
                    error: `No site in this project has the code "${body.destinationSiteCode}".`,
                    code: 'order.destinationUnknown',
                });
                return;
            }
            if (Number(row['id']) === Number(site['id'])) {
                /* Pavilion to Pavilion is somebody picking the wrong code,
                   and it would make a run with a stop at its own origin. */
                res.status(400).json({
                    error: 'A transfer cannot be delivered to the site it came from.',
                    code: 'order.destinationIsOrigin',
                });
                return;
            }
            destination = {
                id: Number(row['id']),
                name: String(row['name']),
                addressLine: String(row['address_line']),
            };
        }

        const receivedAt = body.requestedAt ? new Date(body.requestedAt) : new Date();
        if (rejectFuture(receivedAt, 'requestedAt', res)) return;
        // The day the work belongs to, where the work happens. A STAT call
        // taken at 7:30pm in San Antonio belongs to that day, not to the
        // next one, which is what a UTC date would have said.
        const serviceDate = body.serviceDate ?? dateIn(receivedAt, project.timezone);
        const settings = resolveSettings(project.settings);

        /* ── THE DEADLINE FOLLOWS THE DAY THE WORK IS FOR ──────────────
         *
         * `serviceDate` has been accepted here since the import path needed
         * it, and until 16 November nothing but imports ever sent one: an
         * order taken by hand was always for today, so measuring its
         * deadline from "now" and measuring it from "the day it belongs to"
         * were the same arithmetic and nobody had to choose.
         *
         * The STAT/ad hoc form now has a date on it, and they stop being
         * the same. An order dated Thursday and timed from now is due two
         * hours from THIS morning -- so it reads as overdue for three days,
         * and the unclaimed sweep, which escalates to dispatch 45 minutes
         * before a deadline, would raise Thursday's delivery today. A
         * dispatcher being paged about work that is not late is how a
         * dispatcher learns to ignore the pager.
         *
         * So for any other day the window runs from the start of business
         * ON that day. 07:00 is not invented for this: it is
         * pricing.afterHoursEnd, the hour Addendum 1 uses to close the
         * after-hours window, so the deadline and the surcharge agree about
         * when the day begins. A STAT dated tomorrow is due 09:00 tomorrow.
         *
         * `received_at` is NOT moved. That column is a fact -- the moment
         * somebody picked up the telephone -- and it is what the custody
         * record and any dispute are read against. Only the deadline moves,
         * because only the deadline is a promise about a day.
         *
         * BACKDATING IS ALLOWED AND DELIBERATELY UNRESTRICTED. An order
         * entered for a past day gets that day's deadline, which will
         * usually read as missed, and that is the honest answer: the work
         * was late, or it was never on a clock anybody was watching. It
         * also lands in that day's invoice period and that month's
         * completion rate, which is the point of being able to record it.
         */
        const today = dateIn(receivedAt, project.timezone);
        const [bh, bm] = settings.pricing.afterHoursEnd.split(':').map(Number);
        const clockFrom = serviceDate === today
            ? receivedAt
            : instantAt(serviceDate, bh ?? 7, bm ?? 0, project.timezone);
        const due = dueForNewOrder(body.serviceType, clockFrom, settings);

        const zip = normalizeZip(body.zip);
        const zone = resolveZone(zip, await zipZoneMap(client, project.id, serviceDate));
        /* AND THE OTHER ZONE, WHICH IS A DIFFERENT NUMBER ON PURPOSE.
         *
         * `zone` above is what University Health are invoiced on: the
         * destination ZIP's band in Bid Table BT-89AO. `payZone` is what the
         * courier is paid on: the offer letter's mile band, measured from
         * the counter they collect from. The same stop can be zone 1 to UH
         * and zone 2 to the driver and both are correct -- 78247 is zone 1
         * on the bid table and fourteen road miles from Medical Drive.
         *
         * Frozen here for the same reason `zone` is: a correction to the
         * distance table must never move pay that has already been settled.
         * Null when the pair has not been measured, which driver-pay.ts
         * reports as unmeasured rather than paying the bottom band. */
        const pay = (await siteZipMileMap(client, project.id, serviceDate))
            .get(payKey(Number(site['id']), zip));
        const payZone = payZoneForMiles(pay?.miles ?? null);
        const dedupeKey = dedupeKeyFor({
            externalRef: body.externalRef, recipientName: body.recipientName,
            addressLine: body.addressLine, zip,
        });

        const orderRs = await client.execute({
            sql: `INSERT INTO orders
                    (project_id, site_id, daily_list_id, external_ref, service_type, service_date,
                     recipient_name, recipient_phone, address_line, address_line2, city, state, zip,
                     delivery_notes, zone, pay_zone, pay_miles, pay_basis, signature_required, id_required,
                     signature_rule, authorised_signers, refrigerated, controlled,
                     received_at, due_at, dedupe_key,
                     delivery_kind, destination_site_id, ready_at, status)
                  VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready') RETURNING *`,
            args: [
                project.id, Number(site['id']), body.externalRef, body.serviceType, serviceDate,
                /* FROM THE SITE when there is one. See the resolution above:
                   a referenced building spells its own name. */
                destination ? destination.name : body.recipientName,
                normalizePhone(body.recipientPhone),
                destination ? destination.addressLine : body.addressLine, body.addressLine2,
                body.city, body.state.toUpperCase(), zip, body.deliveryNotes,
                                zone as InValue,
                /* The courier's band, its measured distance and which kind of
                   mile it is. The distance travels with the band because a band
                   on its own cannot be argued with, and this is the first
                   number on the order somebody gets paid from. */
                payZone as InValue, (pay?.miles ?? null) as InValue, (pay?.basis ?? null) as InValue,
                body.signatureRequired ? 1 : 0,
                /* NOBODY AT A GOODS-IN DESK CAN PRODUCE A PATIENT'S ID.
                   Forced off for a transfer rather than refused, because the
                   flag arrives from a pharmacy's own list and rejecting their
                   file over it would stop the day. */
                body.deliveryKind === 'facility' ? 0 : (body.idRequired ? 1 : 0),
                /* Same reasoning as the ID flag above for a facility
                   transfer: there is no patient at a goods-in desk, so
                   "only the patient may sign" cannot be satisfied and is
                   forced back to the ordinary rule rather than refused. */
                body.deliveryKind === 'facility' ? 'anyone' : body.signatureRule,
                body.authorisedSigners, body.refrigerated ? 1 : 0, body.controlled ? 1 : 0,
                receivedAt.toISOString(),
                due.dueAt ? due.dueAt.toISOString() : null, dedupeKey,
                body.deliveryKind,
                destination ? destination.id : null,
                body.readyAt ?? null,
            ],
        });
        /* THE PHARMACY'S CODE CARRIED IN BY HAND, because this row came from
           an INSERT ... RETURNING on `orders` alone and there is no join to
           take it from. `site` is right here in scope.

           Spelled out because the cast below would have swallowed its
           absence: `as unknown as OrderRow` silences the compiler, so a
           manual BC3 order would have answered this 201 with the ZIP's band
           under the heading "Zone (billing)" while every other screen said
           Zone 1. The required field on OrderRow catches the queries; only
           reading the code catches a cast. */
        const created = {
            ...Object.fromEntries(Object.entries(orderRs.rows[0]!)),
            site_code: String(site['code']),
        } as unknown as OrderRow;

        await client.execute({
            sql: `INSERT INTO packages (project_id, order_id, description, quantity, signature_required)
                  VALUES (?, ?, ?, ?, ?)`,
            args: [project.id, Number(created.id), body.description, body.quantity, body.signatureRequired ? 1 : 0],
        });

        // A manual order goes straight to the board, so it is born 'ready'
        // rather than 'pending': there is no list to release it from.
        await insertCustodyEvent(client, {
            projectId: project.id, orderId: Number(created.id),
            type: 'created', at: receivedAt, actor: req.session.user?.username ?? '',
            fromStatus: '', toStatus: 'ready',
            reason: `Created by hand as ${body.serviceType}.`,
        });

        // Counts and ids only: no recipient, no address.
        await req.audit('order.create', 'order', String(created.id), {
            siteId: Number(site['id']), siteCode: String(site['code']),
            serviceType: body.serviceType, serviceDate, zone: zone ?? 0, manual: true,
        });

        res.status(201).json({ ...present(created), packages: [{ description: body.description, quantity: body.quantity }] });
    }));

    /* --------------------------------------------------------------- events */

    /* Two gates, because this one endpoint records every kind of event.
     *
     * The outer one is middleware and refuses anybody who may not record an
     * event at all: a client viewer is turned away here, before a body is read
     * or an order is looked up. The inner one is per event type, because only
     * staff may release or assign. Before ticket 4.2 there was no outer gate,
     * and a client viewer probing order ids was answered 404 rather than 403,
     * which told them which ids exist. */
    router.post('/:id/events', records, wrap(async (req, res) => {
        /* The type decides the role, so this check cannot be middleware. It
           still comes before the order is loaded: refuse first, then look. */
        const body = parse(RecordEvent, req.body, res);
        if (!body) return;

        const rule = EVENT_RULES[body.type];
        const role = roleOf(req);
        if (!rule.roles.includes(role)) {
            res.status(403).json({ error: `Recording "${body.type}" needs the role: ${rule.roles.join(' or ')}` });
            return;
        }

        const order = await loadOr404(req, res);
        if (!order) return;

        const project = req.project!;
        const settings = resolveSettings(project.settings);
        const at = body.at ? new Date(body.at) : new Date();
        if (rejectFuture(at, 'at', res)) return;

        // A courier can only be assigned work they are actually a member for.
        if (body.type === 'assigned' && body.courierUsername) {
            const rs = await client.execute({
                sql: `SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id
                      WHERE u.username = ? AND m.project_id = ?`,
                args: [body.courierUsername, project.id],
            });
            if (!rs.rows[0]) {
                res.status(400).json({ error: 'Invalid request', details: [`courierUsername: not a member of this project`] });
                return;
            }
        }

        let applied;
        try {
            applied = await recordOrderEvent(client, {
                projectId: project.id,
                order,
                actor: req.session.user?.username ?? '',
                settings,
                /* ── THE ROUTE DECIDES THIS, because it is the only layer
                   here that knows the role: lifecycle.ts is not told who
                   anybody is and order-events.ts deliberately does no
                   authorisation. An administrator undoing a recorded
                   delivery is not made to explain it (18 December 2026);
                   a lead still is, because what that question protects is
                   the driver whose pay goes with the stop. */
                reasonNotRequired: role === 'admin',
                event: {
                    type: body.type, at,
                    ...(body.courierUsername !== undefined ? { courierUsername: body.courierUsername } : {}),
                    ...(body.signedName !== undefined ? { signedName: body.signedName } : {}),
                    ...(body.signatureKey !== undefined ? { signatureKey: body.signatureKey } : {}),
                    ...(body.reason !== undefined ? { reason: body.reason } : {}),
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    ...(body.packageIds !== undefined ? { packageIds: body.packageIds } : {}),
                },
            });
        } catch (err) {
            if (err instanceof TransitionError) {
                res.status(409).json({
                    error: err.message,
                    code: err.code,
                    status: order.status,
                    allowed: availableEvents(order.status as OrderStatus, [role]),
                });
                return;
            }
            throw err;
        }
        const packageIds = body.packageIds ?? [];

        // The audit trail records that a transition happened, not who signed:
        // the signature lives in custody_events, which is the PHI-bearing one.
        await req.audit('order.event', 'order', String(order.id), {
            type: body.type, from: order.status, to: applied.toStatus,
            statusChanged: applied.statusChanged,
            packages: packageIds.length,
        });

        const updated = (await findOrder(project.id, Number(order.id)))!;
        res.status(201).json({
            order: present(updated),
            event: { type: body.type, at: at.toISOString(), from: order.status, to: applied.toStatus },
            allowed: availableEvents(applied.toStatus, [role]),
        });
    }));


    /* What an order bills at lives in order-pricing.ts, so that the quote on
     * this screen and the charge on the invoice come from one function and
     * cannot drift apart. */

    /* ---------------------------------------------------------------- reads */

    /* The filters the staff screen offers, in one place so the list and the
     * summary count exactly the same set. A courier's clause is added last
     * and cannot be widened by a query parameter. */
    /* ── WHO THE DISPATCHER MEANT ─────────────────────────────────────────
     *
     * The Courier box matched `assigned_to_username = ?`, exactly and case
     * sensitively, against a column holding usernames -- while the list
     * beside it printed NAMES. So a dispatcher reading "Rosa Delacroix" off
     * a row and typing it into the box filtering that same list got an empty
     * table, and so did "Rosa", because the username is `rosa`. The
     * filter was answering a question nobody had asked.
     *
     * Resolved against `users` instead: an exact username first, so typing a
     * username still means that one account and nothing else, and only when
     * there is no such account does it fall back to a substring of either
     * the username or the name. Several matches are all included -- this is
     * a filter, not a login, and narrowing "mar" to one of two Marias by
     * guessing would be worse than showing both.
     *
     * NOBODY MATCHING IS NOT NO FILTER. A name with no account returns an
     * empty list rather than every order on the contract: silently dropping
     * an unmatched filter is how a dispatcher reads "2962 orders" as the
     * answer to "what has Rosa got". */
    /** What the Courier box resolved to, so an empty table can say which
     *  kind of empty it is. Staff identifiers only. */
    interface CourierMatch { typed: string; exact: boolean; usernames: string[] }

    /* A literal somebody typed, as a LIKE pattern. The escape matters: a
       name with an underscore in it would otherwise match any character. */
    const likePattern = (text: string) => `%${text.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

    async function couriersMatching(text: string): Promise<{ exact: boolean; usernames: string[] }> {
        const wanted = text.trim();
        if (wanted === '') return { exact: false, usernames: [] };

        const exact = await client.execute({
            /* COLLATE NOCASE because `=` is case sensitive in SQLite and a
               dispatcher types Rosa as often as rosa. */
            sql: 'SELECT username FROM users WHERE username = ? COLLATE NOCASE',
            args: [wanted],
        });
        if (exact.rows.length > 0) {
            return { exact: true, usernames: exact.rows.map((r) => String(r['username'])) };
        }

        /* LIKE is already case insensitive for ASCII in SQLite, so no
           COLLATE here. The escape matters: a name with an underscore in it
           would otherwise match any single character. */
        const like = likePattern(wanted);
        const rs = await client.execute({
            sql: `SELECT username FROM users
                  WHERE username LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\'
                  LIMIT 200`,
            args: [like, like],
        });
        return { exact: false, usernames: rs.rows.map((r) => String(r['username'])) };
    }

    /* The filters, read from somewhere that is NOT always the query string.
     *
     * `source` exists for one reason: a patient's name may be searched for
     * and may not appear in a URL. See the POST /search route below. Every
     * other filter behaves identically whichever way it arrived. */
    async function filterFor(
        req: Request,
        source?: Record<string, unknown>,
    ): Promise<{ where: string[]; args: InValue[]; applied: string[]; courierMatch?: CourierMatch }> {
        const fromBody = source !== undefined;
        const q = (source ?? req.query) as Record<string, string | undefined>;
        /* ── WHY THE TABLE IS EMPTY, WHICH IS NOT THE SAME QUESTION ────────
         *
         * "No orders match these filters" is true of two completely
         * different situations and a dispatcher cannot tell them apart:
         * nobody is called that, or somebody is and has nothing on. The
         * first is a typo to correct, the second is an answer. Three people
         * in a row read the first as a broken filter, which is fair -- the
         * screen gave them nothing to read it any other way.
         *
         * So the resolution travels back with the page. Usernames and the
         * names of staff, never anything of a patient's. */
        let courierMatch: CourierMatch | undefined;
        const where: string[] = ['o.project_id = ?'];
        const args: InValue[] = [req.project!.id];
        const applied: string[] = [];

        if (q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])) { where.push('o.service_date = ?'); args.push(q['serviceDate']); applied.push('serviceDate'); }
        if (q['from'] && /^\d{4}-\d{2}-\d{2}$/.test(q['from'])) { where.push('o.service_date >= ?'); args.push(q['from']); applied.push('from'); }
        if (q['to'] && /^\d{4}-\d{2}-\d{2}$/.test(q['to'])) { where.push('o.service_date <= ?'); args.push(q['to']); applied.push('to'); }
        if (q['siteId']) { where.push('o.site_id = ?'); args.push(Number(q['siteId'])); applied.push('siteId'); }
        if (q['status'] && (ORDER_STATUSES as readonly string[]).includes(q['status'])) { where.push('o.status = ?'); args.push(q['status']); applied.push('status'); }
        /* ONE LEVEL OR SEVERAL. `serviceType=stat` is what every caller sent
           until the ad hoc screen wanted "the orders somebody typed by
           hand", which is STAT AND ad hoc and is not expressible as one
           value. A comma list keeps the single-value form working exactly
           as before and costs one split.

           Unknown names are dropped rather than passed through: an
           unrecognised level would otherwise become `service_type = 'xyz'`
           and return an empty list, which reads as "there are none" rather
           than "you asked for something that does not exist". If nothing in
           the list is recognised the filter is not applied at all. */
        if (q['serviceType']) {
            const levels = String(q['serviceType']).split(',')
                .map((v) => v.trim())
                .filter((v) => (SERVICE_TYPES as readonly string[]).includes(v));
            if (levels.length === 1) {
                where.push('o.service_type = ?'); args.push(levels[0]!); applied.push('serviceType');
            } else if (levels.length > 1) {
                where.push(`o.service_type IN (${levels.map(() => '?').join(',')})`);
                args.push(...levels);
                applied.push('serviceType');
            }
        }
        /* ── WHAT THE PACKAGE IS, WHICH IS NOT WHAT THE SERVICE LEVEL IS ──
         *
         * Asked for on 2 December 2026, to answer two questions that were
         * being worked out by eye off an exported spreadsheet: which fridge
         * items came back to a pharmacy, and which controlled items were
         * not delivered.
         *
         * SEPARATE FROM serviceType ABOVE even though the screen offers
         * both from one dropdown, because they are different facts about a
         * row and the database holds them that way. A STAT delivery can be
         * refrigerated; `service_type` has one value and these are two
         * independent booleans (drizzle/0051). Folding them into the
         * service level would make "STAT" and "Fridge" mutually exclusive
         * in the data, which they are not, and would corrupt every invoice
         * line that reads service_type.
         *
         * The dropdown being one control is a screen decision and reaches
         * only as far as the screen: here they are their own parameter, so
         * `?serviceType=stat&handling=refrigerated` is a question anybody
         * can ask of the API and of the export, and the day somebody wants
         * that pair in the UI nothing underneath has to change.
         *
         * A COMMA LIST ORs, matching serviceType beside it: `refrigerated,
         * controlled` is "everything that needs special handling", which is
         * what somebody listing a comma list means. The intersection is not
         * expressible and deliberately so -- a dispatcher wanting cold
         * controlled items wants the controlled list, which is short.
         *
         * Unknown names are dropped rather than passed through, for the
         * reason written above serviceType: an unrecognised flag would
         * otherwise become an empty list, which reads as "there are none"
         * rather than "you asked for something that does not exist". */
        if (q['handling']) {
            const columns: Record<string, string> = {
                refrigerated: 'o.refrigerated',
                controlled: 'o.controlled',
            };
            const wanted = [...new Set(String(q['handling']).split(',').map((v) => v.trim()))]
                .filter((v) => v in columns)
                .map((v) => columns[v]!);
            if (wanted.length > 0) {
                where.push(`(${wanted.map((c) => `${c} = 1`).join(' OR ')})`);
                applied.push('handling');
            }
        }
        if (q['assignedTo'] === 'unassigned') { where.push('o.assigned_to_username IS NULL'); applied.push('assignedTo'); }
        else if (q['assignedTo']) {
            const typed = String(q['assignedTo']).trim();
            const { exact, usernames } = await couriersMatching(typed);
            courierMatch = { typed, exact, usernames: [...usernames] };
            if (exact) {
                /* A username typed in full means that one account and nothing
                   else. Widening it to everybody it is a substring of would
                   quietly change the answer to a pay question. */
                where.push(`o.assigned_to_username IN (${usernames.map(() => '?').join(',')})`);
                args.push(...usernames);
            } else {
                /* ── AND THE COLUMN THE LIST ACTUALLY PRINTS FROM ──────────
                 *
                 * Everything above goes through `users`, which is right when
                 * a courier has a name on file and useless when they do not:
                 * displayName falls back to the raw username, so the Courier
                 * column can be showing a string the users lookup never
                 * returns -- an account with no name, a renamed one, an
                 * assignment left on an order after the account went. Typing
                 * exactly what the row shows then found nothing, which is
                 * what was reported from production on 10 November after the
                 * first fix had already deployed.
                 *
                 * So the order's own column is matched as well. The filter
                 * now answers for the text a dispatcher can SEE, with no
                 * join standing between the two.
                 *
                 * Still not "no filter" when nothing matches: both clauses
                 * are real conditions, so an unknown name returns an empty
                 * list rather than the whole contract. */
                const clauses = ["o.assigned_to_username LIKE ? ESCAPE '\\'"];
                const theseArgs: InValue[] = [likePattern(typed)];
                if (usernames.length > 0) {
                    clauses.push(`o.assigned_to_username IN (${usernames.map(() => '?').join(',')})`);
                    theseArgs.push(...usernames);
                }
                where.push(`(${clauses.join(' OR ')})`);
                args.push(...theseArgs);
            }
            applied.push('assignedTo');
        }
        /* ── A PATIENT'S NAME, AND ONLY FROM A REQUEST BODY ────────────────
         *
         * Asked for on 10 November: dispatch take calls from patients who
         * give a name and not a prescription number. The reason this screen
         * refused it is still true and is printed on the screen -- a name
         * typed into a filter ends up in a URL, and URLs reach browser
         * history, proxies, referrers and every access log on the way.
         *
         * So the capability is here and the URL is not: honoured only when
         * it arrived in a body, never from req.query. A ?recipientName= on
         * the GET is ignored rather than served, so no link, bookmark or
         * pasted address can ever carry one.
         *
         * The audit trail records that the filter was USED, never its value:
         * `applied` holds names of filters, and the search term is not one
         * of the things written down. */
        if (fromBody && typeof q['recipientName'] === 'string' && q['recipientName'].trim() !== '') {
            const wanted = q['recipientName'].trim().replace(/[%_\\]/g, (c) => `\\${c}`);
            where.push("o.recipient_name LIKE ? ESCAPE '\\'");
            args.push(`%${wanted}%`);
            applied.push('recipientName');
        }
        /* ── OR THE NUMBER THEY ARE RINGING FROM ───────────────────────────
         *
         * Asked for on 11 December. The same call as the one above: a
         * patient rings dispatch about a delivery. Some of them read out a
         * name, and the ones who cannot -- a relative calling on their
         * behalf, a name we hold a different spelling of, a number that
         * rang us and said nothing -- leave the caller ID as the only key
         * in the room.
         *
         * EVERY WORD OF THE RULE ABOVE APPLIES UNCHANGED. A telephone
         * number identifies a patient as surely as their name does, so this
         * is body-only too: a ?recipientPhone= on the GET is ignored rather
         * than served, and no link, bookmark or pasted address can carry
         * one. `applied` records that the filter was USED and never its
         * value. sort.ts says the same thing at greater length about why
         * the sorting bench is a POST.
         *
         * THE MATCHING IS NOT WRITTEN HERE. It is phone-match.ts, shared
         * with that bench, because a stored number can be two numbers in
         * one cell and a predicate that does not know it silently cannot
         * find the patient. Non-digits are stripped on the way in, so a
         * dispatcher may type what the phone showed them -- (210) 555-0147,
         * +1 210 555 0147, or the last four off a sticky note.
         *
         * Short of four digits it matches NOTHING, which is the one answer
         * of the three that is safe. Dropping the filter would hand back
         * the whole day under a heading saying a number was being matched
         * -- the exact shape of mistake the courier filter made on 10
         * November, where a filter nobody could see got blamed on the
         * filter beside it. Returning everything is the dangerous wrong
         * answer here, because the rows all look like answers.
         *
         * The screen refuses to send a short one at all and says why, so
         * this is a backstop and not the explanation anybody reads. */
        if (fromBody && typeof q['recipientPhone'] === 'string' && q['recipientPhone'].trim() !== '') {
            const digits = normalizePhone(q['recipientPhone']);
            if (digits.length >= MIN_PHONE_DIGITS) {
                const m = phoneMatch('o.recipient_phone', digits);
                where.push(m.sql);
                args.push(...m.args);
            } else {
                where.push('1 = 0');
            }
            applied.push('recipientPhone');
        }
        if (q['zone'] === 'out_of_area') {
            /* ── BUILT FROM THE RULE, NOT FROM A SITE CODE TYPED IN SQL ───
             *
             * "Out of area" means a destination outside every priced zone,
             * and that is still `o.zone IS NULL`. What changed is that a
             * pharmacy billing flat has no out-of-area rate to begin with,
             * so its unzoned rows are not answers to this question and a
             * dispatcher asking "what needs chasing" should not be handed
             * a hundred FedEx despatches.
             *
             * The predicate is generated from FLAT_ZONE_SITES so the rule
             * stays in the one array. Spelling `bc3` into this query would
             * be the second copy, and the second copy is the one that gets
             * forgotten when a third pharmacy is added. */
            where.push('o.zone IS NULL');
            for (const rule of FLAT_ZONE_SITES) {
                where.push(`NOT (o.service_date >= ? AND LOWER(COALESCE(s.code, '')) = ?)`);
                args.push(rule.from, rule.site);
            }
            applied.push('zone');
        }
        else if (q['zone']) { where.push('o.zone = ?'); args.push(Number(q['zone'])); applied.push('zone'); }

        /* Open and past due. Delivered, failed and cancelled orders are
         * settled: whether they met the deadline is `sla`, not a filter. */
        if (q['overdue'] === 'true') {
            where.push("o.due_at IS NOT NULL AND o.due_at < ? AND o.status NOT IN ('delivered','failed','cancelled')");
            args.push(new Date().toISOString());
            applied.push('overdue');
        }

        /* ── SETTLED, AND NOTHING TO SHOW FOR IT ──────────────────────────
         *
         * Every delivery that reached an end and has no photograph of that
         * end. Asked for on 18 November 2026, widened the same day: the
         * first cut was delivered orders only, and the question somebody
         * actually has is "what cannot be evidenced", which a failed stop
         * answers just as badly.
         *
         * The gap is one we put there on purpose. A courier whose upload
         * will not go at the door is offered the choice to carry on rather
         * than stand on a doorstep holding somebody's medication. That is
         * the right trade at the door; what it leaves behind is a settled
         * order with nothing behind it, and until this nothing listed them.
         * They surfaced when University Health asked for that particular
         * proof, which is the worst possible moment.
         *
         * EACH OUTCOME IS ASKED FOR ITS OWN PROOF, not for "a photograph".
         * A delivery is evidenced by the signed form or the doorstep
         * picture; a failed stop is evidenced by the exception photograph
         * taken at the door. They prove different claims, and a delivered
         * order carrying only an exception picture has no proof of
         * delivery -- so one list of kinds across both statuses would call
         * that one evidenced and quietly drop it.
         *
         * ── AND THE THIRD CASE, WHICH IS THE ONE THAT WAS MISSING ──────
         *
         * Reported from production on 22 November 2026: a day's orders with
         * no proof behind them, and ticking this found none of them. The
         * clause was right about both endings and blind to the orders that
         * never reached one. They sat at `assigned` with a courier's name
         * on them, twenty-seven hours past the deadline, and the filter
         * read them as in flight.
         *
         * They are the WORST gap, not an edge of it. A delivered order with
         * no picture at least has a courier saying it was handed over; one
         * of these has nobody saying anything at all, and the pharmacy
         * handed us the medication either way. When University Health asks
         * what became of a prescription, this is the row with no answer.
         *
         * `assigned` is where they pile up rather than `picked_up` because
         * drivers stopped recording collections on 3 November: the custody
         * link is written the moment a courier opens a stop (see
         * CUSTODY_ON_ASSIGNMENT in order-events.ts), so an order nobody
         * ever touched never moves off `assigned`. Both are matched anyway
         * -- a package in a van with no outcome is the same gap -- and the
         * pair is the one escalation.ts already calls an open stop.
         *
         * NOT pending OR ready. Those were never given to anybody, so they
         * are a dispatch failure rather than a missing proof, and the Late
         * only filter beside this already lists them.
         *
         * AND ONLY ONCE THE TIME FOR IT HAS PASSED, which is what keeps the
         * day's live work out: either the service date is behind us, or the
         * deadline on the order itself has gone. The first catches the
         * abandoned ones the morning after, the second catches today's
         * while the day can still be rescued. An order due this afternoon
         * is simply not late yet.
         *
         * Cancelled stays out: it never reached a door at all.
         *
         * The kinds come from pod-photos rather than being written out
         * again, because this has to agree with the document: storedPhoto()
         * picks what the proof of delivery prints, and a filter with its
         * own idea of what counts would send somebody hunting for a picture
         * the PDF shows perfectly well. */
        if (q['noPhoto'] === 'true') {
            const missing = (kinds: readonly string[]): string => `NOT EXISTS (
                SELECT 1 FROM files f
                 WHERE f.order_id = o.id AND f.project_id = o.project_id
                   AND f.status = 'stored' AND f.kind IN (${kinds.map(() => '?').join(',')}))`;
            where.push(`((o.status = 'delivered' AND ${missing(PROOF_KINDS)})`
                + ` OR (o.status = 'failed' AND ${missing(ATTEMPT_KIND)})`
                + ` OR (o.status IN ('assigned','picked_up')`
                + ` AND (o.service_date < ? OR (o.due_at IS NOT NULL AND o.due_at < ?))))`);
            args.push(
                ...PROOF_KINDS,
                ...ATTEMPT_KIND,
                todayIn(req.project!.timezone),
                new Date().toISOString(),
            );
            applied.push('noPhoto');
        }

        /* A reference is the pharmacy's own handle for a row and is what a
         * dispatcher has in front of them on a phone call. Searching by
         * patient name is deliberately not offered: it would put a name in a
         * URL, and URLs reach browser history, proxies and referrer headers. */
        if (q['ref']) { where.push('o.external_ref = ?'); args.push(String(q['ref']).trim()); applied.push('ref'); }

        /* The one box. It looks at the pharmacy's reference, the pharmacy
           name, the status, the service level, the courier and the zone, and
           at NOTHING ELSE: see modules/uh/search.ts for why a patient name is
           not on that list and what it would cost to put it there.
           
           It ORs within itself and is ANDed into everything else, so it can
           only ever narrow. It needs the sites join, which the list query
           below does not do on its own, so the caller adds it. */
        if (q['q']) {
            const found = searchFragment(q['q'], ORDER_SEARCH_COLUMNS);
            if (found) { where.push(found.sql); args.push(...found.args); applied.push('q'); }
            else {
                /* A term that matched no column at all, e.g. "out" against a
                   zone when nothing else could take it. Nothing rather than
                   everything: a search that silently became "show me all of
                   it" is how somebody reads a list they did not ask for. */
                where.push('1 = 0');
                applied.push('q');
            }
        }

        // A courier sees their own work and nothing else. Last, so nothing
        // above can widen it.
        if (isCourier(req)) { where.push('o.assigned_to_username = ?'); args.push(req.session.user?.username ?? ''); }

        /* And a lead sees their own pharmacies and nothing else, for the same
           reason and in the same place: after every filter a caller can set,
           so no query parameter can reach past it. A lead at Wheatley asking
           for siteId=green gets their own sites ANDed with that one, which is
           nothing, rather than Robert B. Green's day. */
        const scope = leadScope(req);
        if (scope) { where.push(scope.sql); args.push(...scope.args); }

        return { where, args, applied, ...(courierMatch ? { courierMatch } : {}) };
    }

    /* ───────────────────────────────────────────── the same list, as a file
     *
     * THE FILTERS ARE filterFor, NOT A SECOND COPY. That function applies the
     * courier's own-work rule and the lead's own-pharmacies rule LAST, after
     * everything a caller can set, so no query parameter can reach past them.
     * An export with its own WHERE clause would be a second place for that
     * ordering to be got wrong, and the thing it would leak is every patient
     * address in the contract.
     *
     * Paging is deliberately absent. The screen pages because a dispatcher
     * reads a page at a time; a file is kept and reconciled against, so it is
     * the whole set or it is refused.
     *
     * Declared before '/:id' or Express reads the filename as an order id.
     */
    router.get('/export.xlsx', readers, wrap(async (req, res) => {
        const { where, args, applied } = await filterFor(req);
        const rs = await client.execute({
            sql: `SELECT o.*, s.name AS site_name, s.code AS site_code FROM ${ORDERS_FROM}
                  WHERE ${where.join(' AND ')}
                  ORDER BY o.service_date DESC, o.id
                  LIMIT ${EXPORT_MAX_ROWS + 1}`,
            args,
        });
        if (tooManyRows(res, rs.rows.length, 'orders')) return;

        const rows = (rs.rows as unknown as Array<OrderRow & { site_name: string | null }>).map((o) => ({
            serviceDate: o.service_date,
            pharmacy: o.site_name ?? '',
            reference: o.external_ref,
            serviceType: o.service_type,
            status: o.status,
            patient: o.recipient_name,
            address: [o.address_line, o.address_line2].filter(Boolean).join(', '),
            city: o.city,
            zip: o.zip,
            /* THE BAND IT BILLS AT, which is the column somebody reconciles
               an invoice against. A pharmacy billing flat reads as that flat
               band here for the same reason it does on the order page: a
               spreadsheet saying "out of area" beside an invoice line saying
               Zone 1 is a spreadsheet that starts an argument.

               The words rather than a blank: an empty cell for an
               out-of-area delivery reads as missing data. */
            zone: ((): string | number => {
                const flat = flatZoneFor(o.site_code ?? null, o.service_date);
                if (flat !== null) return flat.zone;
                return o.zone === null ? 'out of area' : Number(o.zone);
            })(),
            /* ── WHAT THE PACKAGE IS, IN THE FILE AND NOT ONLY IN THE
               FILTER. Added 2 December 2026 with the handling filter: a
               spreadsheet of fridge items that does not say which rows are
               fridge items is a spreadsheet nobody can check the filter
               against, and the two questions this was asked for are both
               answered by sorting on a column.

               The same presenter the screens use, so the words in the cell
               are the words on the courier's stop screen and on the proof
               of delivery. See modules/uh/handling.ts. */
            handling: handlingFlags(presentHandling(o)).join(', '),
            courier: o.assigned_to_username ?? '',
            receivedAt: o.received_at ?? '',
            dueAt: o.due_at ?? '',
            pickedUpAt: o.pickup_at ?? '',
            deliveredAt: o.delivered_at ?? '',
            failureReason: String(o.failure_reason ?? '').replace(/_/g, ' '),
            /* WHETHER THE MEDICATION GOT BACK, which is a different fact
               from why the delivery failed and was in neither the file nor
               any filter. Scope 1.2.9 sends undelivered packages back to a
               pharmacy, and until this the only way to ask "what is still
               in a van" was to open the Returns screen one row at a time.
               Empty means not returned, which for a failed stop is the
               row worth chasing. */
            returnedAt: o.returned_at ?? '',
        }));

        await sendSpreadsheet(req, res, {
            sheetName: 'Orders',
            columns: [
                { header: 'Service date', key: 'serviceDate', width: 13 },
                { header: 'Pharmacy', key: 'pharmacy', width: 26 },
                { header: 'Reference', key: 'reference', width: 16 },
                { header: 'Service', key: 'serviceType', width: 10 },
                { header: 'Status', key: 'status', width: 13 },
                { header: 'Patient', key: 'patient', width: 24 },
                { header: 'Address', key: 'address', width: 34 },
                { header: 'City', key: 'city', width: 16 },
                { header: 'ZIP', key: 'zip', width: 8 },
                { header: 'Zone', key: 'zone', width: 10 },
                { header: 'Handling', key: 'handling', width: 22 },
                { header: 'Courier', key: 'courier', width: 16 },
                { header: 'Requested', key: 'receivedAt', width: 22 },
                { header: 'Due', key: 'dueAt', width: 22 },
                { header: 'Collected', key: 'pickedUpAt', width: 22 },
                { header: 'Delivered', key: 'deliveredAt', width: 22 },
                { header: 'Not delivered because', key: 'failureReason', width: 22 },
                { header: 'Returned to pharmacy', key: 'returnedAt', width: 22 },
            ],
            rows,
            filename: `orders-${dateIn(new Date(), req.project!.timezone)}.xlsx`,
            about: [
                ['What this is', 'Orders matching the filters that were on screen.'],
                ['Filters', applied.length === 0 ? 'none; this is every order on the project' : applied.join(', ')],
                ['Times', req.project!.timezone],
            ],
            /* Patient names and home addresses are in the Orders sheet. */
            containsPatientData: true,
            auditAction: 'order.export',
            auditEntity: 'order',
            auditEntityId: applied.join(',') || 'all',
            auditDetail: { filters: applied },
        });
    }));

    /* ONE PAGING IMPLEMENTATION, TWO WAYS IN.
     *
     * GET / is the list every screen has always used. POST /search is the
     * same list reached with a body, which exists so that a patient's name
     * can be a filter without becoming a URL. They must return the same
     * shape from the same query or the second one is a subtly different
     * list that nobody maintains -- so there is one function and the routes
     * are three lines each. */
    async function orderPage(req: Request, source?: Record<string, unknown>) {
        const { where, args, applied, courierMatch } = await filterFor(req, source);
        const q = (source ?? req.query) as Record<string, string | undefined>;
        const limit = Math.min(PAGE_MAX, Math.max(1, Number(q['limit'] ?? PAGE_DEFAULT) || PAGE_DEFAULT));

        /* The total over the same filters, on every page, so a caller always
           knows the size of the thing it is holding part of. This is the
           number that was missing: the list returned two hundred rows out of
           a day's eight hundred and said nothing, and a dispatcher reading it
           had no way to know the rest existed. */
        const totalRs = await client.execute({
            sql: `SELECT COUNT(*) AS n FROM ${ORDERS_FROM}
                  WHERE ${where.join(' AND ')}`,
            args,
        });
        const total = Number(totalRs.rows[0]?.['n'] ?? 0);

        const page = [...where];
        const pageArgs = [...args];
        const after = decodeCursor(q['cursor']);
        if (after) {
            /* Keyset, not OFFSET. A dispatch board is read while couriers are
               changing the rows under it, and OFFSET skips or repeats rows
               when the set shifts between pages: with OFFSET, a delivery
               completed on page one silently pushes one order off page two
               and nobody ever sees it. A cursor names where it got to. */
            page.push(`(${DUE_KEY} > ? OR (${DUE_KEY} = ? AND o.id > ?))`);
            pageArgs.push(after.due, after.due, after.id);
        }

        /* One more than asked for, so "is there another page" is answered by
           the database rather than by guessing from a full page. */
        const rs = await client.execute({
            /* The sites join is for the search box, which looks at the
               pharmacy name. LEFT, so an order whose site row went missing
               still appears rather than vanishing from a list. */
            sql: `SELECT o.*, s.code AS site_code FROM ${ORDERS_FROM}
                  WHERE ${page.join(' AND ')}
                  ORDER BY ${DUE_KEY}, o.id LIMIT ${limit + 1}`,
            args: pageArgs,
        });

        const found = rs.rows as unknown as OrderRow[];
        const hasMore = found.length > limit;
        const slice = hasMore ? found.slice(0, limit) : found;
        const last = slice[slice.length - 1];
        const rows = slice.map(present);
        /* The courier's NAME beside the username the row stores.
           One query for the page, not one per row: two hundred orders carry
           at most a couple of dozen distinct couriers, and this endpoint is
           polled. See modules/uh/people.ts for why the server has to do
           this at all. */
        const listNames = await namesFor(client, rows.map((r) => r.assignedTo ?? ''));
        for (const r of rows) {
            (r as Record<string, unknown>)['assignedToName'] = displayName(r.assignedTo ?? null, listNames);
            /* AND A NUMBER TO RING. The Courier column answered "who has
               it" and left "how do I reach them" to the roster screen, two
               pages away behind a role half the people asking do not have.
               Same query, one more column. */
            (r as Record<string, unknown>)['assignedToPhone'] = displayPhone(r.assignedTo ?? null, listNames);
        }

        await req.audit('order.list', 'order', null, {
            returned: rows.length, total, filters: applied, paged: after !== null,
        });
        /* The NAMES of whoever matched, because the screen says them back:
           "Rosa Delacroix has no orders matching the other filters" is an
           answer, and a username is a thing a dispatcher has to decode. */
        const matchNames = courierMatch ? await namesFor(client, courierMatch.usernames) : new Map();
        return {
            where,
            args,
            body: {
                orders: rows,
                ...(courierMatch ? {
                    courierMatch: {
                        typed: courierMatch.typed,
                        matched: courierMatch.usernames.map((u) => ({
                            username: u, name: displayName(u, matchNames),
                        })),
                    },
                } : {}),
                /* How many there are, against how many are in this response. A
                   caller that ignores both is at least no longer being told a
                   short list is the whole list. */
                total,
                returned: rows.length,
                nextCursor: hasMore && last ? encodeCursor(last) : null,
            },
        };
    }

    router.get('/', readers, wrap(async (req, res) => {
        res.json((await orderPage(req)).body);
    }));

    /* ── SEARCHING BY A PATIENT'S NAME ────────────────────────────────────
     *
     * A POST that reads rather than writes, which is unusual enough to say
     * why: the filter it exists for is a person's name, and a GET puts its
     * filters in the URL. This screen has refused the feature since it was
     * built for exactly that reason, and the refusal is still printed above
     * the box. A body keeps the name out of browser history, out of the
     * referrer sent to anything the page loads, and out of every access log
     * between here and the laptop.
     *
     * The counts come back WITH the page rather than from a second request,
     * because the summary route is a GET and cannot be told the name. A
     * header reading "2962 orders" above a table of three is the disagreement
     * modules/uh/orders.ts already warns about; this makes it impossible
     * rather than merely unlikely. */
    router.post('/search', readers, wrap(async (req, res) => {
        const source = (req.body ?? {}) as Record<string, unknown>;
        const { where, args, body } = await orderPage(req, source);
        res.json({ ...body, summary: await summaryOf(where, args) });
    }));

    /* Counts over the same filtered set, so the screen's header cannot
     * disagree with its own table. Declared before /:id so that "summary" is
     * not read as an order id. */
    /* The counts, over whatever filter it is handed. Shared with POST
       /search so a name-filtered table and its header cannot disagree. */
    async function summaryOf(where: string[], args: InValue[]) {
        const rs = await client.execute({
            /* THE JOIN IS NOT DECORATION HERE. See ORDERS_FROM: this query
               is the one that went without it, and the search box emits a
               clause naming `s`. */
            sql: `SELECT o.status, o.due_at, o.arrived_at, o.delivered_at
                    FROM ${ORDERS_FROM} WHERE ${where.join(' AND ')}`,
            args,
        });

        const byStatus: Record<string, number> = {};
        let overdue = 0;
        let met = 0;
        let missed = 0;
        const now = new Date();
        for (const r of rs.rows) {
            const status = String(r['status']);
            byStatus[status] = (byStatus[status] ?? 0) + 1;
            const sla = evaluateSla({
                status: status as OrderStatus,
                dueAt: r['due_at'] ? new Date(String(r['due_at'])) : null,
                arrivedAt: r['arrived_at'] ? new Date(String(r['arrived_at'])) : null,
                deliveredAt: r['delivered_at'] ? new Date(String(r['delivered_at'])) : null,
            }, now);
            if (sla.state === 'overdue') overdue += 1;
            if (sla.state === 'met') met += 1;
            if (sla.state === 'missed') missed += 1;
        }
        const measured = met + missed;
        return {
            total: rs.rows.length,
            byStatus,
            overdue,
            /* On-time is measured at arrival, not delivery: Addendum 1 counts
             * an on-time arrival as the success. This is not the 85 percent
             * completion rate, which is a different figure and whose formula
             * in Scope 1.2.5 is written inverted; reporting is ticket 3.3. */
            onTime: { met, missed, measured, rate: measured === 0 ? null : Math.round((met / measured) * 1000) / 10 },
        };
    }

    router.get('/summary', readers, wrap(async (req, res) => {
        const { where, args } = await filterFor(req);
        res.json(await summaryOf(where, args));
    }));

    /* ---------------------------------------- out-of-area authorisation
     *
     * Addendum 2 clause 9: a destination outside every zone needs PRIOR
     * University Health authorisation, and only approved ones may be billed
     * at the out-of-area rate.
     *
     * Recorded rather than requested: the approval happens in an email or on
     * a phone call between two people, and a system that tried to be the
     * approval workflow would be a system nobody used. What it has to do is
     * hold the reference, so that the line can be defended months later by
     * pointing at the thing they sent.
     *
     * Staff only. A courier cannot authorise their own long drive.
     */
    const OutOfArea = z.object({
        /* THEIRS, NOT OURS. An email subject, a ticket number, whatever the
           person who approved it can be asked about later. Required, because
           a bare yes recorded by us is us marking our own homework. */
        reference: z.string().trim().min(1).max(200),
        /** Who at University Health approved it. */
        authorisedBy: z.string().trim().min(1).max(160),
    });

    router.post('/:id/out-of-area', staff, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        if (order.zone !== null) {
            res.status(409).json({
                error: 'That delivery is inside a priced zone, so it needs no out-of-area authorisation.',
                code: 'outOfArea.notApplicable',
            });
            return;
        }

        /* ── A PHARMACY THAT BILLS FLAT HAS NO OUT-OF-AREA RATE ───────────
         *
         * Clause 9 exists so a long drive is agreed before it is driven and
         * before it is billed at the per-mile rate. Neither half applies to
         * a counter that despatches by FedEx: nobody drives it, and the
         * line bills the flat band however far out the patient's address
         * lands. An authorisation recorded here would be a reference
         * obtained from a hospital against a charge that does not exist.
         *
         * Refused with the rule named rather than accepted and ignored. A
         * 200 on this would leave somebody believing they had cleared the
         * order for billing, and the next person would find an unused
         * approval on the row and have to work out which of the two was
         * wrong. Any authorisation already recorded is LEFT ALONE: it was
         * really given, the audit rows say so, and it simply stops bearing
         * on the figure. */
        const flat = flatZoneFor(order.site_code ?? null, order.service_date);
        if (flat !== null) {
            res.status(409).json({
                error: `That pharmacy bills every delivery at zone ${flat.zone} from ${flat.from}, `
                    + 'so there is no out-of-area rate to authorise. ' + flat.because,
                code: 'outOfArea.flatZone',
            });
            return;
        }

        const parsed = OutOfArea.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({
                error: 'Invalid request',
                details: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
            });
            return;
        }

        await client.execute({
            /* updated_at left to the trigger; see migration 0047. */
            sql: `UPDATE orders
                     SET out_of_area_authorised_by = ?, out_of_area_reference = ?,
                         out_of_area_authorised_at = ?
                   WHERE project_id = ? AND id = ?`,
            args: [
                parsed.data.authorisedBy, parsed.data.reference,
                new Date().toISOString(), req.project!.id, Number(order.id),
            ],
        });

        /* The reference goes in the audit detail. These are contract
           parameters rather than patient data, and an invoice dispute turns
           on who recorded what and when. */
        await req.audit('order.outOfArea.authorised', 'order', String(order.id), {
            authorisedBy: parsed.data.authorisedBy, reference: parsed.data.reference,
        });

        const reloaded = await findOrder(req.project!.id, Number(order.id));
        res.json(reloaded === null ? { ok: true } : present(reloaded));
    }));

    /* The proof of delivery, for our own people. Before /:id so the .pdf
     * suffix is not read as an order id. */
    router.get('/:id/pod.pdf', readers, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        /* Staff and the courier who carried it see the full name: this is our
         * own record of who handled a controlled substance. The client's copy
         * of the same document names a first name only (ticket 3.1). */
        const users = await client.execute({
            sql: 'SELECT username, name FROM users',
            args: [],
        });
        const names = new Map(users.rows.map((u) => [String(u['username']), String(u['name'])]));

        /* THE PHOTOGRAPHS BELONG IN THIS COPY TOO.
         *
         * `photoAvailable: false` sat here while the client's copy of the same
         * delivery carried two pictures. It was true before there was a file
         * service and became a lie the moment one was configured, and because
         * these are two routes building one document, fixing the client's did
         * nothing for ours. Dispatch downloaded a proof of delivery with
         * nothing in it to look at.
         *
         * Both routes now go through pod-photos.ts. If the lookup changes
         * again it changes for both, which is the only reason this is not a
         * copy of the six lines in the portal. */
        const hasPhoto = await hasProofPhoto(client, req.project!.id, Number(order.id));

        const data = await loadPodData(client, {
            projectId: req.project!.id,
            orderId: Number(order.id),
            timezone: req.project!.timezone,
            hasPhoto,
            courierName: (username) => names.get(username) ?? username,
            photoAvailable: storage.available,
        });
        if (!data) { res.status(404).json({ error: `Order ${req.params['id']} not found in this project` }); return; }

        await attachPhotos(client, storage, req.project!.id, Number(order.id), data);

        await req.audit('order.pod', 'order', String(order.id), { status: data.status });
        sendPdf(res, renderPod(data), podFilename(Number(order.id), data.serviceDate, data.deliveryName));
    }));

    /* The map for one stop (ticket 5.13). Before /:id so "directions" is not
     * read as an order id.
     *
     * The URL is built here rather than in the bundle so the map key is only
     * ever handed to somebody who has already passed the check that says they
     * may read this order at all. A key baked into the JavaScript is a key
     * anybody who loads the sign-in page can lift.
     *
     * Whether there is a URL at all is decided in modules/uh/directions.ts,
     * and the honest answer today is no: embedding puts a patient's address on
     * a Google request that WE make. The endpoint still answers, with the
     * link-out and a sentence saying why, so the phone has one code path. */
    router.get('/:id/directions', readers, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        const answer = directionsFor(
            getConfig(),
            {
                // The same two lines present() joins, and not the name beside them.
                address: [order.address_line, order.address_line2].filter(Boolean).join(', '),
                city: order.city ?? '',
                zip: order.zip ?? '',
            },
            parseOrigin((req.query as Record<string, string | undefined>)['origin']),
        );
        /* An address left the building, or was about to. Recorded with which
         * way it went, because "did we send patient addresses to Google" is a
         * question somebody will eventually ask us in writing. */
        await req.audit('order.directions', 'order', String(order.id), { embedded: answer.available });
        res.json(answer);
    }));

    /* ──────────────────────────────── deleting one order, completely
     *
     * "We took that call wrong" is the commonest thing that goes wrong with
     * an order typed by hand, and this is the answer to it. A STAT entered
     * against the wrong pharmacy, a phone call logged twice, an ad hoc
     * order for a patient who rang back to cancel: all of them are a row
     * that should not exist, and until now the only way out was to cancel
     * it, which leaves it on the board's history, in the day's counts and
     * in the next duplicate check.
     *
     * IT IS THE SAME MACHINERY AS DELETING A LIST, deliberately. The policy
     * was set on 4 November for lists and is not re-litigated here: this
     * DELETES, there is no undo, and it will remove an order a courier has
     * collected, delivered, photographed and got signed for, including one
     * already on an issued invoice. modules/uh/order-delete.ts holds the
     * whole of it -- the child tables, the append-only triggers and the
     * bucket -- and both callers use that one copy.
     *
     * WHAT SURVIVES IS THE AUDIT ROW, which is the difference between a
     * deletion and a disappearance. It records what the order WAS, because
     * after this nothing else does: its reference, its pharmacy, its
     * service level, its status, and whether it was on a run or an invoice
     * when it went.
     *
     * NO REFUSAL, BUT THE ANSWER SAYS WHAT WENT. A single order is not a
     * list: the screen asking for this can show exactly what is about to be
     * destroyed and make the person read it, which a list of seventy-nine
     * never could. The refusing is better done there, with the facts in
     * front of somebody, than here with a rule that guesses which deletions
     * are the mistaken ones.
     *
     * ── ADMIN ONLY, at the owner's direction on 18 December 2026.
     *
     * This has moved twice and the history is worth keeping straight.
     * 694fad1 widened it to `lead` on 7 November, because "dispatch had to
     * ring an administrator to undo its own typo" -- a real cost, and the
     * reason that change was right at the time. The prose here still said
     * "admin only" and went on saying it for six weeks.
     *
     * What changed is what deleting now REACHES. Until today it was in
     * practice a tool for a waiting row: the only control was on a board
     * pool card, and a driven order needed a typed reason the screen never
     * collected, so it answered 409 every time. Both of those are fixed in
     * this same change -- the control is on the order page and the reason
     * is asked for -- and that turns a narrow tool into one that can
     * destroy a delivered stop, its photographs and its invoice line from
     * any screen it appears on.
     *
     * A door that small stays with the owner. Asked and answered directly:
     * delete is admin's, for any status.
     *
     * DISPATCH IS NOT LEFT WITHOUT A REMEDY, which is what made 7 November
     * right and keeps this from undoing it. `unassigned` returns a stop to
     * the pool, it is still a lead's, and it is the answer to a mistake
     * about which driver did what. Deleting is for the row that should
     * never have existed, and that is a different question.
     *
     * A pharmacy may raise an order and read its own back; destroying one
     * is not theirs to do, and nor is it a courier's.
     */
    const Remove = z.object({ reason: z.string().trim().max(200).optional() });

    /** Has a driver physically handled this one. */
    const wasDriven = (status: string): boolean =>
        (WORKED_STATUSES as readonly string[]).includes(status);

    /* `dispatch`, and the scope comes free: loadOr404 below answers 404 for
       a lead reaching outside their pharmacies, so a dispatcher can only
       ever delete an order on a counter they are named on. */
    router.delete('/:id', staff, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        const body = Remove.safeParse(req.body ?? {});
        if (!body.success) {
            res.status(400).json({ error: 'Invalid request', details: body.error.issues.map((i) => i.message) });
            return;
        }

        const projectId = req.project!.id;
        const id = Number(order.id);

        /* READ BEFORE IT GOES. Every one of these is unrecoverable the
           moment the row does, and the audit line below is all that is
           left to say what was here. */
        const was = {
            reference: String(order.external_ref ?? ''),
            siteId: Number(order.site_id),
            serviceType: String(order.service_type),
            serviceDate: String(order.service_date),
            status: String(order.status),
            assignedTo: String(order.assigned_to_username ?? ''),
        };
        /* ── THE GUARD, the single-order half. ───────────────────────────
           No typed count here: typing "1" is theatre, and the number a
           dialog would be asking the operator to read is already the thing
           they clicked on. What this asks for is the sentence, because the
           two deliveries deleted one at a time during the 9 November
           incident -- orders 3244 and 3513, both already delivered -- left
           an audit row each with an empty `reason`, and nobody now knows
           what either of them was for.

           An untouched order deletes with no reason at all, as before. */
        if (wasDriven(was.status) && (body.data.reason ?? '').trim().length < DELETE_REASON_MIN) {
            res.status(409).json({
                error: `Delivery ${id} is marked ${was.status}: a driver has already handled it. `
                    + 'Deleting it destroys that work and it cannot be undone. Say why.',
                code: 'order.hasDriverWork',
                status: was.status,
                reasonMin: DELETE_REASON_MIN,
            });
            return;
        }

        const invoiced = await client.execute({
            sql: `SELECT i.id, i.status FROM invoice_lines l
                    JOIN invoices i ON i.id = l.invoice_id
                   WHERE l.project_id = ? AND l.order_id = ?`,
            args: [projectId, id],
        });
        const onInvoices = invoiced.rows.map((r) => `${Number(r['id'])}:${String(r['status'])}`);

        const { removed, fileKeys, byStatus, touchedRuns } = await deleteOrders(client, projectId, [id]);
        const emptiedRuns = await emptyPlannedRuns(client, projectId, touchedRuns);

        /* WRITTEN AFTER THE DELETE AND BEFORE THE RESPONSE. audit_events is
           not touched by any of the above, so this outlives everything it
           describes. */
        await req.audit('order.delete', 'order', String(id), {
            ...was,
            /* Said the same way the list delete says it, so one query over
               the trail answers "what driven work has been destroyed"
               without caring which endpoint did it. */
            driverWorkDeleted: wasDriven(was.status) ? 1 : 0,
            filesDeleted: fileKeys.length,
            runsRemoved: emptiedRuns,
            /* Named because deleting a line off an issued invoice changes a
               figure somebody has already been sent. */
            onInvoices,
            reason: (body.data.reason ?? '').slice(0, 200),
            /* Said plainly in the trail, because somebody reading it a year
               from now needs to know this was not a cancellation. */
            permanent: true,
        });

        const { filesRemoved, filesLeftBehind } = await removeObjects(storage, fileKeys);

        res.json({
            ok: true,
            id,
            deleted: removed,
            was,
            byStatus,
            onInvoices,
            filesDeleted: fileKeys.length,
            filesRemovedFromStorage: filesRemoved,
            filesLeftInStorage: filesLeftBehind,
            runsRemoved: emptiedRuns,
            permanent: true,
        });
    }));

    router.get('/:id', readers, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        const pkgs = await client.execute({
            sql: 'SELECT id, description, quantity, signature_required, outcome FROM packages WHERE project_id = ? AND order_id = ? ORDER BY id',
            args: [req.project!.id, Number(order.id)],
        });
        const events = await client.execute({
            // Ordered by id, not by `at`. `at` is a claim a device made; id is
            // the append order, which is the chain. A backdated event still
            // reads in the sequence it was actually recorded.
            /* THE ACTOR'S NAME, NOT ONLY THEIR USERNAME.
             *
             * `actor` is a username and stays one: it is the key, it is what
             * the append-only row stores, and a name that changes later must
             * not rewrite evidence. But on this contract a username is
             * usually an email address -- create-drivers.mjs makes them that
             * way -- so a chain of custody read out for an audit was a
             * column of personal addresses rather than of people.
             *
             * Resolved at read time and LEFT JOINed: an actor whose account
             * has since been deleted still has their row, with no name, and
             * the username is what the screen falls back to. The row itself
             * is untouched either way. */
            sql: `SELECT e.id, e.package_id, e.type, e.at, e.actor, u.name AS actor_name,
                         e.from_status, e.to_status, e.signed_name, e.signature_key, e.reason, e.lat, e.lng
                  FROM custody_events e
                  LEFT JOIN users u ON u.username = e.actor
                  WHERE e.project_id = ? AND e.order_id = ? ORDER BY e.id`,
            args: [req.project!.id, Number(order.id)],
        });

        /* What the delivery bills at is not the courier's business.
         *
         * They can open this page from the Details link on their own run, and
         * it used to hand them the zone rate, the STAT surcharge, the dry-run
         * fee and the total. A courier knowing that one address pays $12.50
         * and another $52.00 is an invitation to work the round in an order
         * that suits the rate rather than the deadline, and it is commercial
         * terms between Izy and University Health that no driver signed up to
         * carry. Withheld on the server rather than hidden on the screen: a
         * field that only the UI declines to draw is still in the response,
         * and the response is the thing anybody can read. */
        const pricing = roleOf(req) === 'courier'
            ? undefined
            : await priceOrder(client, order, req.project!);

        // Reading one order means reading patient data; record that it happened.
        await req.audit('order.read', 'order', String(order.id), { events: events.rows.length });

        const courierNames = await namesFor(client, [String(order.assigned_to_username ?? '')]);
        res.json({
            ...present(order),
            /** The courier's name, for the screen. `assignedTo` beside it is
             *  still the username, which is the key everything joins on. */
            assignedToName: displayName(order.assigned_to_username ?? null, courierNames),
            assignedToPhone: displayPhone(order.assigned_to_username ?? null, courierNames),
            packages: pkgs.rows.map((p) => ({
                id: Number(p['id']),
                description: String(p['description']),
                quantity: Number(p['quantity']),
                signatureRequired: Boolean(p['signature_required']),
                outcome: String(p['outcome']),
            })),
            custody: events.rows.map((e) => ({
                id: Number(e['id']),
                packageId: e['package_id'] === null ? null : Number(e['package_id']),
                type: String(e['type']),
                at: String(e['at']),
                actor: String(e['actor']),
                /** Their name now, or '' if the account is gone. The row's
                 *  own `actor` is the evidence; this is for reading it. */
                actorName: String(e['actor_name'] ?? ''),
                from: String(e['from_status']),
                to: String(e['to_status']),
                signedName: String(e['signed_name']),
                signatureKey: String(e['signature_key']),
                reason: String(e['reason']),
                lat: e['lat'] === null ? null : Number(e['lat']),
                lng: e['lng'] === null ? null : Number(e['lng']),
                describes: EVENT_RULES[String(e['type']) as CustodyEventType]?.describes ?? '',
            })),
            pricing,
            /* WHETHER THE MEDICATION GOT BACK, as something dispatch can
               look at rather than only download.

               Our copy and the client's are supposed to show the same
               facts, and this is the field that stops them diverging
               again: the portal grew the return form first, and the last
               time one copy learned about a photograph and the other did
               not, dispatch spent a fortnight reading a proof of delivery
               with nothing in it. */
            returnForm: await returnFormStatus(client, storage, req.project!.id, Number(order.id), order.returned_at),
            /* WHY IT COULD NOT BE DELIVERED, as something dispatch can look
               at. Beside the return form for the same reason that one is
               here: our copy and the client's are supposed to show the same
               facts, and a field that exists on only one of them is how
               they drift. */
            attemptPhoto: await attemptPhotoStatus(client, storage, req.project!.id, Number(order.id)),
            allowed: availableEvents(order.status as OrderStatus, [roleOf(req)]),
        });
    }));

    /* ------------------------------------------------- the return form ----
     *
     * The signed part 3, proving undelivered medication reached a counter.
     * The pharmacy's copy of this route is in client-portal.ts; this is
     * ours, and the two exist for the reason stated above the pod.pdf
     * handler: one document, two routes, and the pair drift the moment only
     * one of them learns something.
     *
     * `readers` rather than dispatch-only. A courier opening their own run's
     * Details link may see the sheet they themselves photographed, and a
     * site lead may see it for their own pharmacy -- leadScope is applied by
     * loadOr404 like everywhere else here.
     */
    router.get('/:id/return-form', readers, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        const found = await returnPhoto(client, req.project!.id, Number(order.id));
        if (!found) { res.status(404).json({ error: 'No return form was photographed for this delivery' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        await req.audit('order.return_form', 'file', String(found.id), { orderId: Number(order.id) });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    /* -------------------------------------------- the attempt photograph ----
     *
     * What the courier saw at the door on a stop that could not be
     * completed. `readers`, like the return form above: the courier who
     * took it may look at their own, and a site lead at their own
     * pharmacy's, with leadScope applied by loadOr404.
     */
    router.get('/:id/attempt-photo', readers, wrap(async (req, res) => {
        const order = await loadOr404(req, res);
        if (!order) return;

        const found = await attemptPhoto(client, req.project!.id, Number(order.id));
        if (!found) { res.status(404).json({ error: 'No photograph was taken when this delivery was attempted' }); return; }

        if (!storage.available) {
            res.status(503).json({
                error: 'File storage is not configured on this server, so the photograph cannot be shown.',
                code: 'files.unavailable',
            });
            return;
        }

        await req.audit('order.attempt_photo', 'file', String(found.id), { orderId: Number(order.id) });

        const signed = storage.presignDownload(found.key);
        res.redirect(302, signed.url);
    }));

    return router;
}
