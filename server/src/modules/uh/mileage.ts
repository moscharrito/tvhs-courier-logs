/* Out-of-area miles, measured from our own record.
 *
 * Ticket 1.9.
 *
 * THE PROBLEM. Addendum 1 bills a delivery outside the zone map per mile. A
 * mile needs a distance, a distance needs two points, and one of those points
 * is a patient's home. Sending that to a geocoder is a disclosure of PHI, and
 * the geocoder this system has cannot be sent one (ticket 1.4). So 323 of the
 * 7,772 deliveries in the simulated month could not be priced at all.
 *
 * THE ANSWER THAT NEEDS NOBODY. The courier was there. The phone recorded
 * where, on the arrival event, because Addendum 1 measures us on arrival time
 * and the position came with it. The origin pharmacy has coordinates now that
 * sites can be geocoded. Two points, no third party, no disclosure, no bill
 * from anybody.
 *
 * ── AND A SECOND SOURCE, 29 NOVEMBER 2026. The paragraph above says the
 * geocoder cannot be sent a patient address. That stopped being true on 20
 * November, when the business associate agreement was signed and delivery
 * addresses became locatable under GEO_BAA_COVERS_PATIENT_ADDRESSES. So an
 * order with no arrival fix is no longer unmeasurable: where its address has
 * been located, the distance is measured to the address instead.
 *
 * THE ARRIVAL FIX STILL WINS where both exist, and not out of deference to
 * the older code. The contract bills miles DRIVEN. Where the courier stood
 * is a record of the journey; where the address is supposed to be is a
 * record of the paperwork. They agree almost always, and where they do not,
 * the one with a person in it is the better evidence in a dispute.
 *
 * WHAT IT MEASURES, SAID PLAINLY. Great-circle distance: the straight line
 * between the pharmacy and where the courier stood. The contract says
 * "loaded miles", which is a road distance, and a road is always longer than
 * a straight line. So this number is systematically LOW, by roughly a fifth
 * to a third in a city laid out like San Antonio.
 *
 * That direction matters. It means this basis can never over-bill University
 * Health, only under-bill Izy, which is the safe way round for a figure
 * nobody has agreed yet. It is offered as a measurement with its basis
 * recorded beside it, not slipped onto an invoice as though it were a road
 * distance. Whether it is billable at all is a question for the clarification
 * email, and the reconciliation prints it.
 *
 * WHAT IT CANNOT DO. A courier who denied the location permission, or was
 * inside a building with no fix, recorded no position; if that delivery's
 * address was never located either, there is nothing to measure to. Those
 * stay unpriceable and are still listed as exceptions, which is correct: a
 * missing measurement must not become a guessed one.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHO CALLS THIS, WHICH IS THE BUG THIS MODULE WAS HALF OF.
 *
 * Until 29 November the only caller was POST /uh/geocode/mileage, and no
 * screen anywhere called that. So out_of_area_miles was NULL on every
 * out-of-area order that has ever existed, pricing saw zero miles, and the
 * November draft listed thirty deliveries as unpriceable with the work done
 * and the courier paid. The per-mile rate was correct and reachable by
 * nothing.
 *
 * So buildDraft now resolves the missing miles itself, through
 * resolveMissingMiles, every time a draft is priced. The endpoint still
 * exists for recording the figures deliberately; the invoice no longer
 * depends on somebody having remembered to press it.
 */

import type { Client } from '@libsql/client';
import { haversineMiles } from './sequencing';
import { FLAT_ZONE_SITES } from './order-pricing';

/** Recorded on the order so an invoice can say where the number came from. */
export const GPS_BASIS = 'gps-straight-line';

/** The same measurement taken to the located delivery address instead, for a
 *  delivery where no usable position was recorded on arrival. */
export const ADDRESS_BASIS = 'address-straight-line';

/** What that basis means, for a screen, a report, and a dispute. */
export const BASIS_DESCRIPTION: Record<string, string> = {
    [GPS_BASIS]: 'Straight-line distance from the pickup pharmacy to the position the courier\'s phone recorded at the door, '
        + 'on arrival or at the handover. '
        + 'Shorter than the road distance the contract describes, so it under-states rather than over-states.',
    [ADDRESS_BASIS]: 'Straight-line distance from the pickup pharmacy to the delivery address as the geocoder located it, '
        + 'used because no usable position was recorded on arrival. Shorter than the road distance the contract '
        + 'describes, so it under-states rather than over-states.',
};

