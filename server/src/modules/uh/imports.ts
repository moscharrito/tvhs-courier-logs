/* Daily list import.
 *
 *   GET   /api/projects/:pid/uh/imports                  any member, recent imports
 *   GET   /api/projects/:pid/uh/imports/:id              any member, one import and its orders
 *   POST  /api/projects/:pid/uh/imports/preview          dispatcher and up, dry run
 *   POST  /api/projects/:pid/uh/imports                  dispatcher and up, commits
 *   GET   /api/projects/:pid/uh/imports/mappings/:siteId saved column mapping
 *   DELETE .../mappings/:siteId                          forget it and re-map
 *
 * The upload is the raw file body, not multipart: there is no multipart
 * dependency in this project and one round trip of bytes does not need one.
 * The filename rides in X-Upload-Filename because a filename can carry a
 * patient name and query strings, unlike headers, end up in more places.
 *
 * Preview and commit take the same bytes. Nothing is staged server-side
 * between them, so an operator who previews a list and walks away leaves no
 * PHI behind. The cost is uploading the file twice; that is the right trade
 * for a file full of patient addresses.
 *
 * The operator's decisions travel with the commit (`skipRows`,
 * `acceptDuplicateRows`) rather than being remembered by the server, which
 * keeps the endpoint stateless and makes the commit reproducible.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * A PHARMACY CAN NOW UPLOAD ITS OWN LIST, SCOPED THE WAY THE PORTAL IS.
 *
 * Until this, a pharmacy emailed a spreadsheet and somebody here retyped or
 * imported it. That costs a person at each end and it puts a patient list in
 * an inbox, which is the worst place it could sit: email is the one hop in
 * this whole system we do not control and cannot show anybody an audit trail
 * for. A pharmacy uploading its own list removes the inbox.
 *
 * IT IS THE SAME CODE PATH, not a second one. These endpoints already read
 * the file, map it, validate it, resolve zones, find duplicates and write the
 * orders with their custody events; a client-facing copy of that would drift,
 * and this codebase has had the same bug fixed in one copy and not the other
 * before now. What changes is who may call it and what they are allowed to
 * say, which is three rules applied in one place each:
 *
 *   The site has to be on their membership. scopeFor is the portal's own
 *   rule, imported rather than restated, so a pharmacy cannot import for the
 *   counter next door and cannot read what that counter uploaded.
 *
 *   receivedAt is OURS, never theirs. It is when the list reached us and it
 *   starts the SLA clock every delivery is then measured against. A client
 *   who could set it could backdate it and have us miss a deadline that had
 *   already passed when they pressed the button, or push it forward and buy
 *   themselves time on our clock. Dispatch keeps the override, because
 *   dispatch is who answers for a list that arrived by email at seven and was
 *   imported at nine.
 *
 *   serviceDate cannot be in the past. Dispatch can backfill; a pharmacy
 *   uploading yesterday's list would be asking for deliveries that cannot
 *   happen, and the SLA clock on them would already be red.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
/* The portal's scope rule, imported rather than restated. Two copies of
   "which pharmacies may this account see" is how one of them ends up wrong. */
import { scopeFor } from './client-portal';
import { sendSpreadsheet, tooManyRows, EXPORT_MAX_ROWS } from '../../core/http/spreadsheet';
import type { FileStorage } from '../../core/files/storage';
/* The one signing path for a delete, shared with the retention purge
   rather than written a second time here. */
import { deleteFromBucket } from '../../core/retention/routes';
import { deleteOrders, emptyPlannedRuns, removeObjects, workedAmong, WORKED_STATUSES, DELETE_REASON_MIN } from './order-delete';
import { WITHDRAWN_REASON_PREFIX } from './lifecycle';
import { todayIn } from '../../core/dates';
import { custodyEventStatement, recordOrderEvent, type OrderStateRow } from './order-events';
import { resolveSettings, dueTimesFor } from '../../core/projects/settings';
import { resolveZone } from './pricing';
import { zipZoneMap, siteZipMileMap, payKey } from './zones';
import { payZoneForMiles } from './driver-pay';
import { handlingFlags } from './handling';
import {
    readSheet, autoMap, parseRows, headerFingerprint, missingRequiredMappings,
    sha256, ImportError, IMPORT_FIELDS, dedupeKeyFor,
    type Mapping, type Issue, type RowResult,
} from './import-parse';

/* The kept sheet, read back.
 *
 * Tolerant on purpose. These columns are written by one statement in this
 * file and nothing else touches them, so a row that does not parse means
 * something has gone wrong that this reader cannot fix -- and the right
 * answer then is a spreadsheet without the pharmacy's columns rather than
 * a 500 in place of a list somebody is reconciling an invoice against. */
const parseHeaders = (raw: unknown): string[] => {
    try {
        const parsed: unknown = JSON.parse(String(raw ?? '[]'));
        return Array.isArray(parsed) ? parsed.map((h) => String(h ?? '')) : [];
    } catch { return []; }
};
const parseCells = (raw: unknown): string[] => parseHeaders(raw);

/** Uploads are capped well above a day's list (273 stops) and well below
 *  anything that would be a memory problem to parse. */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

const MappingSchema = z.record(z.enum(IMPORT_FIELDS), z.string().trim().min(1)).optional();

/** Options ride in the query string except the file itself. They are ids,
 *  dates and row numbers only, never row content. */
const Options = z.object({
    siteId: z.coerce.number().int().positive(),
    serviceDate: isoDate.optional(),
    /** When the list actually reached dispatch. The SLA clock starts here. */
    receivedAt: z.string().datetime({ offset: true }).optional(),
    mapping: MappingSchema,
    /** Sheet row numbers the operator chose not to import. */
    skipRows: z.array(z.number().int().positive()).default([]),
    /** Duplicate rows the operator confirmed are genuinely separate deliveries. */
    acceptDuplicateRows: z.array(z.number().int().positive()).default([]),
    /** Save this mapping against the site for next time. */
    saveMapping: z.boolean().default(true),
});
type Options = z.infer<typeof Options>;

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

interface SiteRow { id: number; code: string; name: string; state: string }

export interface PreviewRow {
    row: number;
    recipientName: string;
    recipientPhone: string;
    address: string;
    city: string;
    state: string;
    zip: string;
    serviceType: string;
    quantity: number;
    description: string;
    deliveryNotes: string;
    externalRef: string;
    signatureRequired: boolean;
    /* How the pharmacy is handing it over (drizzle/0051). On the PREVIEW,
       not only in the database: this is the screen where somebody confirms
       the list, and confirming a Medicare controlled-substance delivery
       without being shown that is what it is makes the review a formality. */
    signatureRule: string;
    authorisedSigners: string;
    refrigerated: boolean;
    controlled: boolean;
    idRequired: boolean;
    handlingFlags: string[];
    zone: number | null;
    /* THE COURIER'S BAND, which is not `zone` above. That one is the
       destination ZIP's band in University Health's bid table and prices
       the invoice; this is the offer letter's mile band from THIS counter
       and pays the driver. The same row can be 1 and 2. */
    payZone: number | null;
    payMiles: number | null;
    payBasis: string | null;
    dueAt: string | null;
    issues: Issue[];
    /** Other sheet rows folded in as boxes of this same delivery. */
    mergedRows: number[];
    duplicateOfRow: number | null;
    duplicateOfOrderId: number | null;
    /** false when an error blocks it, or the operator skipped it. */
    willImport: boolean;
}

