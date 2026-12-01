/* What one order bills at.
 *
 * Extracted so that exactly one function answers this question. The order
 * detail screen quotes it, and the invoice charges it; if those were two
 * pieces of code they would eventually disagree, and the disagreement would
 * surface as a dispute with University Health over a number we had already
 * shown them.
 *
 * Three inputs are not simply read off the row:
 *
 *   after hours  Addendum 1 defines it as service "requested and performed
 *                outside of normal business hours". Performed is what a
 *                courier can be held to, so this measures the delivery when
 *                there is one, else the pickup, else the request. Which
 *                instant was used is returned, because on a borderline order
 *                an $18 surcharge turns on it.
 *   dry run      A failed order is a dry run, billed per item (Addendum 1).
 *                Items are the quantities of the packages that actually
 *                failed, not the whole order, since an order can be part
 *                delivered.
 *   mileage      An out-of-area order needs a distance nobody has yet.
 *                priceFor says so in its notes rather than quietly billing
 *                zero as though the question were settled.
 */

import type { Client } from '@libsql/client';
import { priceFor, pricingSettingsFrom, type PriceBreakdown, type Zone } from './pricing';
import { payZoneForMiles, payBandMiles } from './driver-pay';
import { scheduleOn } from './zones';

/** The columns of `orders` this needs. A row read with SELECT * satisfies it. */
export interface PricedOrderRow {
    id: number | bigint;
    service_date: string;
    service_type: string;
    status: string;
    zone: number | null;
    /** Destination ZIP, for a zone 4 or 5 rate held against it. Optional so
     *  that callers which never had it keep pricing by zone. */
    zip?: string | null;
    out_of_area_miles: number | null;
    /** Road miles from the dispatching pharmacy, as driver pay measures
     *  them. Only read when pricing.zoneBasis is 'distance'; optional so a
     *  caller that never selected it keeps pricing exactly as before. */
    pay_miles?: number | null;
    received_at: string;
    pickup_at: string | null;
    delivered_at: string | null;
}

export interface PricedProject {
    id: number;
    settings: Record<string, unknown>;
    timezone: string;
}

export type OrderPricing =
    | { available: false; reason: string }
    | (PriceBreakdown & {
        available: true;
        afterHours: boolean;
        dryRun: boolean;
        items: number;
        measuredAt: string;
        measuredFrom: 'delivered' | 'pickup' | 'requested';
        /** True while the order can still change what it bills at. */
        provisional: boolean;
    });

/* ─────────────────────────────────────────────── pricing a lot of orders
 *
 * priceOrder is written for one order and is right for one order. Pricing a
 * month is the same call 28,200 times, and each one asked the database for
 * the price schedule in effect on that order's service date: scheduleOn is
 * two queries, so a month was 56,400 round trips to fetch thirty days of
 * schedules. Measured at 81 seconds for a month, which is the whole of why
 * month-end was about to fail behind Cloudflare's 100 second limit.
 *
 * So a caller pricing many orders can bring a cache. Nothing else changes:
 * without one, every call behaves exactly as before.
 *
 * KEYED BY SERVICE DATE, NOT BY PROJECT. A price schedule is effective-dated,
 * so a period spanning an escalation has two of them, and a cache keyed any
 * more coarsely than the date would bill part of the month at the wrong
 * rates. That is the kind of error nobody spots until a dispute.
 */
export interface PricingCache {
    /** Service date -> the schedule in effect, including "none". */
    readonly schedules: Map<string, Awaited<ReturnType<typeof scheduleOn>>>;
    /** Order id -> failed items, for callers that counted them in one go. */
    readonly failedItems: Map<number, number>;
}

export const createPricingCache = (): PricingCache => ({
    schedules: new Map(),
    failedItems: new Map(),
});