/** One line of it, for an invoice that has to say where a figure came from. */
export const BASIS_NOTE: Record<string, string> = {
    [GPS_BASIS]: 'Mileage measured straight-line from the pharmacy to the position recorded at the door; '
        + 'shorter than the road distance, so it under-states.',
    [ADDRESS_BASIS]: 'Mileage measured straight-line from the pharmacy to the located delivery address, '
        + 'no arrival position having been recorded; shorter than the road distance, so it under-states.',
};

export interface MileageCandidate {
    orderId: number;
    reference: string;
    serviceDate: string;
    miles: number;
    /** Which of the two measurements produced it. There are two now, they are
     *  not equally good, and a figure that reaches an invoice has to be able
     *  to say which one it is. */
    basis: string;
}

export interface MileageResult {
    /** Out of area, delivered or attempted, with no mileage yet. */
    considered: number;
    measured: MileageCandidate[];
    /** Why the rest could not be measured, counted by reason. */
    unmeasured: Array<{ reason: string; orders: number }>;
    /** The same failures one delivery at a time, because an invoice has to
     *  tell somebody what to do about THIS line rather than hand them a
     *  total. Ids, dates and reasons only: nothing here describes an
     *  address. The date is here because the thing that clears most of
     *  these -- the delivery-address lookup -- is run one service date at a
     *  time, so "which days" is the actionable question. */
    blocked: Array<{ orderId: number; serviceDate: string; reason: string; miles?: number }>;
}

/* ─────────────────────────────────────────────────────────────────────────
 * HOW FAR A LOOKED-UP ADDRESS IS ALLOWED TO BILL, 29 NOVEMBER 2026.
 *
 * The first production run of this measured thirty deliveries at 4,336.9
 * miles between them. Median 110, longest 495.8 -- a straight line that
 * long from San Antonio is another state -- and twenty-nine of the thirty
 * rested on the geocoder rather than on anywhere a courier was recorded
 * standing. At the BAFO rate it was $8,456.96 of invoice.
 *
 * A geocoder that cannot pin a thin address down does not fail loudly. It
 * returns the centre of a county, or of a state, with a relevance score
 * nobody downstream reads: a plausible coordinate for a journey nobody
 * made. qualityOf in core/geo/aws-location.ts grades exactly this and
 * locateDeliveries stores the point whatever the grade, because for ROUTING
 * an approximate point is better than none.
 *
 * For BILLING it is worse than none, and this is why.
 *
 * The straight-line basis is safe to bill on one argument only: a road is
 * longer than a straight line, so the figure can under-state and never
 * over-state. That argument holds only while both ENDS are right. A
 * destination in the wrong county is not a short measurement of a real
 * journey; it is a long measurement of an imaginary one, and it over-bills
 * University Health -- the one direction this was built never to go.
 *
 * ── AND THE BUSINESS OWNER SAID BILL THEM, LATER THE SAME DAY.
 *
 * Shown the seventeen held back, the instruction was "just use patient
 * address to calculate". So the cap is OFF by default and the paragraphs
 * above stand as the reason somebody should be able to turn it back on,
 * not as a thing this code does unasked.
 *
 * The argument did not stop being true; it stopped being this code's
 * decision. Withholding a line is a judgement about money, and making it
 * silently at midnight in a draft builder is precisely the failure that
 * left thirty deliveries unbilled for a month in the first place. The
 * person who signs the invoice can see what they are signing.
 *
 * WHAT SURVIVES IS THE FLAG. A long measurement from a looked-up address
 * bills, and carries LONG_ADDRESS_NOTE saying so on the line -- stored
 * when the invoice is issued, like the clause-9 marker beside it, so the
 * question "which of these might they query" can still be asked in March.
 * Billed and flagged, never billed quietly.
 *
 * THE CAP REMAINS AVAILABLE, through maxAddressMiles on every caller and
 * ?maxAddressMiles on the endpoint. The BAFO caps nothing -- $1.95 per
 * one-way loaded mile and stop -- so the number was never ours to set.
 */

/** Past this, a looked-up measurement is remarkable enough to say so on
 *  the line. A review line for the reader, not a limit on the billing. */
export const LONG_ADDRESS_MILES = 100;