export function createImportsRouter(
    { client, storage }: { client: Client; storage: FileStorage },
): Router {
    const router = Router({ mergeParams: true });
    /* ─────────────────────────────────────────────────────────────────────
     * `lead` IS DISPATCH, AND DISPATCH UPLOADS THE LISTS.
     *
     * Ticket 7.20 turned the eight per-counter leads into one person who
     * dispatches the whole contract. Every other part of that job was theirs
     * already -- runs, reassignment, the board, any order, the proof of
     * delivery -- and this was the hole: the one screen that starts the day
     * belonged to pharmacies and administrators only. A dispatcher who
     * cannot take a list in cannot dispatch, and the lists mostly arrive by
     * email for them to upload, not through the portal.
     *
     * What they may upload FOR is still the scope on their membership, via
     * allowedSiteIds below. A lead named on three counters uploads for three
     * counters; a lead named on all nine is the contract's dispatcher. The
     * guard says who may knock and the scope says what they touch, which is
     * the same division as everywhere else here.
     */
    const operate = requireProjectRole('admin', 'pharmacy', 'lead');
    /* An import holds the pharmacy's whole list, patients included. Reading one
     * is the same disclosure as uploading one, so it takes the same role, and
     * the scope below then decides WHICH ones either way. */
    const readers = operate;
    /* THE SAVED COLUMN MAPPING STAYS OURS, and that is a judgement rather than
     * a restriction that fell out of anything. Reading or clearing it is a
     * repair: somebody looks at why a layout stopped matching and decides
     * whether to forget it. A pharmacy never needs the endpoint, because a
     * preview hands back the mapping it used, where it came from and the
     * header fingerprint, and an upload may carry an explicit mapping that
     * takes precedence over the saved one. So they can always get themselves
     * unstuck without being able to delete a thing the next morning's upload
     * depends on. */
    const dispatchOnly = requireProjectRole('admin', 'lead');
    /* DELETING A LIST IS AN ADMINISTRATOR'S ACT, from 20 December 2026. On
       17 and 18 December a dispatch chair signed in on the shared admin
       password and deleted seventeen worked lists, three hundred and nine
       deliveries, as "not needed". The password has been rotated; the
       product change is that a lead cannot delete at all, and nobody can
       delete a list drivers have worked -- see the guard on DELETE below and
       the withdraw route after it. */
    const adminOnly = requireProjectRole('admin');

    /**
     * Dispatch, as opposed to a pharmacy uploading for itself.
     *
     * A ROLE TEST, NOT A SCOPE TEST, since 7 November. This read
     * `scopeFor(...).wholeProject`, which is true for an administrator and
     * for nobody else -- so the moment a lead was let in here they would
     * have been treated as a pharmacy uploading for itself: gated by
     * listRelease.allowPortalUpload, which is off, and unable to upload at
     * all. The comment above uploadNotOffered has always said "dispatch is
     * never gated by it", and the test that decided who dispatch was could
     * not see them.
     *
     * The two questions are genuinely different and were only ever answered
     * by one expression because, until there was a dispatcher, the same
     * person was the answer to both.
     */
    const isOurs = (req: Request) => req.membership?.role === 'admin' || req.membership?.role === 'lead';

    /**
     * The sites this caller may import for, or null for "all of them".
     *
     * scopeFor is the portal's rule and gives a pharmacy exactly the sites
     * its membership names, and an unscoped pharmacy NOTHING rather than
     * everything. That default is the one that matters: a mistake in a
     * settings form must not quietly hand one counter the other eight.
     */
    function allowedSiteIds(req: Request): number[] | null {
        const scope = scopeFor(req.membership?.role, req.membership?.settings ?? {});
        return scope.wholeProject ? null : scope.siteIds;
    }

    /**
     * Refuses, having answered, when a pharmacy may not upload at all.
     *
     * The contract decides whether the list comes through the portal or by
     * email, and until University Health say, the answer is email and this is
     * off (listRelease.allowPortalUpload, default false).
     *
     * CHECKED ON THE SERVER, not by hiding the page. A setting that only took
     * a link off a screen would be a decoration: the endpoint is what
     * somebody finds, and a list uploaded through a route we had decided not
     * to offer is a list nobody here is expecting.
     *
     * Dispatch is never gated by it. Importing a list is how this contract
     * runs today and the setting is about who else may, not about whether the
     * feature exists.
     */
    function uploadNotOffered(req: Request, res: Response): boolean {
        if (isOurs(req)) return false;
        if (resolveSettings(req.project!.settings).listRelease.allowPortalUpload) return false;
        /* IT SAID "EMAIL IT TO IZY DISPATCH AS USUAL" until 9 November,
           which was true when this route was the only way to send a list
           through the portal and stopped being true when the drop box
           arrived. The drop box is on the same page the pharmacy is already
           looking at, is not gated by this setting -- see list-drops.ts --
           and is the answer this refusal exists to point at. Telling
           somebody to go back to email, past a working route one section
           down the screen, is the kind of stale sentence that makes a
           feature look missing. */
        res.status(403).json({
            error: 'Importing a list through the portal is not switched on for this contract. '
                + 'Hand the file over instead, under "Lists handed over" on your deliveries page: '
                + 'it reaches dispatch exactly as it is and they bring it in.',
            code: 'import.portalUploadOff',
        });
        return true;
    }

    /** Refuses, having answered, when this caller may not touch that site. */
    function outOfScope(req: Request, siteId: number, res: Response): boolean {
        const allowed = allowedSiteIds(req);
        if (allowed === null || allowed.includes(siteId)) return false;
        /* The same answer as the portal gives, and deliberately not a 404:
           the pharmacy exists and they know it does. */
        res.status(403).json({ error: 'That pharmacy is not on this account' });
        return true;
    }

    async function siteOr404(projectId: number, siteId: number, res: Response): Promise<SiteRow | null> {
        const rs = await client.execute({
            sql: 'SELECT id, code, name, state FROM sites WHERE project_id = ? AND id = ?',
            args: [projectId, siteId],
        });
        const r = rs.rows[0];
        if (!r) { res.status(404).json({ error: 'Site not found in this project' }); return null; }
        return { id: Number(r['id']), code: String(r['code']), name: String(r['name']), state: String(r['state']) };
    }

    async function savedMapping(projectId: number, siteId: number): Promise<{ mapping: Mapping; fingerprint: string } | null> {
        const rs = await client.execute({
            sql: 'SELECT mapping, header_fingerprint FROM import_mappings WHERE project_id = ? AND site_id = ?',
            args: [projectId, siteId],
        });
        const r = rs.rows[0];
        if (!r) return null;
        try {
            const m: unknown = JSON.parse(String(r['mapping'] ?? '{}'));
            if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
            return { mapping: m as Mapping, fingerprint: String(r['header_fingerprint'] ?? '') };
        } catch { return null; }
    }

    /**
     * The two fields a pharmacy may not choose for itself.
     *
     * receivedAt starts the SLA clock every delivery on the list is then
     * measured against, so it is ours: a client who could set it could
     * backdate it and have us miss a deadline that had already gone when they
     * pressed the button, or push it forward and buy time on our clock.
     * Dropped rather than refused, because somebody whose browser sends it by
     * habit should get a working upload and the right clock, not an error
     * they cannot act on.
     *
     * serviceDate in the past is refused rather than dropped, because that
     * one IS the request: silently moving it to today would create a day of
     * deliveries nobody asked for.
     */
    function clampForClient(req: Request, options: Options, res: Response): Options | null {
        if (isOurs(req)) return options;
        const today = todayIn(req.project!.timezone);
        if (options.serviceDate !== undefined && options.serviceDate < today) {
            res.status(400).json({
                error: `That list is for ${options.serviceDate}, which has passed. Upload it for ${today} or later, or ring dispatch.`,
                code: 'import.dateInPast',
            });
            return null;
        }
        const { receivedAt: _ignored, ...rest } = options;
        return rest;
    }

    function readOptions(req: Request, res: Response): Options | null {
        const body: unknown = req.query['options'] ? safeJson(String(req.query['options'])) : null;
        const parsed = Options.safeParse(body ?? {});
        if (!parsed.success) {
            res.status(400).json({
                error: 'Invalid import options',
                details: parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`),
            });
            return null;
        }
        /* Applied here rather than at each call site, so preview and commit
           cannot disagree about what the caller was allowed to ask for. A
           preview run under one clock and a commit under another would show
           somebody green deadlines and then create red ones. */
        if (uploadNotOffered(req, res)) return null;
        if (outOfScope(req, parsed.data.siteId, res)) return null;
        return clampForClient(req, parsed.data, res);
    }

    function uploadBytes(req: Request, res: Response): Buffer | null {
        const body = req.body as unknown;
        if (!Buffer.isBuffer(body) || body.length === 0) {
            res.status(400).json({ error: 'No file was uploaded. Send the file as the raw request body.' });
            return null;
        }
        if (body.length > MAX_UPLOAD_BYTES) {
            res.status(413).json({ error: `File is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.` });
            return null;
        }
        return body;
    }

    /** A filename is displayed back to operators, so it is stripped of
     *  anything that could be a path or markup before it is stored. */
    function uploadFilename(req: Request): string {
        const raw = String(req.get('X-Upload-Filename') ?? '').trim();
        return raw.replace(/[\\/]/g, '').replace(/[<>"'`]/g, '').slice(0, 160);
    }

    /**
     * The shared body of preview and commit: read the file, map it, validate
     * it, resolve zones and due times, and check it against what is already
     * imported for that site and day.
     */
/**
 * The same person at the same door, whatever reference came with them.
 *
 * Built by dedupeKeyFor with the reference blanked, so the normalising --
 * case, spacing, punctuation, the leading-number rule for an address -- is
 * the one function and not a second copy of it that drifts. See the two-key
 * note in analyse() for the nine deliveries this exists to catch.
 *
 * Null when there is not enough to be sure: a row with no name or no
 * address is not matched against anything, because a blank matching a blank
 * would hold back every incomplete row in the file as a duplicate of the
 * first one.
 */
function personKey(recipientName: unknown, addressLine: unknown, zip: unknown): string | null {
    const name = String(recipientName ?? '').trim();
    const address = String(addressLine ?? '').trim();
    if (name === '' || address === '') return null;
    return dedupeKeyFor({ externalRef: '', recipientName: name, addressLine: address, zip: String(zip ?? '').trim() });
}

    async function analyse(req: Request, res: Response, options: Options, bytes: Buffer) {
        const project = req.project!;
        const site = await siteOr404(project.id, options.siteId, res);
        if (!site) return null;

        const filename = uploadFilename(req);
        let sheet;
        try {
            sheet = await readSheet(bytes, filename);
        } catch (err) {
            res.status(400).json({ error: err instanceof ImportError ? err.message : 'The file could not be read as a spreadsheet or CSV.' });
            return null;
        }
        if (sheet.rows.length === 0) {
            res.status(400).json({ error: 'The file has a header row but no data rows.' });
            return null;
        }

        /* A HEADERLESS SHEET IS FINGERPRINTED BY ITS COLUMN SHAPES as well
           as its names, because its names are column letters and those are
           the same every morning whatever the columns hold. Omitted for
           every other sheet so the fingerprints already saved still match
           and nobody re-maps a layout that has not changed. */
        const fingerprint = headerFingerprint(sheet.headers, sheet.headerless ? sheet.shape : undefined);
        const saved = await savedMapping(project.id, options.siteId);
        const detected = autoMap(sheet.headers);
        // Precedence: what the operator sent, else a saved mapping whose
        // fingerprint still matches, else detection. A saved mapping from a
        // different layout is deliberately not reused.
        const savedUsable = saved !== null && saved.fingerprint === fingerprint;
        const mapping: Mapping = options.mapping ?? (savedUsable ? saved.mapping : detected);
        const mappingSource = options.mapping ? 'request' : (savedUsable ? 'saved' : 'detected');

        const missing = missingRequiredMappings(mapping);
        const settings = resolveSettings(project.settings);
        const serviceDate = options.serviceDate ?? todayIn(project.timezone);
        const receivedAt = options.receivedAt ? new Date(options.receivedAt) : new Date();

        const parsed: RowResult[] = missing.length > 0 ? [] : parseRows(sheet, mapping, site.state);
        const zipToZone = await zipZoneMap(client, project.id, serviceDate);
        /* Distances from THIS pharmacy, for the courier's band. Read once
           for the whole sheet like the zone map beside it: a three hundred
           row list would otherwise be three hundred lookups of a table that
           does not change while it is being read. */
        const payMiles = await siteZipMileMap(client, project.id, serviceDate);

        /* ───────── DUPLICATES AGAINST WHAT IS ALREADY IMPORTED FOR THIS DAY
         *
         * TWO KEYS, AND THE SECOND ONE IS WHY.
         *
         * `dedupe_key` treats a pharmacy reference as authoritative when
         * there is one -- see dedupeKeyFor in import-parse.ts -- which is
         * right nearly always and has one hole worth a second query.
         *
         * On 5 November nine deliveries were imported twice. The same nine
         * patients, the same nine addresses, the same day, the same
         * courier: once from the counter's own sheet as PAV1105B-04 and
         * again from their numbered sheet as 20068343. Two references, two
         * keys, two orders, no warning -- and nine invoice lines to
         * University Health for work that happened once. Four more went the
         * same way on the 9th.
         *
         * That was not the list deletions, though that is when it happened.
         * It is what this check does when one day's work arrives under two
         * reference schemes, and it will do it again on the next list
         * somebody imports twice from two sources.
         *
         * SO THE SECOND KEY IGNORES THE REFERENCE: the same person at the
         * same address on the same day, which is the question an operator
         * would ask if they were reading the sheet. It is built by the same
         * function with the reference blanked, so there is no second copy
         * of the normalising rules to drift from the first.
         *
         * IT WARNS, IT DOES NOT REFUSE. One patient really can have two
         * deliveries in a day -- two prescriptions the pharmacy sent as two
         * lines, a split consignment -- and those are exactly the rows this
         * will land on. They go in the same holding pen every other
         * duplicate goes in: the operator sees which order it matches and
         * ticks it through, or does not. Refusing them would be a worse
         * mistake than the one being fixed, because a delivery that never
         * gets imported is a patient who never gets their medication.
         *
         * A DIFFERENT PERSON AT ONE ADDRESS IS NOT FLAGGED, which matters
         * on this contract: a care home, a family, a block of flats. The
         * key carries the name.
         */
        const existing = new Map<string, number>();
        const existingByPerson = new Map<string, number>();
        if (parsed.length > 0) {
            const rs = await client.execute({
                sql: `SELECT id, dedupe_key, recipient_name, address_line, zip
                        FROM orders WHERE site_id = ? AND service_date = ? AND status != 'cancelled'`,
                args: [options.siteId, serviceDate],
            });
            for (const r of rs.rows) {
                const id = Number(r['id']);
                existing.set(String(r['dedupe_key']), id);
                /* Oldest wins, so the warning names the order that was there
                   first -- which is the one an operator should be looking
                   at when deciding whether this row is the same work. */
                const key = personKey(r['recipient_name'], r['address_line'], r['zip']);
                if (key !== null && !existingByPerson.has(key)) existingByPerson.set(key, id);
            }
        }

        const skip = new Set(options.skipRows);
        const acceptDup = new Set(options.acceptDuplicateRows);

        const rows: PreviewRow[] = parsed.map((p) => {
            const issues = [...p.issues];
            const zone = resolveZone(p.row.zip, zipToZone);
            const pay = payMiles.get(payKey(options.siteId, p.row.zip));
            const payZone = payZoneForMiles(pay?.miles ?? null);
            if (!zone && /^\d{5}$/.test(p.row.zip)) {
                issues.push({
                    row: p.row.row, field: 'zip', code: 'zone.outOfArea', severity: 'warning',
                    message: 'ZIP is outside the published zone list; it bills per mile and needs a distance before it can be priced.',
                });
            }

            const byReference = existing.get(p.row.dedupeKey) ?? null;
            if (byReference !== null && !p.issues.some((i) => i.code === 'duplicate.inFile')) {
                issues.push({
                    row: p.row.row, field: 'row', code: 'duplicate.imported', severity: 'warning',
                    message: `Already imported for this site and date as order ${byReference}.`,
                });
            }

            /* And the same person at the same door under a DIFFERENT
               reference, which the key above cannot see. See the two-key
               note on `existingByPerson`: this is the nine of 5 November.
               Only when the reference did not already match, so one row
               never carries two duplicate warnings about one order. */
            const byPerson = byReference === null
                ? (existingByPerson.get(personKey(p.row.recipientName, p.row.addressLine, p.row.zip) ?? '\u0000') ?? null)
                : null;
            if (byPerson !== null && !p.issues.some((i) => i.code === 'duplicate.inFile')) {
                issues.push({
                    row: p.row.row, field: 'row', code: 'duplicate.samePatient', severity: 'warning',
                    message: `Order ${byPerson} is already going to this patient at this address today, `
                        + 'under a different reference. Tick it through if this is a second delivery.',
                });
            }

            /* ONE FIELD FOR "WHICH ORDER THIS DUPLICATES", however it was
               found. The screen reads this to decide whether its checkbox
               accepts a duplicate or skips a row -- see ListImport.tsx --
               so a match it could not see would draw a tick box that can
               never be ticked, and the operator would be stuck with a row
               they cannot import and no way to say it is real. The issue
               code beside it says WHICH kind of match it was. */
            const duplicateOfOrderId = byReference ?? byPerson;

            const isDuplicate = p.duplicateOfRow !== null || duplicateOfOrderId !== null;
            const blocked = issues.some((i) => i.severity === 'error');
            const skipped = skip.has(p.row.row);
            // A duplicate is held back unless the operator says it is real.
            const willImport = !blocked && !skipped && (!isDuplicate || acceptDup.has(p.row.row));

            const due = dueTimesFor({ serviceType: p.row.serviceType, receivedAt }, settings);

            return {
                row: p.row.row,
                recipientName: p.row.recipientName,
                recipientPhone: p.row.recipientPhone,
                address: [p.row.addressLine, p.row.addressLine2].filter(Boolean).join(', '),
                city: p.row.city,
                state: p.row.state,
                zip: p.row.zip,
                serviceType: p.row.serviceType,
                quantity: Number.isFinite(p.row.quantity) ? p.row.quantity : 0,
                description: p.row.description,
                deliveryNotes: p.row.deliveryNotes,
                externalRef: p.row.externalRef,
                signatureRequired: p.row.signatureRequired,
                signatureRule: p.row.signatureRule,
                authorisedSigners: p.row.authorisedSigners,
                refrigerated: p.row.refrigerated,
                controlled: p.row.controlled,
                idRequired: p.row.idRequired,
                /* Through the shared presenter, so the chips a pharmacist
                   sees before confirming are the same chips they see on the
                   delivery afterwards. */
                handlingFlags: handlingFlags({
                    signatureRequired: p.row.signatureRequired,
                    signatureRule: p.row.signatureRule,
                    authorisedSigners: p.row.authorisedSigners,
                    refrigerated: p.row.refrigerated,
                    controlled: p.row.controlled,
                    idRequired: p.row.idRequired,
                }),
                zone,
                payZone,
                payMiles: pay?.miles ?? null,
                payBasis: pay?.basis ?? null,
                dueAt: due.dueAt ? due.dueAt.toISOString() : null,
                issues,
                mergedRows: p.mergedRows ?? [],
                duplicateOfRow: p.duplicateOfRow,
                duplicateOfOrderId,
                willImport,
            };
        });

        const digest = sha256(bytes);
        const sameFile = await client.execute({
            sql: 'SELECT id FROM daily_lists WHERE project_id = ? AND source_sha256 = ? LIMIT 1',
            args: [project.id, digest],
        });

        return {
            site,
            sheet,
            mapping,
            mappingSource,
            fingerprint,
            missing,
            serviceDate,
            receivedAt,
            rows,
            parsed,
            digest,
            alreadyImportedListId: sameFile.rows[0] ? Number(sameFile.rows[0]['id']) : null,
            settings,
        };
    }

    function summarise(rows: PreviewRow[]) {
        return {
            total: rows.length,
            willImport: rows.filter((r) => r.willImport).length,
            blocked: rows.filter((r) => r.issues.some((i) => i.severity === 'error')).length,
            duplicates: rows.filter((r) => r.duplicateOfRow !== null || r.duplicateOfOrderId !== null).length,
            outOfArea: rows.filter((r) => r.issues.some((i) => i.code === 'zone.outOfArea')).length,
            warnings: rows.filter((r) => r.issues.some((i) => i.severity === 'warning')).length,
        };
    }

    /* ------------------------------------------------------------ preview */

    router.post('/preview', operate, wrap(async (req, res) => {
        const options = readOptions(req, res);
        if (!options) return;
        const bytes = uploadBytes(req, res);
        if (!bytes) return;

        const a = await analyse(req, res, options, bytes);
        if (!a) return;

        // Counts only. Never the rows.
        await req.audit('list.preview', 'daily_list', a.site.code, {
            siteId: a.site.id, serviceDate: a.serviceDate, rows: a.rows.length,
            mappingSource: a.mappingSource, blocked: summarise(a.rows).blocked,
        });

        res.json({
            site: { id: a.site.id, code: a.site.code, name: a.site.name },
            serviceDate: a.serviceDate,
            receivedAt: a.receivedAt.toISOString(),
            sheetName: a.sheet.sheetName,
            headers: a.sheet.headers,
            /* So the mapping screen can say why the columns are called A, B
               and C, and that row 1 is a delivery rather than a lost label
               row. Without it that screen looks like a failed upload. */
            headerless: a.sheet.headerless,
            /* ONE REAL VALUE PER COLUMN, for the mapping dropdowns.
               A headerless sheet's columns are called A, B and C, which
               says nothing about what is in them -- and a swap between two
               columns of the same shape is invisible without this, because
               the fingerprint cannot see it either. Same authorisation as
               the preview rows below: shown to the operator doing the
               import, transient, never logged. Truncated because this is a
               label, not the data. */
            headerSamples: a.sheet.headers.map((_, i) => {
                const found = a.sheet.rows.find((r) => (r[i] ?? '').trim() !== '');
                return found ? (found[i] ?? '').trim().slice(0, 24) : '';
            }),
            mapping: a.mapping,
            mappingSource: a.mappingSource,
            headerFingerprint: a.fingerprint,
            missingRequired: a.missing,
            alreadyImportedListId: a.alreadyImportedListId,
            summary: summarise(a.rows),
            rows: a.rows,
        });
    }));

    /* ------------------------------------------------------------- commit */

    router.post('/', operate, wrap(async (req, res) => {
        const options = readOptions(req, res);
        if (!options) return;
        const bytes = uploadBytes(req, res);
        if (!bytes) return;

        const a = await analyse(req, res, options, bytes);
        if (!a) return;

        if (a.missing.length > 0) {
            res.status(400).json({
                error: 'The column mapping does not cover every required field.',
                details: a.missing.map((f) => `${f}: no column mapped`),
            });
            return;
        }
        const toImport = a.rows.filter((r) => r.willImport);
        if (toImport.length === 0) {
            res.status(400).json({ error: 'No rows would be imported. Fix the blocked rows or accept the duplicates first.' });
            return;
        }

        const project = req.project!;
        const username = req.session.user?.username ?? '';
        const receivedIso = a.receivedAt.toISOString();

        /* Orders are created ready for dispatch, not pending. The operator has
         * already reviewed every row in the preview and confirmed the import,
         * and the list itself is recorded as released; a second release gate
         * would only burn minutes off a two-hour clock that started when the
         * pharmacy sent the list. */
        const listRs = await client.execute({
            sql: `INSERT INTO daily_lists
                    (project_id, site_id, service_date, status, received_at, source_filename, source_sha256,
                     source_headers, row_count, order_count, skipped_count, imported_by)
                  VALUES (?, ?, ?, 'released', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            args: [
                project.id, a.site.id, a.serviceDate, receivedIso, uploadFilename(req), a.digest,
                /* The header row verbatim, in its own order. Everything in
                   daily_list_rows is aligned to this, so the two are written
                   by the same statement batch and cannot drift. */
                JSON.stringify(a.sheet.headers),
                a.rows.length, toImport.length, a.rows.length - toImport.length, username,
            ],
        });
        const listId = Number(listRs.rows[0]!['id']);

        // Row numbers line up: parsed and rows are built from the same array.
        const byRow = new Map(a.parsed.map((p) => [p.row.row, p.row]));

        /* Written in two batches rather than three statements per row.
         *
         * A three hundred row list is nine hundred statements, and awaiting
         * them one at a time took over a second while everything else in the
         * process queued behind it: during a wave, a courier's pickup manifest
         * waited the whole import (ticket 4.8 measured it, ticket 4.9 is this).
         * The same nine hundred statements as two batches take about eighty
         * milliseconds, because the cost was per round trip and per commit
         * rather than per row.
         *
         * It also makes the import atomic, which it was not. Before, a failure
         * halfway left the orders it had already written and a daily_lists row
         * claiming a count that was no longer true. A batch is one
         * transaction: it happens or it does not.
         */
        const orderStatements = toImport.map((r) => {
            const source = byRow.get(r.row)!;
            const due = dueTimesFor({ serviceType: source.serviceType, receivedAt: a.receivedAt }, a.settings);
            return {
                /* id_required WAS PARSED AND THEN DROPPED. The importer has
                   mapped nine spellings of it since ticket 0038, warned about
                   it, shown it in the preview, and never written it: it was
                   simply absent from this column list, so every imported
                   order arrived with the default of false however the sheet
                   was stamped. The pharmacies' ID protocol is the control
                   they talked about most on 8 October, and a courier was
                   being told nothing about it on any order that came from a
                   spreadsheet. Fixed here with the handling columns, because
                   they are the same bug: a field the parser knows and the
                   insert does not. */
                sql: `INSERT INTO orders
                        (project_id, site_id, daily_list_id, external_ref, service_type, service_date,
                         recipient_name, recipient_phone, address_line, address_line2, city, state, zip,
                         delivery_notes, zone, pay_zone, pay_miles, pay_basis, signature_required, id_required,
                         signature_rule, authorised_signers, refrigerated, controlled,
                         received_at, due_at, dedupe_key, status)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready') RETURNING id`,
                args: [
                    project.id, a.site.id, listId, source.externalRef, source.serviceType, a.serviceDate,
                    source.recipientName, source.recipientPhone, source.addressLine, source.addressLine2,
                    source.city, source.state, source.zip, source.deliveryNotes,
                    r.zone as InValue,
                    /* The courier's band and the distance behind it. Taken
                       from the previewed row rather than recomputed, so what
                       was confirmed on screen is what reaches the order. */
                    r.payZone as InValue, r.payMiles as InValue, r.payBasis as InValue,
                    source.signatureRequired ? 1 : 0, source.idRequired ? 1 : 0,
                    source.signatureRule, source.authorisedSigners, source.refrigerated ? 1 : 0,
                    source.controlled ? 1 : 0, receivedIso,
                    due.dueAt ? due.dueAt.toISOString() : null, source.dedupeKey,
                ] as InValue[],
            };
        });

        /* RETURNING inside a batch gives the ids back in the order they were
         * sent, which is what lets the packages and custody events be built
         * without a second read. */
        const orderResults = await client.batch(orderStatements, 'write');
        const orderIds = orderResults.map((rs) => Number(rs.rows[0]!['id']));

        const childStatements: Array<{ sql: string; args: InValue[] }> = [];

        /* ─────────────────────── THE SHEET, KEPT AS IT ARRIVED
         *
         * A pharmacy asked where the patient's telephone number had gone. It
         * was in the file they uploaded and not in the list they got back,
         * because the importer models eighteen fields and everything else in
         * the sheet was read, ignored and forgotten -- and nothing keeps the
         * file, so there was nowhere to go and look.
         *
         * The mapping decides what we ACT on. It should never have decided
         * what we KEEP: nine pharmacies export from systems we do not
         * control, and the set of columns we thought of was always going to
         * be short of the set they send.
         *
         * EVERY ROW OF THE SHEET, not every row that became a delivery. A
         * blocked row, a duplicate the operator held back and a box folded
         * into its series are exactly the rows somebody asks about a week
         * later -- "we sent 142 and you show 139" is a question about the
         * three. `outcome` answers it in one word and order_id says which
         * delivery a row became, if it became one.
         *
         * Written into the same batch as the orders, so a list either has
         * its source rows or does not exist. Half of this would be worse
         * than none of it: a file we claim to have kept and have not.
         */
        const orderIdByRow = new Map<number, number>();
        toImport.forEach((r, i) => { orderIdByRow.set(r.row, orderIds[i]!); });
        /* A collapsed box series is several sheet rows and one delivery, so
           the absorbed rows point at the delivery their series became. */
        const mergedIntoRow = new Map<number, number>();
        for (const r of toImport) {
            for (const merged of r.mergedRows) mergedIntoRow.set(merged, r.row);
        }

        a.sheet.rows.forEach((cells, i) => {
            const rowNumber = a.sheet.rowNumbers[i] ?? i + 1;
            const direct = orderIdByRow.get(rowNumber);
            const keeper = mergedIntoRow.get(rowNumber);
            const orderId = direct ?? (keeper === undefined ? null : orderIdByRow.get(keeper) ?? null);
            const outcome = direct !== undefined ? 'imported' : (orderId === null ? 'skipped' : 'merged');
            childStatements.push({
                sql: `INSERT INTO daily_list_rows
                        (project_id, daily_list_id, row_number, cells, order_id, outcome)
                      VALUES (?, ?, ?, ?, ?, ?)`,
                args: [project.id, listId, rowNumber, JSON.stringify(cells), orderId, outcome],
            });
        });

        toImport.forEach((r, i) => {
            const source = byRow.get(r.row)!;
            const orderId = orderIds[i]!;
            childStatements.push({
                sql: `INSERT INTO packages (project_id, order_id, description, quantity, signature_required)
                      VALUES (?, ?, ?, ?, ?)`,
                args: [project.id, orderId, source.description, source.quantity, source.signatureRequired ? 1 : 0],
            });
            /* Every order starts its chain of custody where it entered the
             * system. Without this the record for the ~95 percent of orders
             * that arrive on a list would begin at assignment, with nothing
             * saying where they came from, which is not a chain Scope 1.2.7
             * would accept. */
            childStatements.push(custodyEventStatement({
                projectId: project.id, orderId, type: 'created', at: a.receivedAt,
                actor: username, fromStatus: '', toStatus: 'ready',
                reason: `Imported from the ${a.site.code} list for ${a.serviceDate}, row ${r.row}.`,
            }));
        });

        try {
            await client.batch(childStatements, 'write');
        } catch (err) {
            /* The orders are committed and their packages and custody events
             * are not, which is the one partial state two batches can produce.
             * An order with no chain of custody is worse than no order, so
             * take them back out and fail. Deleting them is possible because
             * nothing has been written about them yet: the append-only
             * trigger is on custody_events, and there are none. */
            await client.batch(
                orderIds.map((id) => ({ sql: 'DELETE FROM orders WHERE id = ?', args: [id] as InValue[] })),
                'write',
            ).catch(() => { /* the throw below is what matters */ });
            await client.execute({ sql: 'DELETE FROM daily_lists WHERE id = ?', args: [listId] });
            throw err;
        }

        const created = orderIds.length;

        if (options.saveMapping) {
            await client.execute({
                sql: `INSERT INTO import_mappings (project_id, site_id, mapping, header_fingerprint, updated_by, updated_at)
                      VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                      ON CONFLICT(project_id, site_id) DO UPDATE SET
                        mapping = excluded.mapping, header_fingerprint = excluded.header_fingerprint,
                        updated_by = excluded.updated_by, updated_at = CURRENT_TIMESTAMP`,
                args: [project.id, a.site.id, JSON.stringify(a.mapping), a.fingerprint, username],
            });
        }

        const summary = summarise(a.rows);
        // Counts and ids only. No recipient, no address, no filename content.
        await req.audit('list.import', 'daily_list', String(listId), {
            siteId: a.site.id, siteCode: a.site.code, serviceDate: a.serviceDate,
            rows: a.rows.length, orders: created, blocked: summary.blocked,
            duplicates: summary.duplicates, outOfArea: summary.outOfArea,
            mappingSource: a.mappingSource,
        });

        res.status(201).json({
            id: listId,
            site: { id: a.site.id, code: a.site.code, name: a.site.name },
            serviceDate: a.serviceDate,
            receivedAt: receivedIso,
            summary: { ...summary, imported: created },
            /* THE DELIVERIES IT MADE, in the order they were written.
             *
             * Added so the screen that imported them can hand them straight
             * to a driver without a second round trip to find out what it
             * just created. Additive: nothing that ignored this field
             * behaves differently, and the ids are already in hand here --
             * the RETURNING in the batch above produced them. */
            orderIds,
            mappingSaved: options.saveMapping,
        });
    }));

    /* -------------------------------------------------------------- reads */

    /* The uploads as a file: which list arrived when, how many rows it held
       and how many became orders. Counts and filenames, never the rows
       inside, so it names no patient; the rows themselves are the orders
       export, which says plainly that it does.
       
       Scoped like the list, so a pharmacy exports its own uploads and not the
       counter next door's. Declared before '/:id'. */
    router.get('/export.xlsx', readers, wrap(async (req, res) => {
        const where: string[] = ['l.project_id = ?'];
        const args: InValue[] = [req.project!.id];

        const allowed = allowedSiteIds(req);
        if (allowed !== null) {
            if (allowed.length === 0) where.push('1 = 0');
            else { where.push(`l.site_id IN (${allowed.map(() => '?').join(',')})`); args.push(...allowed); }
        }
        const on = String(req.query['serviceDate'] ?? '');
        if (/^\d{4}-\d{2}-\d{2}$/.test(on)) { where.push('l.service_date = ?'); args.push(on); }

        const rs = await client.execute({
            sql: `SELECT l.*, s.name AS site_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  WHERE ${where.join(' AND ')}
                  ORDER BY l.service_date DESC, l.id DESC LIMIT ${EXPORT_MAX_ROWS + 1}`,
            args,
        });
        if (tooManyRows(res, rs.rows.length, 'uploads')) return;

        const rows = rs.rows.map((r) => ({
            serviceDate: String(r['service_date']),
            pharmacy: String(r['site_name']),
            receivedAt: String(r['received_at']),
            filename: String(r['source_filename']),
            rowCount: Number(r['row_count']),
            orderCount: Number(r['order_count']),
            skippedCount: Number(r['skipped_count']),
            importedBy: String(r['imported_by']),
        }));

        await sendSpreadsheet(req, res, {
            sheetName: 'Uploads',
            columns: [
                { header: 'Service date', key: 'serviceDate', width: 13 },
                { header: 'Pharmacy', key: 'pharmacy', width: 26 },
                { header: 'Received', key: 'receivedAt', width: 22 },
                { header: 'File', key: 'filename', width: 30 },
                { header: 'Rows in the file', key: 'rowCount', width: 16 },
                { header: 'Became orders', key: 'orderCount', width: 15 },
                { header: 'Skipped', key: 'skippedCount', width: 10 },
                { header: 'Uploaded by', key: 'importedBy', width: 20 },
            ],
            rows,
            filename: `uploads-${/^\d{4}-\d{2}-\d{2}$/.test(on) ? on : 'all'}.xlsx`,
            about: [
                ['What this is', 'Which daily list arrived when, and how much of it became deliveries.'],
                ['Received', 'When the list reached us. Every deadline on its deliveries is measured from here.'],
                ['Times', req.project!.timezone],
            ],
            /* Counts and filenames. The rows inside a list are the orders
               export, which says plainly that it carries patients. */
            containsPatientData: false,
            auditAction: 'list.export',
            auditEntity: 'report',
            auditEntityId: on || 'all',
        });
    }));

    router.get('/', readers, wrap(async (req, res) => {
        const on = String(req.query['serviceDate'] ?? '');
        const where: string[] = ['l.project_id = ?'];
        const args: InValue[] = [req.project!.id];

        /* THE SCOPE GOES ON FIRST AND IS NOT A PARAMETER. A pharmacy sees the
           lists for its own counters; an unscoped one sees nothing, which is
           what `1 = 0` says. Narrowing afterwards by siteId can only ever
           reduce this further. */
        const allowed = allowedSiteIds(req);
        if (allowed !== null) {
            if (allowed.length === 0) where.push('1 = 0');
            else { where.push(`l.site_id IN (${allowed.map(() => '?').join(',')})`); args.push(...allowed); }
        }

        if (/^\d{4}-\d{2}-\d{2}$/.test(on)) { where.push('l.service_date = ?'); args.push(on); }
        if (req.query['siteId']) {
            const asked = Number(req.query['siteId']);
            if (outOfScope(req, asked, res)) return;
            where.push('l.site_id = ?');
            args.push(asked);
        }

        const rs = await client.execute({
            /* The uploader's name beside their username, for the same
               reason as the custody table in modules/uh/orders.ts: a
               pharmacy counter's username is an address, and "BY" was a
               column of them. LEFT JOIN, so a list uploaded by an account
               that has since gone still lists. */
            sql: `SELECT l.*, s.code AS site_code, s.name AS site_name, u.name AS imported_by_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  LEFT JOIN users u ON u.username = l.imported_by
                  WHERE ${where.join(' AND ')}
                  ORDER BY l.service_date DESC, l.id DESC LIMIT 100`,
            args,
        });
        /* HOW MUCH OF EACH LIST HAS BEEN DRIVEN.
         *
         * A second query rather than a subquery in the one above, and
         * bounded to the hundred ids that came back: it reads through
         * `orders_list_idx` for those lists only, instead of scanning every
         * worked order in the project to group it.
         *
         * It is here so the Delete button can say "7 deliveries drivers
         * have already handled" BEFORE it is pressed. The whole lesson of
         * 9 November is that the one dialog in the way said nothing a person
         * could weigh, so it got the reflex it deserved -- and a guard the
         * server enforces after the click is still a surprise if the screen
         * never mentioned it. */
        const listIds = rs.rows.map((r) => Number(r['id']));
        const driven = new Map<number, number>();
        if (listIds.length > 0) {
            const marks = listIds.map(() => '?').join(',');
            const states = WORKED_STATUSES.map(() => '?').join(',');
            const workRs = await client.execute({
                sql: `SELECT daily_list_id, COUNT(*) AS n FROM orders
                       WHERE project_id = ? AND daily_list_id IN (${marks})
                         AND status IN (${states})
                       GROUP BY daily_list_id`,
                args: [req.project!.id, ...listIds, ...WORKED_STATUSES],
            });
            for (const w of workRs.rows) driven.set(Number(w['daily_list_id']), Number(w['n']));
        }

        /* ───────── AND HOW MUCH OF EACH LIST IS STILL WAITING FOR A DRIVER
         *
         * So the Cluster button on the row can grey out once there is
         * nothing left to cluster. The server already refuses a second
         * pass -- /runs/split offers only unassigned orders, and
         * /split/apply re-checks every id and rejects the whole body if
         * one has moved -- so this is not a safety control. It is the
         * screen telling the truth: a live button on a finished list is an
         * invitation to press it, and what it does is open a dialog
         * offering nobody any work.
         *
         * THE SAME THREE RULES THE SPLIT ITSELF USES, which is why they
         * are spelled out rather than approximated as "status = ready":
         *   - ready or pending, the SPLITTABLE rule in runs.ts
         *   - not already on a run that is not cancelled
         *   - not STAT, which the clusterer holds back on purpose
         * Approximating any one of them gives a row that says "nothing
         * left" over work there is, or stays lit over a list that is done.
         */
        const waiting = new Map<number, number>();
        if (listIds.length > 0) {
            const marks = listIds.map(() => '?').join(',');
            const waitRs = await client.execute({
                sql: `SELECT o.daily_list_id, COUNT(*) AS n FROM orders o
                       WHERE o.project_id = ? AND o.daily_list_id IN (${marks})
                         AND o.status IN ('ready', 'pending')
                         AND o.service_type != 'stat'
                         AND NOT EXISTS (
                               SELECT 1 FROM run_stops rs
                                JOIN runs r ON r.id = rs.run_id
                                WHERE rs.order_id = o.id AND r.status != 'cancelled')
                       GROUP BY o.daily_list_id`,
                args: [req.project!.id, ...listIds],
            });
            for (const w of waitRs.rows) waiting.set(Number(w['daily_list_id']), Number(w['n']));
        }

        res.json(rs.rows.map((r) => ({
            id: Number(r['id']),
            site: { id: Number(r['site_id']), code: String(r['site_code']), name: String(r['site_name']) },
            /** Deliveries on this list a driver has picked up, delivered or
             *  failed. Zero means it can be withdrawn in one click. */
            driverWorkCount: driven.get(Number(r['id'])) ?? 0,
            /** Deliveries on this list the clusterer would still offer.
             *  Zero means every one of them is on a driver's run already,
             *  and the Cluster button has nothing to do. */
            unclusteredCount: waiting.get(Number(r['id'])) ?? 0,
            serviceDate: String(r['service_date']),
            status: String(r['status']),
            receivedAt: String(r['received_at']),
            sourceFilename: String(r['source_filename']),
            rowCount: Number(r['row_count']),
            orderCount: Number(r['order_count']),
            skippedCount: Number(r['skipped_count']),
            importedBy: String(r['imported_by']),
            /** Their name now, or '' when the account is gone. */
            importedByName: String(r['imported_by_name'] ?? ''),
            createdAt: r['created_at'],
        })));
    }));

    router.get('/mappings/:siteId', dispatchOnly, wrap(async (req, res) => {
        const siteId = Number(req.params['siteId']);
        const site = await siteOr404(req.project!.id, siteId, res);
        if (!site) return;
        const saved = await savedMapping(req.project!.id, siteId);
        res.json({ siteId, mapping: saved?.mapping ?? null, headerFingerprint: saved?.fingerprint ?? null, fields: IMPORT_FIELDS });
    }));

    router.delete('/mappings/:siteId', dispatchOnly, wrap(async (req, res) => {
        const siteId = Number(req.params['siteId']);
        const site = await siteOr404(req.project!.id, siteId, res);
        if (!site) return;
        await client.execute({ sql: 'DELETE FROM import_mappings WHERE project_id = ? AND site_id = ?', args: [req.project!.id, siteId] });
        await req.audit('list.mapping.clear', 'site', site.code, { siteId });
        res.json({ ok: true, siteId });
    }));

    /* ─────────────────────────────────────────── one list, as a file
     *
     * "Send me the list the pharmacy sent" was answered by filtering the
     * orders export to a date and a pharmacy, and that answer is wrong
     * twice: a pharmacy can send two lists for one day, and an order added
     * by hand afterwards falls inside the same filter without belonging to
     * any list. Keyed on daily_list_id, this is exactly the rows that import
     * created and nothing else.
     *
     * IT IS NOT THE UPLOADED FILE. Nothing keeps that: preview and commit
     * take the same bytes and nothing is staged between them, so an operator
     * who walks away leaves no patient addresses behind -- see the header of
     * this file. What this returns is what the import MADE of that file,
     * which is the thing that can be reconciled against it.
     *
     * THE SCOPING IS THE SAME AS '/:id' BELOW, including answering 404 and
     * not 403 for a list belonging to another pharmacy. This is keyed by an
     * id, and "not yours" to a number lets somebody count how many lists
     * another pharmacy has uploaded by walking ids. A copy of that rule that
     * answered 403 here would hand that back through the export instead.
     */
    router.get('/:id/export.xlsx', readers, wrap(async (req, res) => {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Import not found' }); return; }

        const listRs = await client.execute({
            sql: `SELECT l.*, s.code AS site_code, s.name AS site_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  WHERE l.project_id = ? AND l.id = ?`,
            args: [req.project!.id, id],
        });
        const l = listRs.rows[0];
        if (!l) { res.status(404).json({ error: 'Import not found' }); return; }
        const allowed = allowedSiteIds(req);
        if (allowed !== null && !allowed.includes(Number(l['site_id']))) {
            res.status(404).json({ error: 'Import not found' });
            return;
        }

        const rs = await client.execute({
            sql: `SELECT o.*, (SELECT SUM(quantity) FROM packages p WHERE p.order_id = o.id) AS package_qty
                  FROM orders o
                  WHERE o.project_id = ? AND o.daily_list_id = ?
                  ORDER BY o.id
                  LIMIT ${EXPORT_MAX_ROWS + 1}`,
            args: [req.project!.id, id],
        });
        if (tooManyRows(res, rs.rows.length, 'orders')) return;

        /* ─────────────── THE PHARMACY'S OWN COLUMNS, GIVEN BACK
         *
         * This export answers "send me the list we sent you", and until
         * 4 November it answered with fifteen columns of ours and none of
         * theirs. A pharmacy asked where the patient's telephone number
         * had gone: it was in the file they uploaded, it is in `orders`,
         * and it was in neither this sheet nor anything else they could
         * reach. Every column the importer does not model was worse off
         * still -- it had stopped existing.
         *
         * So every column of the upload comes back, after ours, in the
         * order the pharmacy wrote them. Ours first because this sheet is
         * read for what happened to the delivery; theirs after because
         * that is what makes the two files line up row by row.
         *
         * EMPTY FOR A LIST IMPORTED BEFORE 0060, which kept nothing and
         * cannot be reconstructed. That reads as a sheet with no extra
         * columns rather than as a file that had none. */
        const headers = parseHeaders(l['source_headers']);
        const sheetRows = headers.length === 0 ? new Map<number, string[]>() : new Map(
            (await client.execute({
                sql: 'SELECT order_id, cells FROM daily_list_rows WHERE daily_list_id = ? AND order_id IS NOT NULL',
                args: [id],
            })).rows.map((r) => [Number(r['order_id']), parseCells(r['cells'])]),
        );
        /* Prefixed, because a pharmacy heading its column "Status" would
           otherwise land on ours and one of the two would be dropped. */
        const key = (i: number) => `src${i}`;

        const rows = rs.rows.map((o) => ({
            ...Object.fromEntries(headers.map((_, i) => [key(i), sheetRows.get(Number(o['id']))?.[i] ?? ''])),
            reference: String(o['external_ref'] ?? ''),
            serviceType: String(o['service_type'] ?? ''),
            status: String(o['status'] ?? ''),
            patient: String(o['recipient_name'] ?? ''),
            address: [String(o['address_line'] ?? ''), String(o['address_line2'] ?? '')].filter(Boolean).join(', '),
            city: String(o['city'] ?? ''),
            zip: String(o['zip'] ?? ''),
            /* The words rather than a blank, as the orders export does: an
               empty cell for an out-of-area delivery reads as missing data. */
            zone: o['zone'] === null ? 'out of area' : Number(o['zone']),
            packages: o['package_qty'] === null ? 0 : Number(o['package_qty']),
            signature: o['signature_required'] ? 'required' : '',
            notes: String(o['delivery_notes'] ?? ''),
            courier: String(o['assigned_to_username'] ?? ''),
            dueAt: String(o['due_at'] ?? ''),
            deliveredAt: String(o['delivered_at'] ?? ''),
            failureReason: String(o['failure_reason'] ?? '').replace(/_/g, ' '),
        }));

        const skipped = Number(l['skipped_count'] ?? 0);
        await sendSpreadsheet(req, res, {
            sheetName: 'List',
            columns: [
                /* The pharmacy's own handle first: this sheet exists to be
                   read beside the file they sent, and the reference is the
                   column both sides have. */
                { header: 'Reference', key: 'reference', width: 16 },
                { header: 'Service', key: 'serviceType', width: 10 },
                { header: 'Status', key: 'status', width: 13 },
                { header: 'Patient', key: 'patient', width: 24 },
                { header: 'Address', key: 'address', width: 34 },
                { header: 'City', key: 'city', width: 16 },
                { header: 'ZIP', key: 'zip', width: 8 },
                { header: 'Zone', key: 'zone', width: 10 },
                { header: 'Packages', key: 'packages', width: 10 },
                { header: 'Signature', key: 'signature', width: 11 },
                { header: 'Notes', key: 'notes', width: 30 },
                { header: 'Courier', key: 'courier', width: 16 },
                { header: 'Due', key: 'dueAt', width: 22 },
                { header: 'Delivered', key: 'deliveredAt', width: 22 },
                { header: 'Not delivered because', key: 'failureReason', width: 22 },
                /* Theirs, exactly as they headed them. */
                ...headers.map((h, i) => ({ header: h === '' ? `Column ${i + 1}` : h, key: key(i), width: 18 })),
            ],
            rows,
            /* Named after the list rather than after today: this file is
               about one upload and gets opened next to the pharmacy's copy
               of it, possibly weeks later. */
            filename: `list-${id}-${String(l['site_code'])}-${String(l['service_date'])}.xlsx`,
            about: [
                ['What this is', headers.length === 0
                    ? 'The deliveries this upload created. The uploaded file was not kept for this list.'
                    : 'The deliveries this upload created, and every column of the file you sent, as you sent it.'],
                ['Pharmacy', String(l['site_name'])],
                ['Service date', String(l['service_date'])],
                ['Uploaded file', String(l['source_filename'] ?? '')],
                ['Received', String(l['received_at'] ?? '')],
                ['Uploaded by', String(l['imported_by'] ?? '')],
                /* Rows in against deliveries out, stated rather than left to
                   be worked out from two numbers. A list where they differ
                   is the one somebody is reconciling. */
                ['Rows in the file', String(l['row_count'] ?? '')],
                ['Deliveries created', String(l['order_count'] ?? '')],
                ['Rows skipped', skipped === 0 ? 'none' : String(skipped)],
                ['Times', req.project!.timezone],
            ],
            /* Patient names and home addresses are in the List sheet. */
            containsPatientData: true,
            /* A DISTINCT ACTION FROM list.read. Reading a list on a screen
               and taking a copy of it out of the building are different
               events, and a trail that called them the same thing could not
               answer which one happened. */
            auditAction: 'list.export',
            auditEntity: 'daily_list',
            auditEntityId: String(id),
            auditDetail: { siteId: Number(l['site_id']), orders: rows.length },
        });
    }));

    /* ─────────────────────────────────── deleting a list, completely
     *
     * "We sent the wrong file" is the commonest thing that goes wrong with
     * an upload, and this is the answer to it.
     *
     * IT DELETES. Until 4 November it cancelled: the orders stayed as rows
     * with status 'cancelled', excluded from the board, the sweeps, the
     * texts and the next upload's duplicate check. That is what this system
     * had always meant by gone, and it was chosen because custody_events is
     * append-only by database trigger and removing the rows means dropping
     * that trigger inside a web request.
     *
     * Changed on instruction, with the trade stated and accepted: a deleted
     * list is gone from everywhere, including deliveries a courier
     * collected, delivered, photographed and got signed for, and including
     * ones already on an invoice that has been issued. There is no undo and
     * nothing to restore from.
     *
     * WHAT SURVIVES IS THE AUDIT ROW. audit_events is never touched here, so
     * the record that a list was deleted -- by whom, when, from which
     * pharmacy, for which day, and how much went with it -- outlives the
     * data. That is the difference between a deletion and a disappearance.
     *
     * THE TRIGGERS COME BACK IN A `finally`. The retention purge does the
     * same dance and says why: the protection is never relaxed for the
     * application, only for an operation somebody asked for. The residual
     * risk the old comment named is real and unchanged -- a process killed
     * between the DROP and the CREATE leaves the evidence tables
     * unprotected until the next deploy runs migrations again. It is a
     * narrow window, it is the price of the instruction, and it is written
     * down here rather than discovered.
     *
     * ORDER MATTERS, and it is children first for a reason: SQLite enforces
     * the foreign keys, so a parent deleted before its children fails the
     * whole statement and leaves half a list. Everything that points at an
     * order goes before the order does.
     *
     * A REATTEMPT OF A DELETED DELIVERY IS NOT ITSELF DELETED. It is a
     * different delivery, on a different list, possibly already done. Its
     * pointer back is cleared instead, so what remains is a real order that
     * has forgotten what it was a second go at -- which is true, and better
     * than deleting work nobody asked to delete.
     *
     * DISPATCH ONLY, unlike upload and download. A pharmacy may send a list
     * and read its own back; destroying one is not theirs to do.
     */
    /* `confirmDeliveries` is the guard, and it is a number rather than a
       boolean on purpose: a boolean can be sent by a client that never
       looked, and the whole failure of 9 November was nobody looking. To
       fill this in, the caller has to have read how much driven work is on
       the list. See WORKED_STATUSES in modules/uh/order-delete.ts. */
    const Remove = z.object({
        reason: z.string().trim().max(200).optional(),
        /* `confirmDeliveries` was the typed count that let a worked list be
           deleted after all. Gone from 20 December 2026: no count unlocks
           that any more. A client still sending it is not refused -- the key
           is simply not read. */
    });
    /* A withdrawal always says why, because the sentence is written into the
       custody record of every delivery it cancels. */
    const WithdrawBody = z.object({
        reason: z.string().trim().min(DELETE_REASON_MIN, `The reason needs at least ${DELETE_REASON_MIN} characters.`).max(200),
    });

    /* Everything that points at an order, children first.
     *
     * Listed rather than discovered, so adding a table that references
     * orders and forgetting this list is a failed DELETE in a test rather
     * than a row left pointing at nothing in production. The two guarded
     * tables are first because they are the ones the triggers protect and
     * the window they are unprotected for should be as short as the work
     * allows. */
    const CHILDREN_BY_ORDER = [
        'order_messages',
        'custody_events',
        'patient_messages',
        'delivery_requests',
        'discrepancies',
        'invoice_lines',
        'notifications',
        'run_stops',
        'packages',
        'daily_list_rows',
    ] as const;

    const APPEND_ONLY = [
        { table: 'custody_events', trigger: 'custody_events_no_delete' },
        { table: 'order_messages', trigger: 'order_messages_no_delete' },
    ] as const;

    router.delete('/:id', adminOnly, wrap(async (req, res) => {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Import not found' }); return; }

        const parsedBody = Remove.safeParse(req.body ?? {});
        if (!parsedBody.success) {
            res.status(400).json({ error: 'Invalid request', details: parsedBody.error.issues.map((i) => i.message) });
            return;
        }

        const projectId = req.project!.id;
        const listRs = await client.execute({
            sql: `SELECT l.*, s.code AS site_code, s.name AS site_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  WHERE l.project_id = ? AND l.id = ?`,
            args: [projectId, id],
        });
        const l = listRs.rows[0];
        if (!l) { res.status(404).json({ error: 'Import not found' }); return; }
        /* The same 404-not-403 as the routes above it: this is keyed by an
           id, and "not yours" to a number lets somebody count another
           pharmacy's lists by walking them. */
        const allowed = allowedSiteIds(req);
        if (allowed !== null && !allowed.includes(Number(l['site_id']))) {
            res.status(404).json({ error: 'Import not found' });
            return;
        }

        const ordersRs = await client.execute({
            sql: 'SELECT id FROM orders WHERE project_id = ? AND daily_list_id = ?',
            args: [projectId, id],
        });
        const ids = ordersRs.rows.map((o) => Number(o['id']));

        /* ── THE GUARD. Read the full note in modules/uh/order-delete.ts. ──
           Withdrawing a list uploaded from the wrong file stays one call,
           because that is a thing people do correctly several times a week.
           A list a driver has worked is not deleted here at all, from
           20 December 2026. Between 11 November and then a typed count and a
           reason unlocked it, and on 18 December both were supplied sixteen
           times in eleven minutes. The count asked the operator to look; it
           did not ask them to be right. What this answers now is the only
           thing left to say: use withdraw, which keeps the work. */
        const at_stake = await workedAmong(client, projectId, ids);
        if (at_stake.worked > 0) {
            res.status(409).json({
                error: `This list holds ${at_stake.worked} `
                    + `${at_stake.worked === 1 ? 'delivery a driver has' : 'deliveries drivers have'} `
                    + 'already handled, so it cannot be deleted. Withdraw it instead: the driven '
                    + 'work stays on the record and the rest is cancelled.',
                code: 'list.hasDriverWork',
                worked: at_stake.worked,
                byStatus: Object.entries(at_stake.byStatus).map(([k, n]) => `${k}:${n}`),
                files: at_stake.files,
            });
            return;
        }

        /* THE ROWS GO HERE, in modules/uh/order-delete.ts, which counts the
           statuses and reads the run ids and the S3 keys before anything is
           removed -- afterwards there is nothing left to count, and the
           audit row below is the only account of what this took. Deleting
           ONE order uses the same function. */
        const { removed, fileKeys, byStatus, touchedRuns: touched } = await deleteOrders(client, projectId, ids);

        /* Rows of the sheet that never became an order -- blocked, skipped,
           or folded into a box series -- are keyed to the LIST rather than
           to an order, so deleteOrders above cannot have reached them and
           they need their own sweep. */
        await client.execute({ sql: 'DELETE FROM daily_list_rows WHERE daily_list_id = ?', args: [id] });

        /* A PLANNED run this emptied is a round nobody is doing. Only the
           ones it emptied, and only planned ones: a started run is a thing
           that happened, and deleting it would remove the record that a
           courier went out. */
        const emptiedRuns = await emptyPlannedRuns(client, projectId, touched);

        await client.execute({
            sql: 'DELETE FROM daily_lists WHERE project_id = ? AND id = ?',
            args: [projectId, id],
        });

        /* WRITTEN AFTER THE DELETE AND BEFORE THE RESPONSE. audit_events is
           not touched by any of the above, so this outlives everything it
           describes -- which is the whole of what is left to say a list ever
           existed. */
        await req.audit('list.delete', 'daily_list', String(id), {
            siteId: Number(l['site_id']),
            serviceDate: String(l['service_date']),
            sourceFilename: String(l['source_filename'] ?? ''),
            ordersDeleted: removed,
            /* Flattened: the audit detail takes scalars and arrays, and
               "what state were they in" is the part somebody will want
               from this row a year from now. */
            byStatus: Object.entries(byStatus).map(([k, n]) => `${k}:${n}`),
            /* THE NUMBER THAT MATTERS A YEAR FROM NOW, said on its own
               rather than left to be worked out of byStatus. Reading the
               9 November trail, the question asked of every one of those
               twenty-five rows was "had anybody driven it" -- and answering
               it meant summing three of the byStatus keys and knowing which
               three. This says it. Zero is the ordinary case: a bad import
               withdrawn before anybody set off. */
            driverWorkDeleted: at_stake.worked,
            filesDeleted: fileKeys.length,
            runsRemoved: emptiedRuns,
            reason: (parsedBody.data.reason ?? '').slice(0, 200),
            /* Said plainly in the trail, because somebody reading it a year
               from now needs to know this was not a cancellation. */
            permanent: true,
        });

        /* The bucket last, and never fatal. The record is already gone; a
           network blip reaching S3 must not turn a completed delete into a
           500 that invites somebody to press it again. Orphans are findable
           by key prefix and the lifecycle rule collects them. */
        const { filesRemoved, filesLeftBehind } = await removeObjects(storage, fileKeys);

        res.json({
            ok: true,
            id,
            deleted: removed,
            byStatus,
            filesDeleted: fileKeys.length,
            filesRemovedFromStorage: filesRemoved,
            filesLeftInStorage: filesLeftBehind,
            runsRemoved: emptiedRuns,
            permanent: true,
        });
    }));


    /* ── WITHDRAW: what a list gets instead of deletion. 20 December 2026. ──
     *
     * The list is marked cancelled and stays on the screen. Every delivery
     * on it that nobody has driven -- pending, ready, assigned -- is
     * cancelled through the ordinary custody event, with the reason written
     * into its record behind WITHDRAWN_REASON_PREFIX. Every delivery a
     * driver has collected, delivered or attempted is left exactly as it is:
     * on the driver's record, on the invoice, in the proof-of-delivery
     * email. Nothing is destroyed and the restore route below undoes it.
     *
     * A LEAD MAY WITHDRAW A LIST NOBODY HAS DRIVEN, which is the wrong-file
     * case dispatch meets several times a week. A list with driven work on
     * it is an administrator's to withdraw, for the same reason deleting is:
     * cancelling the rest of a day's route out from under the drivers is
     * not a dispatch chair's call to make alone. */
    router.post('/:id/withdraw', dispatchOnly, wrap(async (req, res) => {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Import not found' }); return; }

        const parsedBody = WithdrawBody.safeParse(req.body ?? {});
        if (!parsedBody.success) {
            res.status(400).json({ error: 'Invalid request', details: parsedBody.error.issues.map((i) => i.message) });
            return;
        }

        const projectId = req.project!.id;
        const listRs = await client.execute({
            sql: `SELECT l.*, s.code AS site_code, s.name AS site_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  WHERE l.project_id = ? AND l.id = ?`,
            args: [projectId, id],
        });
        const l = listRs.rows[0];
        if (!l) { res.status(404).json({ error: 'Import not found' }); return; }
        const allowed = allowedSiteIds(req);
        if (allowed !== null && !allowed.includes(Number(l['site_id']))) {
            res.status(404).json({ error: 'Import not found' });
            return;
        }
        if (String(l['status']) === 'cancelled') {
            res.status(409).json({ error: 'This list has already been taken off.', code: 'list.alreadyWithdrawn' });
            return;
        }

        const ordersRs = await client.execute({
            sql: 'SELECT * FROM orders WHERE project_id = ? AND daily_list_id = ? ORDER BY id',
            args: [projectId, id],
        });
        const ids = ordersRs.rows.map((o) => Number(o['id']));
        const at_stake = await workedAmong(client, projectId, ids);
        if (at_stake.worked > 0 && req.membership?.role !== 'admin') {
            res.status(403).json({
                error: `${at_stake.worked} ${at_stake.worked === 1 ? 'delivery' : 'deliveries'} on this list `
                    + `${at_stake.worked === 1 ? 'has' : 'have'} been driven. Only an administrator may take it off.`,
                code: 'list.hasDriverWork',
                worked: at_stake.worked,
                byStatus: Object.entries(at_stake.byStatus).map(([k, n]) => `${k}:${n}`),
            });
            return;
        }

        const settings = resolveSettings(req.project!.settings);
        const actor = req.session.user?.username ?? '';
        const reason = `${WITHDRAWN_REASON_PREFIX} ${parsedBody.data.reason}`;
        const at = new Date();
        let cancelled = 0;
        for (const row of ordersRs.rows) {
            const status = String(row['status']);
            if (status !== 'pending' && status !== 'ready' && status !== 'assigned') continue;
            /* Through recordOrderEvent and not an UPDATE, so the custody row
               and the status cannot disagree, and so that whatever a
               cancellation is made to do later happens here too. */
            await recordOrderEvent(client, {
                projectId,
                order: Object.fromEntries(Object.entries(row)) as unknown as OrderStateRow,
                actor,
                settings,
                timezone: req.project!.timezone,
                event: { type: 'cancelled', at, reason },
            });
            cancelled += 1;
        }

        await client.execute({
            sql: "UPDATE daily_lists SET status = 'cancelled' WHERE project_id = ? AND id = ?",
            args: [projectId, id],
        });

        await req.audit('list.withdraw', 'daily_list', String(id), {
            siteId: Number(l['site_id']),
            serviceDate: String(l['service_date']),
            sourceFilename: String(l['source_filename'] ?? ''),
            ordersCancelled: cancelled,
            /* The number the 18 December trail had to be reconstructed for,
               said on its own: how much driven work this touched. Zero of it
               was destroyed, which `permanent: false` says, and this says
               how much there was to keep. */
            driverWorkKept: at_stake.worked,
            byStatus: Object.entries(at_stake.byStatus).map(([k, n]) => `${k}:${n}`),
            reason: parsedBody.data.reason.slice(0, 200),
            permanent: false,
        });

        res.json({ ok: true, id, status: 'cancelled', cancelled, driverWorkKept: at_stake.worked, permanent: false });
    }));

    /* ── RESTORE a withdrawn list. Administrator only. ──
     *
     * Puts the list back to released and returns to the pool every delivery
     * the withdrawal cancelled -- recognised by WITHDRAWN_REASON_PREFIX on
     * its failure_reason, so a delivery somebody cancelled by hand on the
     * same list, for a reason of their own, stays cancelled. The driven
     * deliveries were never touched and need nothing.
     *
     * A direct UPDATE with its own custody row rather than a transition,
     * because `cancelled` is terminal in lifecycle.ts and should stay so for
     * every other caller: nothing a courier or a lead can send brings a
     * cancelled delivery back. This is the one door, and it is admin-only. */
    router.post('/:id/restore', adminOnly, wrap(async (req, res) => {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Import not found' }); return; }

        const projectId = req.project!.id;
        const listRs = await client.execute({
            sql: 'SELECT * FROM daily_lists WHERE project_id = ? AND id = ?',
            args: [projectId, id],
        });
        const l = listRs.rows[0];
        if (!l) { res.status(404).json({ error: 'Import not found' }); return; }
        if (String(l['status']) !== 'cancelled') {
            res.status(409).json({ error: 'This list has not been taken off, so there is nothing to put back.', code: 'list.notWithdrawn' });
            return;
        }

        const rows = (await client.execute({
            sql: `SELECT id FROM orders
                   WHERE project_id = ? AND daily_list_id = ? AND status = 'cancelled' AND failure_reason LIKE ?
                   ORDER BY id`,
            args: [projectId, id, `${WITHDRAWN_REASON_PREFIX}%`],
        })).rows;
        const actor = req.session.user?.username ?? '';
        const at = new Date();
        for (const r of rows) {
            const orderId = Number(r['id']);
            await client.batch([
                {
                    /* Back to the pool, unassigned: the driver it was with
                       has had a different afternoon since. */
                    sql: `UPDATE orders SET status = 'ready', failure_reason = '', assigned_to_username = NULL
                           WHERE project_id = ? AND id = ?`,
                    args: [projectId, orderId],
                },
                custodyEventStatement({
                    projectId, orderId, type: 'released', at, actor,
                    fromStatus: 'cancelled', toStatus: 'ready',
                    reason: 'The list it was taken off with has been put back.',
                }),
            ], 'write');
        }

        await client.execute({
            sql: "UPDATE daily_lists SET status = 'released' WHERE project_id = ? AND id = ?",
            args: [projectId, id],
        });

        await req.audit('list.restore', 'daily_list', String(id), {
            siteId: Number(l['site_id']),
            serviceDate: String(l['service_date']),
            ordersRestored: rows.length,
        });

        res.json({ ok: true, id, status: 'released', restored: rows.length });
    }));

    router.get('/:id', readers, wrap(async (req, res) => {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Import not found' }); return; }
        const rs = await client.execute({
            sql: `SELECT l.*, s.code AS site_code, s.name AS site_name
                  FROM daily_lists l JOIN sites s ON s.id = l.site_id
                  WHERE l.project_id = ? AND l.id = ?`,
            args: [req.project!.id, id],
        });
        const l = rs.rows[0];
        if (!l) { res.status(404).json({ error: 'Import not found' }); return; }
        /* A 404 rather than the 403 the site endpoints give: this one is
           keyed by an import id, and answering "not yours" to a number would
           let somebody count the lists another pharmacy has uploaded by
           walking the ids. */
        const allowed = allowedSiteIds(req);
        if (allowed !== null && !allowed.includes(Number(l['site_id']))) {
            res.status(404).json({ error: 'Import not found' });
            return;
        }

        const orders = await client.execute({
            sql: `SELECT o.*, (SELECT SUM(quantity) FROM packages p WHERE p.order_id = o.id) AS package_qty
                  FROM orders o WHERE o.project_id = ? AND o.daily_list_id = ? ORDER BY o.id`,
            args: [req.project!.id, id],
        });

        // Reading a list means reading patient data, so it is audited the way
        // an admin reading one user's record is.
        await req.audit('list.read', 'daily_list', String(id), { siteId: Number(l['site_id']), orders: orders.rows.length });

        res.json({
            id,
            site: { id: Number(l['site_id']), code: String(l['site_code']), name: String(l['site_name']) },
            serviceDate: String(l['service_date']),
            status: String(l['status']),
            receivedAt: String(l['received_at']),
            sourceFilename: String(l['source_filename']),
            rowCount: Number(l['row_count']),
            orderCount: Number(l['order_count']),
            skippedCount: Number(l['skipped_count']),
            importedBy: String(l['imported_by']),
            orders: orders.rows.map((o) => ({
                id: Number(o['id']),
                externalRef: String(o['external_ref']),
                serviceType: String(o['service_type']),
                recipientName: String(o['recipient_name']),
                recipientPhone: String(o['recipient_phone']),
                address: [String(o['address_line']), String(o['address_line2'])].filter(Boolean).join(', '),
                city: String(o['city']),
                state: String(o['state']),
                zip: String(o['zip']),
                zone: o['zone'] === null ? null : Number(o['zone']),
                geocodeStatus: String(o['geocode_status']),
                signatureRequired: Boolean(o['signature_required']),
                quantity: o['package_qty'] === null ? 0 : Number(o['package_qty']),
                deliveryNotes: String(o['delivery_notes']),
                receivedAt: String(o['received_at']),
                dueAt: o['due_at'] === null ? null : String(o['due_at']),
                status: String(o['status']),
            })),
        });
    }));

    return router;
}

function safeJson(s: string): unknown {
    try { return JSON.parse(s); } catch { return null; }
}