export async function priceOrder(
    client: Client, order: PricedOrderRow, project: PricedProject,
    cache?: PricingCache,
): Promise<OrderPricing> {
    let schedule;
    if (cache && cache.schedules.has(order.service_date)) {
        schedule = cache.schedules.get(order.service_date);
    } else {
        schedule = await scheduleOn(client, project.id, order.service_date);
        /* Cached even when it is null. "No schedule on this date" is an answer
           worth not asking for twice, and a month with no schedule would
           otherwise make the same two queries 28,200 times to be told the
           same thing. */
        cache?.schedules.set(order.service_date, schedule);
    }
    if (!schedule) return { available: false, reason: `No price schedule is in effect on ${order.service_date}.` };

    const settings = pricingSettingsFrom(project.settings, project.timezone);
    const performedAt = order.delivered_at ?? order.pickup_at ?? order.received_at;
    const measuredFrom = order.delivered_at ? 'delivered' : order.pickup_at ? 'pickup' : 'requested';
    const at = new Date(performedAt);

    const dryRun = order.status === 'failed';
    let items = 1;
    if (dryRun) {
        const known = cache?.failedItems.get(Number(order.id));
        if (known !== undefined) {
            items = known;
        } else {
            const rs = await client.execute({
                sql: `SELECT COALESCE(SUM(quantity), 0) AS n FROM packages
                      WHERE project_id = ? AND order_id = ? AND outcome = 'failed'`,
                args: [project.id, Number(order.id)],
            });
            items = Math.max(1, Number(rs.rows[0]?.['n'] ?? 0));
        }
    }

    /* ──────────────────────── WHICH ZONE, AND WHAT DECIDED IT ────────────
     *
     * 'zip' is the contract's basis and the default: orders.zone, resolved
     * from University Health's published ZIP list when the delivery was
     * imported. Nothing below runs.
     *
     * 'distance' bands the road miles from the dispatching pharmacy using
     * payZoneForMiles -- the SAME function driver pay uses, not a second
     * copy of the same four numbers. Two band tables for one contract is
     * how what we bill and what we pay come apart, which is the thing this
     * basis was asked for in order to prevent.
     *
     * A STOP WITH NO MEASURED DISTANCE IS NOT ZONE 1, AND IT IS NOT OUT OF
     * AREA EITHER. payZoneForMiles answers null for an unmeasured stop, and
     * letting that null fall through to the out-of-area branch would bill a
     * perfectly ordinary San Antonio address per mile against a mileage of
     * zero -- which is to say, nothing at all, silently. So it is refused as
     * unpriceable and lands in the invoice's exceptions list, where a person
     * decides. Run measure:zones to clear them.
     *
     * ─────────────────────────────────────────────────────────────────────
     * AND THE DISTANCE BASIS DOES NOT REACH OUT-OF-AREA WORK AT ALL.
     * 30 November 2026, at the business owner's instruction: "any Zip
     * outside the BAFO should be billed at Out of Zone billing for the
     * invoice regardless of the distance from the Pharmacy."
     *
     * WHAT IT USED TO DO. `zone` was overwritten unconditionally, so a
     * destination whose ZIP is on no zone -- null, out of area -- was handed
     * a band from its road miles and billed a zone RATE. An out-of-area
     * delivery four miles from the counter that sent it billed $12.50 as
     * though it were zone 1. There is no such entitlement: the BAFO prices
     * 72 ZIPs and nothing else, and work outside them bills per one-way mile
     * from the originating pharmacy ($1.95) or it does not bill at all.
     *
     * WHICH WAY IT WAS WRONG, SINCE IT IS BOTH. The zone rates stop
     * climbing and the per-mile rate does not. $1.95 a mile passes the
     * $12.50 zone 1 rate at mile 6.4, and from there the gap only widens:
     * the bands cap at $36.00 for anything over 50 miles, where the mileage
     * rate is already $97.50.
     *
     *   under 6.4 miles   the old code billed MORE than the contract allows
     *                     -- $12.50 for work worth $7.80 at four miles. An
     *                     over-charge is a credit note when UH notice.
     *   beyond it         the old code billed LESS, and badly. Forty miles
     *                     out billed $22.00 against the $78.00 the BAFO
     *                     allows.
     *
     * The second is the common one and it is ours to lose. A destination is
     * out of area because it is outside the contracted area, and the
     * contracted area already reaches Boerne, Floresville and Bulverde --
     * so an unzoned stop is nearly always well past the crossover. Every
     * one of them was quietly short-billed on a line that read as ordinary.
     *
     * THE CONTRACT IS EXPLICIT AND IT IS NOT ABOUT MILES. Addendum 2
     * clause 2: the zone "shall be determined by the destination ZIP code as
     * identified in the University Health ZIP Code Pricing Matrix", and the
     * originating facility "shall not change the applicable destination-zone
     * rate". Distance from the pharmacy is a fact about our routing. It
     * cannot put a destination into a zone that University Health's matrix
     * does not put it in, and least of all a destination their matrix leaves
     * out on purpose.
     *
     * SO THE BASIS NOW ONLY RE-BANDS A DESTINATION THAT IS ALREADY ZONED.
     * zone === null goes straight down to the out-of-area branch, which
     * bills `out_of_area_miles` at the BAFO per-mile rate -- a different
     * measurement from `pay_miles`, and the one clause 9 contemplates.
     * invoices.ts fills that blank for the draft when nothing recorded it.
     */
    let zone = (order.zone === null ? null : Number(order.zone)) as Zone | null;
    let zoneNote: string | null = null;
    if (settings.zoneBasis === 'distance' && zone !== null) {
        const miles = order.pay_miles === null || order.pay_miles === undefined ? null : Number(order.pay_miles);
        const banded = payZoneForMiles(miles);
        if (banded === null) {
            return {
                available: false,
                reason: 'Billing is set to price by distance and no road distance has been measured '
                    + 'for this destination. Run measure:zones, or price this period on the ZIP table.',
            };
        }
        zone = banded as Zone;
        zoneNote = `Zone ${banded} by distance: ${miles!.toFixed(1)} road miles from the dispatching pharmacy `
            + `(${payBandMiles(banded)}), not University Health's ZIP table.`;
    } else if (settings.zoneBasis === 'distance') {
        /* zone === null, and it stays null. Said on the line, because an
           invoice priced on distance shows most destinations banded by their
           miles and this one not, and a reader has to be able to tell that
           apart from an omission without reading this file. */
        zoneNote = 'Out of area: this destination ZIP is not in University Health\'s pricing matrix, so it '
            + 'bills per one-way mile whatever its distance from the pharmacy. Billing is set to price by '
            + 'distance, which bands zoned destinations only (Addendum 2 clause 2).';
    }

    const breakdown = priceFor({
        zone,
        /* For a zone 4 or 5 rate held against this destination. Ignored
           anywhere else; Addendum 2 clause 3. */
        zip: order.zip ?? null,
        serviceType: order.service_type as 'scheduled' | 'stat' | 'adhoc',
        at,
        /* The second half of "requested and performed". received_at is when
           the order reached us -- off a daily list in the morning for a
           scheduled delivery, off the telephone for a night STAT. */
        requestedAt: new Date(order.received_at),
        dryRun,
        items,
        ...(order.out_of_area_miles !== null ? { outOfAreaMiles: Number(order.out_of_area_miles) } : {}),
    }, schedule, settings);

    return {
        available: true,
        ...breakdown,
        /* Said on the line itself. A reader a year from now looking at
           $14.50 against a ZIP the bid table calls zone 1 needs to be told
           why, on the document, not in a release note. */
        notes: zoneNote === null ? breakdown.notes : [zoneNote, ...breakdown.notes],
        /* What was CHARGED, not what the clock alone would say. The two
           part company on a daytime request delivered late, and a screen
           reading "after hours" beside an amount that has no surcharge in
           it is how somebody concludes the invoice is wrong. */
        afterHours: breakdown.afterHoursSurcharge > 0,
        dryRun,
        items,
        measuredAt: at.toISOString(),
        measuredFrom,
        provisional: !['delivered', 'failed', 'cancelled'].includes(order.status),
    };
}