/** Put on a line measured a long way out from a lookup alone. Prose, found
 *  again by searching for it, for the reasons given at
 *  NO_UH_AUTHORISATION_NOTE in invoices.ts. */
export const LONG_ADDRESS_NOTE = 'Measured from the delivery address alone, with no position recorded at the '
    + 'door to confirm it, and further out than a courier round usually reaches.';

interface Row {
    id: number;
    external_ref: string;
    service_date: string;
    site_lat: number | null;
    site_lng: number | null;
    arrival_lat: number | null;
    arrival_lng: number | null;
    address_lat: number | null;
    address_lng: number | null;
}

/** The pharmacy has no coordinates, so there is no origin to measure from. */
export const NO_ORIGIN_REASON = 'The pickup pharmacy has no coordinates, so there is nothing to measure the '
    + 'distance from. An administrator has to run the address lookup for the pharmacies, under Pickup locations.';

/* NAMED, BECAUSE A DISPATCHER READING THIS IS ON THE INVOICE SCREEN and the
   control that clears it is on another one. "Run the address lookup" is a
   complete instruction only to somebody who already knows where it lives,
   which is the author. */

/** Neither end of the journey is known. */
export const NO_DESTINATION_REASON = 'No position was recorded at the door and the delivery address has not been '
    + 'located, so there is nothing to measure to. Run the address lookup for that day under Pickup locations, '
    + 'or add the miles by hand.';

/**
 * The lookup answered, and answered somewhere too far away to bill on.
 *
 * IT QUOTES THE FIGURE. The point of the cap is not to hide the number --
 * that would be the silent write-off this whole change exists to end -- but
 * to stop it reaching an invoice before a person has agreed it is a real
 * place. So the measurement is in the sentence, and accepting it is one
 * adjustment away for whoever checks the address and finds it sound.
 */
export function tooFarReason(miles: number, cap: number): string {
    return `The delivery address was located ${miles.toFixed(1)} miles from the pharmacy, past the ${cap}-mile `
        + 'line for billing on a looked-up address alone, and no position was recorded at the door to confirm it. '
        + 'A thin address can resolve to the middle of a county, which bills like a journey nobody made. '
        + 'Check the address: if it is right, add these miles as an adjustment.';
}

/**
 * Measure what can be measured, writing nothing at all.
 *
 * Only orders that are out of area (no zone), have reached a door, and have
 * no mileage recorded yet. An order already carrying a figure is left out
 * entirely: re-measuring something that has been invoiced would change a
 * number a client has already seen.
 *
 * `siteId` narrows it to one counter, for a per-pharmacy invoice.
 * `maxAddressMiles` is the review line described at MAX_ADDRESS_MILES.
 */
export async function resolveMissingMiles(
    client: Client,
    { projectId, from, to, siteId, maxAddressMiles = null }:
    {
        projectId: number; from: string; to: string; siteId?: number | null;
        /** Null, the default, means no cap: a looked-up address bills
         *  however far out it lands. See the note at LONG_ADDRESS_MILES. */
        maxAddressMiles?: number | null;
    },
): Promise<MileageResult> {
    const args: Array<number | string> = [projectId, from, to];
    let filter = '';
    if (siteId !== undefined && siteId !== null) { filter = ' AND o.site_id = ?'; args.push(siteId); }

    /* ── A COUNTER THAT BILLS FLAT HAS NO JOURNEY TO MEASURE, 7 December 2026
     *
     * `o.zone IS NULL` is the raw column, and it is not the same question as
     * "is this delivery billed per mile". BC3 has no ZIP column at all, so
     * every one of its rows arrives unzoned -- and since 15 November every
     * one of them bills at zone 1 flat, because the packages go out by FedEx
     * and nobody drives to the address (FLAT_ZONE_SITES in order-pricing.ts).
     *
     * So this query was pulling the whole of BC3 into an out-of-area
     * measurement, and three things followed from that.
     *
     *   IT MEASURED JOURNEYS NOBODY MADE. 4,337 miles of FedEx consignments
     *   on the 15-28 November period alone, geocoded one address at a time.
     *
     *   --record WOULD HAVE WRITTEN THEM. measureOutOfArea stamps
     *   out_of_area_miles on every row it measures. On a BC3 order that is
     *   a mileage figure against a delivery that has no mileage basis, and
     *   it would sit there looking authoritative for ever.
     *
     *   AND EVERY DIAGNOSTIC BUILT ON IT OVERSTATED THE PROBLEM. The dry run
     *   reported 31 out-of-area deliveries in a period whose invoice has two.
     *   The other 29 were BC3, already billed as zone 1 and already on the
     *   document. A number that wrong is worse than no number: it was read
     *   as $8,458 of unbilled work and it was nothing of the kind.
     *
     * Nothing here was ever billed wrongly -- priceOrder applies the flat
     * rule BEFORE the per-mile branch can see the null, so a BC3 line has
     * always come out at zone 1. This is the measurement agreeing with the
     * pricing about which deliveries the question even applies to.
     *
     * THE PREDICATE IS GENERATED FROM THE RULE, never typed. Same as the
     * orders filter and the board filter: `bc3` appears in one array in one
     * file, and a second site added there reaches all three without anybody
     * remembering this one. */
    let flatFilter = '';
    for (const rule of FLAT_ZONE_SITES) {
        flatFilter += " AND NOT (o.service_date >= ? AND LOWER(COALESCE(st.code, '')) = ?)";
        args.push(rule.from, rule.site);
    }

    const rs = await client.execute({
        /* o.lat and o.lng ARE A PATIENT'S HOME, and this is the one query in
           the invoicing path that reads them. They are turned into a mile
           count inside this function and never leave it: the result carries
           a distance and a basis, nothing a map could be drawn from. That is
           why the resolution lives here rather than widening buildDraft's
           own select, which would carry two columns of PHI through every
           line of a 28,000-row month to use them on thirty. */
        sql: `SELECT o.id, o.external_ref, o.service_date,
                     o.lat AS address_lat, o.lng AS address_lng,
                     st.lat AS site_lat, st.lng AS site_lng,
                     ce.lat AS arrival_lat, ce.lng AS arrival_lng
              FROM orders o
              JOIN sites st ON st.id = o.site_id
              /* ── EVERY EVENT AT THE DOOR, NOT JUST 'arrived'.
               *
               * This read c.type = 'arrived' until 29 November, and that
               * is most of why nothing has ever been measurable. Tapping
               * Arrived is optional -- it moves no status -- and couriers
               * largely go straight to Delivered. But Stop.tsx attaches a
               * position to EVERY event it sends, so the fix exists on the
               * delivered row, and 'arrived' was looking in the one place
               * it usually is not.
               *
               * EARLIEST FIRST, which keeps the old preference without
               * needing to state it: an arrival is recorded before the
               * handover it precedes, so where both exist the arrival
               * still wins, and where only one does it is used.
               *
               * ONE EVENT, BOTH COLUMNS. Two correlated subqueries could
               * in principle take the latitude from one row and the
               * longitude from another, which would be a coordinate in a
               * field somewhere rather than an error anybody would see. */
              LEFT JOIN custody_events ce ON ce.id = (
                  SELECT c.id FROM custody_events c
                   WHERE c.order_id = o.id
                     AND c.type IN ('arrived', 'delivered', 'attempted')
                     AND c.lat IS NOT NULL AND c.lng IS NOT NULL
                   ORDER BY c.at, c.id LIMIT 1
              )
              WHERE o.project_id = ? AND o.service_date >= ? AND o.service_date <= ?
                AND o.zone IS NULL
                AND o.status IN ('delivered', 'failed')
                AND o.out_of_area_miles IS NULL${filter}${flatFilter}`,
        args,
    });
    const rows = rs.rows as unknown as Row[];

    const measured: MileageCandidate[] = [];
    const blocked: MileageResult['blocked'] = [];
    let noOrigin = 0;
    let noDestination = 0;
    let tooFarOut = 0;

    for (const row of rows) {
        if (row.site_lat === null || row.site_lng === null) {
            noOrigin += 1;
            blocked.push({ orderId: Number(row.id), serviceDate: String(row.service_date), reason: NO_ORIGIN_REASON });
            continue;
        }
        const origin = { lat: Number(row.site_lat), lng: Number(row.site_lng) };

        /* Arrival first, address second. Both are tried before giving up,
           which is the whole of the 29 November change. */
        const candidates: Array<{ lat: number; lng: number; basis: string }> = [];
        if (row.arrival_lat !== null && row.arrival_lng !== null) {
            candidates.push({ lat: Number(row.arrival_lat), lng: Number(row.arrival_lng), basis: GPS_BASIS });
        }
        if (row.address_lat !== null && row.address_lng !== null) {
            candidates.push({ lat: Number(row.address_lat), lng: Number(row.address_lng), basis: ADDRESS_BASIS });
        }

        /* A destination that measures as zero miles from the pharmacy is a
         * fix taken inside the pharmacy, or an address the geocoder resolved
         * to the dispatching counter, not a delivery next door -- an order
         * is only in this list because it is OUTSIDE every zone. Billing a
         * per-mile line at zero miles is a line worth nothing that invites a
         * question, so such a reading is discarded and the next source is
         * tried before the order is given up on. */
        const usable = candidates
            .map((c) => ({ basis: c.basis, miles: haversineMiles(origin, c) }))
            .filter((c) => c.miles > 0.1);

        /* AND THE CAP, WHICH ONLY THE LOOKED-UP END IS SUBJECT TO. See the
           note at MAX_ADDRESS_MILES. A reading too far out is dropped here
           rather than at the end, so that an order holding BOTH a wild
           address point and a sound arrival fix still bills from the fix:
           the bad half must not take the good half down with it. */
        const tooFar = maxAddressMiles === null
            ? []
            : usable.filter((c) => c.basis === ADDRESS_BASIS && c.miles > maxAddressMiles);
        const hit = usable.find((c) => !tooFar.includes(c));

        if (hit === undefined) {
            const furthest = tooFar[0];
            if (furthest === undefined) noDestination += 1; else tooFarOut += 1;
            blocked.push({
                orderId: Number(row.id),
                serviceDate: String(row.service_date),
                ...(furthest === undefined ? {} : { miles: Math.round(furthest.miles * 100) / 100 }),
                reason: furthest === undefined || maxAddressMiles === null
                    ? NO_DESTINATION_REASON
                    : tooFarReason(furthest.miles, maxAddressMiles),
            });
            continue;
        }

        measured.push({
            orderId: Number(row.id),
            reference: String(row.external_ref),
            serviceDate: String(row.service_date),
            miles: Math.round(hit.miles * 100) / 100,
            basis: hit.basis,
        });
    }

    const unmeasured: MileageResult['unmeasured'] = [];
    if (noOrigin > 0) unmeasured.push({ reason: NO_ORIGIN_REASON, orders: noOrigin });
    if (noDestination > 0) unmeasured.push({ reason: NO_DESTINATION_REASON, orders: noDestination });
    /* Counted apart from the rest, because it is the only one of these that
       means a number EXISTS and is being withheld. Rolled in with "nothing
       to measure to" it would read as missing data, and the person reading
       it would go looking for a lookup to run rather than an address to
       check. */
    if (tooFarOut > 0) {
        unmeasured.push({
            reason: `Located further than ${maxAddressMiles} miles from the pharmacy on a looked-up address alone, `
                + 'with no position recorded at the door to confirm it. Each one quotes the distance it measured; '
                + 'check the address and add the miles as an adjustment where it is right.',
            orders: tooFarOut,
        });
    }

    return { considered: rows.length, measured, unmeasured, blocked };
}

/**
 * Measure, and record what was measured. Writes nothing when `dryRun`.
 *
 * Recording is the deliberate act: it freezes a figure on the order so every
 * later reader agrees about it. The invoice no longer waits for it -- see
 * the note at the top of this file -- but a figure that has been written is
 * the one the invoice uses, so this is still how a disputed measurement gets
 * pinned down.
 */
export async function measureOutOfArea(
    client: Client,
    { projectId, from, to, dryRun = false, maxAddressMiles }:
    {
        projectId: number; from: string; to: string; dryRun?: boolean;
        maxAddressMiles?: number | null;
    },
): Promise<MileageResult> {
    const result = await resolveMissingMiles(client, {
        projectId, from, to, ...(maxAddressMiles === undefined ? {} : { maxAddressMiles }),
    });

    if (!dryRun) {
        for (const m of result.measured) {
            await client.execute({
                sql: 'UPDATE orders SET out_of_area_miles = ?, out_of_area_basis = ? WHERE id = ? AND out_of_area_miles IS NULL',
                args: [m.miles, m.basis, m.orderId],
            });
        }
    }

    return result;
}
