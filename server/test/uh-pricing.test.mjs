import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { priceFor, isAfterHours, resolveZone, localMinutes, pricingSettingsFrom, DEFAULT_PRICING_SETTINGS } from '../src/modules/uh/pricing.ts';
import { priceOrder } from '../src/modules/uh/order-pricing.ts';

// The Izy BAFO schedule, as seeded from Bid Table BT-89AO.
const BAFO = {
    effectiveFrom: '2026-05-18',
    zoneRates: { 1: 12.5, 2: 14.5, 3: 22, 4: 36, 5: 52 },
    statSurcharge: 22,
    afterHoursSurcharge: 18,
    dryRunFee: 9,
    outOfAreaPerMile: 1.95,
};
const CT = (iso) => new Date(iso);

describe('priceFor: zones', () => {
    it('prices every zone at the BAFO rate', () => {
        for (const [zone, rate] of Object.entries(BAFO.zoneRates)) {
            const p = priceFor({ zone: Number(zone), serviceType: 'scheduled', afterHours: false }, BAFO);
            expect(p.zone).toBe(Number(zone));
            expect(p.base).toBe(rate);
            expect(p.total).toBe(rate);
            expect(p.currency).toBe('USD');
            expect(p.effectiveFrom).toBe('2026-05-18');
        }
    });

    it('adds the STAT surcharge to the zone rate, not instead of it', () => {
        const p = priceFor({ zone: 1, serviceType: 'stat', afterHours: false }, BAFO);
        expect(p).toMatchObject({ base: 12.5, statSurcharge: 22, afterHoursSurcharge: 0, total: 34.5 });
        expect(priceFor({ zone: 5, serviceType: 'stat', afterHours: false }, BAFO).total).toBe(74);
    });

    it('charges no STAT surcharge for scheduled or ad hoc work', () => {
        expect(priceFor({ zone: 2, serviceType: 'scheduled', afterHours: false }, BAFO).statSurcharge).toBe(0);
        expect(priceFor({ zone: 2, serviceType: 'adhoc', afterHours: false }, BAFO).statSurcharge).toBe(0);
    });

    it('stacks STAT and after hours', () => {
        const p = priceFor({ zone: 3, serviceType: 'stat', afterHours: true }, BAFO);
        expect(p).toMatchObject({ base: 22, statSurcharge: 22, afterHoursSurcharge: 18, total: 62 });
    });
});

describe('priceFor: after hours', () => {
    const settings = DEFAULT_PRICING_SETTINGS; // 20:00 to 07:00, America/Chicago

    it('applies the window from Addendum 1: 8 pm to 7 am Central', () => {
        // 2026-06-15 is CDT (UTC-5): 20:00 local = 01:00Z next day.
        expect(isAfterHours(CT('2026-06-16T01:00:00Z'), settings)).toBe(true);   // 20:00
        expect(isAfterHours(CT('2026-06-16T00:59:00Z'), settings)).toBe(false);  // 19:59
        expect(isAfterHours(CT('2026-06-16T11:59:00Z'), settings)).toBe(true);   // 06:59
        expect(isAfterHours(CT('2026-06-16T12:00:00Z'), settings)).toBe(false);  // 07:00 exactly
        expect(isAfterHours(CT('2026-06-16T17:00:00Z'), settings)).toBe(false);  // noon
    });

    it('honours the Scope 1.2.3 reading when the window is set to 8 am', () => {
        const scope = { ...settings, afterHoursEnd: '08:00' };
        // 07:30 Central is business hours under Addendum 1 but after hours under Scope 1.2.3.
        const at = CT('2026-06-16T12:30:00Z');
        expect(isAfterHours(at, settings)).toBe(false);
        expect(isAfterHours(at, scope)).toBe(true);
        /* AND THE WINDOW NO LONGER MOVES MONEY, since 30 November 2026:
           the second of these used to be $30.50. isAfterHours still answers
           the question -- reconcile.ts and the settings screen both ask it
           -- but priceFor has stopped acting on the answer, so widening
           the window cannot put a surcharge back on by the side door. */
        expect(priceFor({ zone: 1, serviceType: 'scheduled', at, requestedAt: at }, BAFO, settings).total).toBe(12.5);
        expect(priceFor({ zone: 1, serviceType: 'scheduled', at, requestedAt: at }, BAFO, scope).total).toBe(12.5);
    });

    it('reads the clock in the project timezone, not the server timezone', () => {
        // 03:00Z is 22:00 the previous day in Chicago (after hours) and 03:00 in London (also after hours),
        // but 14:00 in Auckland (business hours).
        const at = CT('2026-06-16T03:00:00Z');
        expect(localMinutes(at, 'America/Chicago')).toBe(22 * 60);
        expect(isAfterHours(at, settings)).toBe(true);
        expect(isAfterHours(at, { ...settings, timezone: 'Pacific/Auckland' })).toBe(false);
    });

    it('handles the daylight saving shift', () => {
        // 2026-01-15 is CST (UTC-6): 20:00 local = 02:00Z next day.
        expect(isAfterHours(CT('2026-01-16T02:00:00Z'), settings)).toBe(true);
        expect(isAfterHours(CT('2026-01-16T01:59:00Z'), settings)).toBe(false);
    });

    it('no longer derives a surcharge from the clock at all', () => {
        /* This used to be $18.00 for a night call-out requested and
           performed at 22:00 Central, which is precisely the service the
           surcharge describes. It is zero now by decision, not by any
           failure of the clock to notice -- isAfterHours below still says
           the delivery was at night. */
        const night = CT('2026-06-16T03:00:00Z'); // 22:00 Central
        expect(isAfterHours(night, settings)).toBe(true);
        expect(priceFor(
            { zone: 1, serviceType: 'scheduled', at: night, requestedAt: night }, BAFO,
        ).afterHoursSurcharge).toBe(0);
        expect(priceFor({ zone: 1, serviceType: 'scheduled' }, BAFO).afterHoursSurcharge).toBe(0);
    });

    it('an explicit afterHours flag beats the clock', () => {
        const at = CT('2026-06-16T17:00:00Z'); // noon Central
        expect(priceFor({ zone: 1, serviceType: 'scheduled', at, afterHours: true }, BAFO).afterHoursSurcharge).toBe(18);
    });
});

describe('priceFor: the after-hours surcharge is not charged', () => {
    /* ─────────────────────────────────────────────────────────────────────
     * 30 November 2026: "we need to permanently remove After hours
     * Surcharge". It is a contracted rate -- Addendum 1, $18.00 for a
     * service requested AND performed between 20:00 and 07:00 -- so this
     * is a decision not to bill something Izy may bill.
     *
     * WHAT THESE TESTS ARE FOR. The surcharge had a history of coming back
     * by accident. It was charged on `performed` alone until 17 November,
     * which put about $11,000 on 3,312 SCHEDULED deliveries in one period
     * -- work University Health asked for off a morning list and we
     * delivered late because a round ran long. The fix then was a second
     * condition; the fix now is no condition at all. These pin the zero in
     * every shape that used to produce eighteen dollars, so a later change
     * to the window, the setting or the clock cannot quietly restore it.
     */
    const settings = DEFAULT_PRICING_SETTINGS; // 20:00-07:00, America/Chicago
    const MORNING = CT('2026-06-16T14:00:00Z'); // 09:00 Central
    const EVENING = CT('2026-06-16T03:00:00Z'); // 22:00 Central
    const scheduled = (over) => priceFor({ zone: 1, serviceType: 'scheduled', ...over }, BAFO, settings);

    it('charges nothing on the night call-out, which is the case it was for', () => {
        /* Requested at 22:00 and performed at 22:00: both halves of
           Addendum 1 satisfied, the genuine article, and still $12.50. If
           any single assertion here is going to fail when somebody
           restores the surcharge, it is this one. */
        const p = scheduled({ at: EVENING, requestedAt: EVENING });
        expect(p.afterHoursSurcharge).toBe(0);
        expect(p.total).toBe(12.5);
    });

    it('charges nothing on a daytime request delivered after eight', () => {
        expect(scheduled({ at: EVENING, requestedAt: MORNING }).total).toBe(12.5);
    });

    it('charges nothing on a night request delivered the next morning', () => {
        expect(scheduled({ at: MORNING, requestedAt: EVENING }).afterHoursSurcharge).toBe(0);
    });

    it('charges nothing when the request time is unknown', () => {
        expect(scheduled({ at: EVENING }).afterHoursSurcharge).toBe(0);
    });

    it('charges nothing even with the old requested-or-performed reading set', () => {
        /* THE SETTING CANNOT BRING IT BACK. afterHoursRequiresRequest was
           the switch that decided how generously the surcharge applied;
           with nothing applying, the most generous reading is still zero.
           Left in place because it describes the contract, and removing a
           setting is not the same as declining to bill. */
        const old = { ...settings, afterHoursRequiresRequest: false };
        const p = priceFor({ zone: 1, serviceType: 'scheduled', at: EVENING, requestedAt: MORNING }, BAFO, old);
        expect(p.afterHoursSurcharge).toBe(0);
    });

    it('still honours a caller that states it, because stored lines are re-read', () => {
        /* THE ONE WAY MONEY CAN STILL APPEAR, and it must. An invoice
           issued before 30 November has after-hours cents stored on its
           lines; re-reading one passes afterHours explicitly and is
           telling priceFor what was already billed, not asking it to
           decide. Drop this and reprinting an old invoice would silently
           restate what University Health was charged. */
        expect(scheduled({ at: MORNING, afterHours: true }).afterHoursSurcharge).toBe(18);
        expect(scheduled({ at: EVENING, requestedAt: EVENING, afterHours: false }).afterHoursSurcharge).toBe(0);
    });

    it('keeps the rate and the window on the books', () => {
        /* Not zeroed in the schedule and not deleted from settings. A
           schedule saying $0.00 would misstate the contract, and the next
           reader could not tell a rate never agreed from one we waive. */
        expect(BAFO.afterHoursSurcharge).toBe(18);
        expect(DEFAULT_PRICING_SETTINGS.afterHoursStart).toBe('20:00');
        expect(DEFAULT_PRICING_SETTINGS.afterHoursEnd).toBe('07:00');
    });
});

describe('priceFor: dry run', () => {
    it('replaces the delivery charge by default, and is charged per item', () => {
        const one = priceFor({ zone: 4, serviceType: 'scheduled', afterHours: false, dryRun: true }, BAFO);
        expect(one).toMatchObject({ base: 0, dryRunFee: 9, total: 9 });
        expect(one.notes.join(' ')).toMatch(/replaces the delivery charge/i);

        const three = priceFor({ zone: 4, serviceType: 'scheduled', afterHours: false, dryRun: true, items: 3 }, BAFO);
        expect(three).toMatchObject({ dryRunFee: 27, total: 27 });
        expect(three.notes.join(' ')).toMatch(/3 items/);
    });

    it('adds to the delivery charge when the project is configured that way', () => {
        const added = { ...DEFAULT_PRICING_SETTINGS, dryRunReplacesBase: false };
        const p = priceFor({ zone: 4, serviceType: 'scheduled', afterHours: false, dryRun: true }, BAFO, added);
        expect(p).toMatchObject({ base: 36, dryRunFee: 9, total: 45 });
        expect(p.notes.join(' ')).toMatch(/added to the delivery charge/i);
    });

    it('keeps STAT and after-hours surcharges on a dry run', () => {
        // The courier still drove there at 2 am on an urgent request.
        const p = priceFor({ zone: 1, serviceType: 'stat', afterHours: true, dryRun: true }, BAFO);
        expect(p).toMatchObject({ base: 0, statSurcharge: 22, afterHoursSurcharge: 18, dryRunFee: 9, total: 49 });
    });
});

describe('priceFor: out of area', () => {
    it('bills one-way loaded miles when the destination has no zone', () => {
        const p = priceFor({ zone: null, serviceType: 'scheduled', afterHours: false, outOfAreaMiles: 40 }, BAFO);
        expect(p.zone).toBeNull();
        expect(p.base).toBe(0);
        expect(p.outOfArea).toEqual({ miles: 40, perMile: 1.95, amount: 78 });
        expect(p.total).toBe(78);
        expect(p.notes.join(' ')).toMatch(/outside the published zone list/i);
    });

    it('adds surcharges on top of mileage', () => {
        const p = priceFor({ zone: null, serviceType: 'stat', afterHours: true, outOfAreaMiles: 10 }, BAFO);
        expect(p.total).toBe(19.5 + 22 + 18);
    });

    it('flags out of area with no mileage rather than guessing a distance', () => {
        const p = priceFor({ zone: null, serviceType: 'scheduled', afterHours: false }, BAFO);
        expect(p.total).toBe(0);
        expect(p.notes.join(' ')).toMatch(/no mileage supplied/i);
    });

    it('rounds money to the cent without drift', () => {
        // 1.95 x 3 = 5.85 exactly, and 1.95 x 0.1 = 0.195 -> 0.20
        expect(priceFor({ zone: null, serviceType: 'scheduled', afterHours: false, outOfAreaMiles: 3 }, BAFO).total).toBe(5.85);
        expect(priceFor({ zone: null, serviceType: 'scheduled', afterHours: false, outOfAreaMiles: 0.1 }, BAFO).total).toBe(0.2);
        expect(priceFor({ zone: null, serviceType: 'scheduled', afterHours: false, outOfAreaMiles: 33.33 }, BAFO).total).toBe(64.99);
    });
});

describe('resolveZone and settings', () => {
    const map = new Map([['78229', 1], ['78223', 2], ['78154', 4]]);
    it('maps a ZIP, tolerates ZIP+4, and returns null when unknown', () => {
        expect(resolveZone('78229', map)).toBe(1);
        expect(resolveZone('78229-1234', map)).toBe(1);
        expect(resolveZone(' 78223 ', map)).toBe(2);
        expect(resolveZone('90210', map)).toBeNull();
        expect(resolveZone(null, map)).toBeNull();
        expect(resolveZone('', map)).toBeNull();
    });

    it('reads pricing settings from the project blob and falls back to the documented defaults', () => {
        expect(pricingSettingsFrom({}, 'America/Chicago')).toEqual(DEFAULT_PRICING_SETTINGS);
        expect(pricingSettingsFrom({ pricing: { afterHoursEnd: '08:00', dryRunReplacesBase: false } }, 'America/Chicago'))
            .toEqual({ ...DEFAULT_PRICING_SETTINGS, afterHoursEnd: '08:00', dryRunReplacesBase: false });
        expect(pricingSettingsFrom({ pricing: { afterHoursStart: '   ' } }, 'America/Chicago').afterHoursStart).toBe('20:00');
    });
});

describe('seeded data and endpoints', () => {
    const UH = '/api/projects/uh/uh/pricing';
    let srv;
    let admin;
    beforeAll(async () => {
        srv = await startServer();
        admin = await srv.login('admin');
    });
    afterAll(async () => { await srv.stop(); });

    it('loads the BAFO schedule from the bid table', async () => {
        const res = await admin.get(UH);
        expect(res.status).toBe(200);
        expect(res.body.schedule).toEqual({
            effectiveFrom: '2026-05-18',
            zoneRates: { 1: 12.5, 2: 14.5, 3: 22, 4: 36, 5: 52 },
            statSurcharge: 22, afterHoursSurcharge: 18, dryRunFee: 9, outOfAreaPerMile: 1.95,
        });
        expect(res.body.settings).toEqual(DEFAULT_PRICING_SETTINGS);
    });

    it('loads the 72 zone ZIPs from the bid table, plus 78234 added since', async () => {
        /* THE BID TABLE'S OWN NUMBERS STAY WRITTEN OUT, so an addition to
           the map reads as an addition rather than disappearing into a new
           total somebody would have to diff to notice. 0063 added 78234 at
           zone 1 on 7 November 2026: Fort Sam Houston, missing from BT-89AO
           while both its neighbours are zone 1, and a delivery had gone
           there and been billed per loaded mile. */
        const BID_TABLE = { 1: 38, 2: 7, 3: 13, 4: 11, 5: 3 };
        const ADDED = { 1: 1 };

        const res = await admin.get(UH);
        expect(res.body.zoneZipCounts).toEqual(
            [1, 2, 3, 4, 5].map((zone) => ({ zone, zips: BID_TABLE[zone] + (ADDED[zone] ?? 0) })),
        );

        const all = (await admin.get(`${UH}/zones`)).body;
        const total = Object.values(BID_TABLE).reduce((n, v) => n + v, 0)
            + Object.values(ADDED).reduce((n, v) => n + v, 0);
        expect(all).toHaveLength(total);
        expect(new Set(all.map((z) => z.zip)).size).toBe(total);

        // Places are carried for the outlying towns only.
        expect(all.find((z) => z.zip === '78015')).toEqual({ zip: '78015', zone: 5, place: 'Boerne' });
        expect(all.find((z) => z.zip === '78229')).toEqual({ zip: '78229', zone: 1, place: null });
    });

    it('prices 78234 as zone 1, and as out of area on the day before', async () => {
        /* DATED TODAY, NOT BACKDATED. zones.ts takes the newest
           effective_from on or before the service date, so writing this with
           the original table's 2026-05-18 would have re-priced the delivery
           that went there on 5 November -- moving what a courier was paid
           for a day already settled and what University Health were billed.
        
           Asserted through the quote endpoint rather than the map, because
           what matters is the money the ZIP produces. */
        const zoneOne = await admin.post(`${UH}/quote`).send({
            zip: '78234', serviceType: 'scheduled', at: '2026-11-07T15:00:00.000Z',
        });
        expect(zoneOne.status, JSON.stringify(zoneOne.body)).toBe(200);
        expect(zoneOne.body.zone).toBe(1);

        const before = await admin.post(`${UH}/quote`).send({
            zip: '78234', serviceType: 'scheduled', at: '2026-11-05T15:00:00.000Z',
        });
        expect(before.status).toBe(200);
        expect(before.body.zone).toBeNull();
    });

    it('agrees with the neighbours 78234 sits between', async () => {
        /* The evidence the zone was chosen on. If either of these ever moves
           band, 78234 is worth looking at again. */
        const all = (await admin.get(`${UH}/zones`)).body;
        for (const zip of ['78233', '78234', '78235']) {
            expect(all.find((z) => z.zip === zip)?.zone, zip).toBe(1);
        }
    });

    it('maps the ZIPs that carry the most volume', async () => {
        // The ten busiest ZIPs from UH's prior-year actuals.
        const expected = { 78237: 1, 78207: 1, 78223: 2, 78227: 1, 78228: 1, 78210: 1, 78242: 1, 78201: 1, 78214: 2, 78240: 1 };
        for (const [zip, zone] of Object.entries(expected)) {
            const res = await admin.get(`${UH}/zones?zip=${zip}`);
            expect(res.body).toEqual({ zip, zone, outOfArea: false, on: expect.any(String) });
        }
        const out = await admin.get(`${UH}/zones?zip=90210`);
        expect(out.body).toMatchObject({ zip: '90210', zone: null, outOfArea: true });
    });

    it('quotes a delivery end to end', async () => {
        const scheduled = await admin.post(`${UH}/quote`).send({ zip: '78229', at: '2026-06-16T17:00:00Z' });
        expect(scheduled.body).toMatchObject({ zip: '78229', zone: 1, base: 12.5, total: 12.5 });

        /* 03:00Z is 22:00 Central, so this used to quote $76.00 with an
           after-hours surcharge on top. The surcharge is not billed since
           30 November, and a quote has to agree with the invoice or the
           number dispatch reads over the telephone is not the number
           University Health is later sent. */
        const stat = await admin.post(`${UH}/quote`).send({ zip: '78154', serviceType: 'stat', at: '2026-06-16T03:00:00Z' });
        expect(stat.body).toMatchObject({ zone: 4, base: 36, statSurcharge: 22, afterHoursSurcharge: 0, total: 58 });

        const dry = await admin.post(`${UH}/quote`).send({ zip: '78223', dryRun: true, items: 2, at: '2026-06-16T17:00:00Z' });
        expect(dry.body).toMatchObject({ zone: 2, base: 0, dryRunFee: 18, total: 18 });

        const far = await admin.post(`${UH}/quote`).send({ zip: '90210', outOfAreaMiles: 20, at: '2026-06-16T17:00:00Z' });
        expect(far.body).toMatchObject({ zone: null, total: 39 });
    });

    it('validates quote input and refuses to guess', async () => {
        expect((await admin.post(`${UH}/quote`).send({})).status).toBe(400);
        expect((await admin.post(`${UH}/quote`).send({ zip: '78229', serviceType: 'teleport' })).status).toBe(400);
        expect((await admin.post(`${UH}/quote`).send({ zone: 9 })).status).toBe(400);
        expect((await admin.post(`${UH}/quote`).send({ zip: '78229', at: 'tuesday' })).status).toBe(400);
    });

    it('is scoped to the project: tvhs has no schedule and no zones', async () => {
        expect((await admin.get('/api/projects/tvhs/uh/pricing')).body.schedule).toBeNull();
        expect((await admin.get('/api/projects/tvhs/uh/pricing/zones')).body).toEqual([]);
        const quote = await admin.post('/api/projects/tvhs/uh/pricing/quote').send({ zip: '78229' });
        expect(quote.status).toBe(409);
        expect(quote.body.error).toMatch(/no price schedule/i);
    });

    it('requires membership', async () => {
        expect((await srv.agent().get(UH)).status).toBe(401);
        const north = await srv.login('north');
        expect((await north.get(UH)).status).toBe(403);
    });

    it('prices nothing from a date before the schedule took effect', async () => {
        const res = await admin.get(`${UH}?on=2026-01-01`);
        expect(res.body.schedule).toBeNull();
        expect(res.body.zoneZipCounts).toEqual([]);
    });

    describe('billing on distance instead of the ZIP table', () => {
        /* Asked for by Izy Global Management so that what we bill and what we
           pay rest on one measure. It is OFF by default and has to be, because
           Addendum 2 clause 2 prices by destination ZIP: this changes what we
           compute, not what we are entitled to charge. */

        /* NO SECOND startServer() HERE. Two in one file close each other's
           database client and the whole suite dies on "CLIENT_CLOSED". This
           block is nested inside the describe that already has one. */
        let uh;
        beforeAll(async () => {
            const rs = await srv.core.client.execute("SELECT id FROM projects WHERE code = 'uh'");
            uh = { id: Number(rs.rows[0].id) };
        });

        const distance = { pricing: { zoneBasis: 'distance' } };
        const byZip = { pricing: { zoneBasis: 'zip' } };

        /** An order row as the invoice query hands one over. */
        const row = (over = {}) => ({
            id: 1, service_date: '2026-06-03', service_type: 'scheduled', status: 'delivered',
            zone: 1, zip: '78207', out_of_area_miles: null, pay_miles: null,
            received_at: '2026-06-03T15:00:00.000Z', pickup_at: '2026-06-03T15:10:00.000Z',
            delivered_at: '2026-06-03T16:00:00.000Z', ...over,
        });

        const project = (settings) => ({ id: uh.id, settings, timezone: 'America/Chicago' });

        it('leaves every price exactly where it was by default', async () => {
            /* The guard that matters most. Nothing moves until somebody sets
               the basis, and "somebody" is an explicit, audited act. */
            const order = row({ zone: 3, pay_miles: 4 });
            const before = await priceOrder(srv.core.client, order, project({}));
            const after = await priceOrder(srv.core.client, order, project(byZip));

            expect(before.available).toBe(true);
            expect(before.zone).toBe(3);
            expect(before.total).toBe(after.total);
            /* Four miles would be zone 1 on the pay bands. The ZIP table says
               zone 3, and the ZIP table is what bills. */
            expect(before.base).toBe(22);
        });

        it('bands the miles the way the offer letter bands driver pay', async () => {
            /* 0-10, 11-25, 26-50, 51+. The same function driver pay calls, not
               a second copy of the same four numbers. */
            const at = async (miles) => {
                const p = await priceOrder(srv.core.client, row({ zone: 5, pay_miles: miles }), project(distance));
                return p.zone;
            };

            expect(await at(0.4)).toBe(1);
            expect(await at(10)).toBe(1);
            expect(await at(10.1)).toBe(2);
            expect(await at(25)).toBe(2);
            expect(await at(25.1)).toBe(3);
            expect(await at(50)).toBe(3);
            expect(await at(50.1)).toBe(4);
        });

        it('charges the BAFO rate for the band it lands in', async () => {
            /* The rates do not change. Only what decides which one applies. */
            const priced = await priceOrder(srv.core.client, row({ zone: 1, pay_miles: 18 }), project(distance));

            expect(priced.available).toBe(true);
            expect(priced.zone).toBe(2);
            expect(priced.base).toBe(14.5);
            expect(priced.total).toBe(14.5);
        });

        it('overrides the ZIP table rather than deferring to it', async () => {
            /* A delivery University Health's table calls zone 4 at $36.00, four
               road miles from the counter that sent it. This is the change, and
               it is the direction that costs us money. */
            const byTable = await priceOrder(srv.core.client, row({ zone: 4, pay_miles: 4 }), project(byZip));
            const byMiles = await priceOrder(srv.core.client, row({ zone: 4, pay_miles: 4 }), project(distance));

            expect(byTable.base).toBe(36);
            expect(byMiles.base).toBe(12.5);
        });

        it('says on the line itself why the figure is what it is', async () => {
            /* A reader a year from now looking at $14.50 against a ZIP the bid
               table calls zone 1 has to be told why, on the document. */
            const priced = await priceOrder(srv.core.client, row({ zone: 1, pay_miles: 18 }), project(distance));

            expect(priced.notes[0]).toMatch(/18\.0 road miles from the dispatching pharmacy/);
            expect(priced.notes[0]).toMatch(/not University Health's ZIP table/);
        });

        it('refuses a stop it cannot measure instead of billing it as zone 1', async () => {
            /* The rule payZoneForMiles already enforces for pay: a missing
               number is reported as missing, never resolved to the cheapest
               plausible one. It lands in the invoice's exceptions, where a
               person decides. */
            const priced = await priceOrder(srv.core.client, row({ zone: 2, pay_miles: null }), project(distance));

            expect(priced.available).toBe(false);
            expect(priced.reason).toMatch(/no road distance has been measured/);
            expect(priced.reason).toMatch(/measure:zones/);
        });

        it('does not quietly send an unmeasured stop down the out-of-area path', async () => {
            /* The subtle one. Out of area bills per mile, and per mile against a
               mileage of zero is nothing at all -- so an ordinary San Antonio
               address with no measured distance would have billed $0.00 and
               looked like a priced line. */
            const priced = await priceOrder(
                srv.core.client,
                row({ zone: 2, pay_miles: null, out_of_area_miles: null }),
                project(distance),
            );

            expect(priced.available).toBe(false);
            expect(priced.total).toBeUndefined();
        });

        it('still bills a failed stop as a dry run, whichever basis is set', async () => {
            /* The basis decides the zone. It has nothing to do with whether an
               attempt is billable, and must not quietly change that. */
            const priced = await priceOrder(
                srv.core.client,
                row({ status: 'failed', zone: 1, pay_miles: 18 }),
                project(distance),
            );

            expect(priced.available).toBe(true);
            expect(priced.dryRun).toBe(true);
            /* The flat fee replaces the band rate, exactly as it replaces the
               ZIP rate: $9.00, not $14.50. */
            expect(priced.total).toBe(9);
        });

        it('keeps the STAT surcharge on top of the banded rate', async () => {
            const priced = await priceOrder(
                srv.core.client,
                row({ service_type: 'stat', zone: 1, pay_miles: 18 }),
                project(distance),
            );

            expect(priced.zone).toBe(2);
            expect(priced.total).toBe(14.5 + 22);
        });

        /* ── A ZIP THE BAFO DOES NOT PRICE ──────────────────────────────
         *
         * 30 November 2026: "any Zip outside the BAFO should be billed at
         * Out of Zone billing for the invoice regardless of the distance
         * from the Pharmacy."
         *
         * The bid table prices 72 ZIP codes. A destination on none of them
         * is out of area and bills per one-way mile; distance from the
         * pharmacy is a fact about our routing and cannot put a destination
         * into a zone University Health's matrix leaves out.
         */
        const outside = (over = {}) => row({ zone: null, zip: '90210', ...over });

        it('does not band an out-of-area ZIP, however near the pharmacy it is', async () => {
            const priced = await priceOrder(
                srv.core.client, outside({ pay_miles: 4, out_of_area_miles: 4 }), project(distance),
            );

            expect(priced.available).toBe(true);
            /* Not zone 1. There is no zone: the matrix does not list it. */
            expect(priced.zone).toBeNull();
            expect(priced.base).toBe(0);
            expect(priced.outOfArea).toMatchObject({ miles: 4, perMile: 1.95, amount: 7.8 });
            expect(priced.total).toBe(7.8);
        });

        it('bills the distance, which near the pharmacy is less and far from it is much more', async () => {
            /* THE OLD CODE WAS WRONG IN BOTH DIRECTIONS and it matters
               which, because they have different consequences.

               Four miles out it billed the $12.50 zone 1 rate for work
               worth $7.80: an over-charge, and a credit note when UH
               notice. Forty miles out it billed $22.00 -- the zone 3 band
               -- against the $78.00 the BAFO allows, because the bands stop
               climbing at $36.00 and $1.95 a mile does not.

               The far case is the common one. A stop is out of area because
               it is outside the contracted area, and that area already
               reaches Boerne and Floresville, so an unzoned destination is
               nearly always well past the $12.50 / $1.95 crossover at mile
               6.4. That is revenue, not exposure. */
            const near = outside({ pay_miles: 4, out_of_area_miles: 4 });
            const far = outside({ pay_miles: 40, out_of_area_miles: 40 });

            expect((await priceOrder(srv.core.client, near, project(distance))).total).toBe(7.8);
            expect((await priceOrder(srv.core.client, far, project(distance))).total).toBe(78);

            /* And it is the same figure on either basis, which is the real
               assurance: the basis setting no longer reaches this work. */
            expect((await priceOrder(srv.core.client, near, project(byZip))).total).toBe(7.8);
            expect((await priceOrder(srv.core.client, far, project(byZip))).total).toBe(78);
        });

        it('does not refuse an out-of-area stop for want of a PAY distance', async () => {
            /* The two mileages are different measurements. pay_miles is what
               the courier is paid on; out_of_area_miles is what clause 9
               bills on. Gating the second on the first would drop a
               perfectly billable delivery into the exceptions list because
               a driver-pay column happened to be empty. */
            const priced = await priceOrder(
                srv.core.client, outside({ pay_miles: null, out_of_area_miles: 12 }), project(distance),
            );

            expect(priced.available).toBe(true);
            expect(priced.total).toBe(23.4);
        });

        it('says on the line that distance did not decide it', async () => {
            const priced = await priceOrder(
                srv.core.client, outside({ pay_miles: 4, out_of_area_miles: 4 }), project(distance),
            );

            expect(priced.notes[0]).toMatch(/not in University Health's pricing matrix/);
            expect(priced.notes[0]).toMatch(/whatever its distance from the pharmacy/);
            /* And no band is claimed anywhere in the notes. */
            expect(priced.notes.join(' ')).not.toMatch(/by distance: /);
        });

        it('leaves a zoned destination banded exactly as before', async () => {
            /* The guard on the guard. Narrowing the basis to zoned
               destinations must not have switched it off. */
            const priced = await priceOrder(srv.core.client, row({ zone: 4, pay_miles: 4 }), project(distance));

            expect(priced.zone).toBe(1);
            expect(priced.base).toBe(12.5);
        });
    });

    describe('BC3 bills flat at zone 1, because FedEx carries it', () => {
        /* The packages on BC3's list go out by FedEx and the patient address
           is identification, not a destination. Owner's instruction, 7
           December 2026. Dated from 15 November 2026 so an earlier period
           reopened as a draft still prices as it did at the time. */
        let uh;
        let bc3;
        let other;
        beforeAll(async () => {
            const pr = await srv.core.client.execute("SELECT id FROM projects WHERE code = 'uh'");
            uh = Number(pr.rows[0].id);
            const find = async (code) => {
                const rs = await srv.core.client.execute({
                    sql: 'SELECT id FROM sites WHERE project_id = ? AND code = ?', args: [uh, code],
                });
                return rs.rows.length > 0 ? Number(rs.rows[0].id) : null;
            };
            bc3 = await find('bc3');
            if (bc3 === null) {
                await srv.core.client.execute({
                    sql: `INSERT INTO sites (project_id, code, name, address_line, city, state, zip)
                          VALUES (?, 'bc3', 'Business Center III', '4502 Medical Dr', 'San Antonio', 'TX', '78229')`,
                    args: [uh],
                });
                bc3 = await find('bc3');
            }
            other = await find('green');
            if (other === null) {
                await srv.core.client.execute({
                    sql: `INSERT INTO sites (project_id, code, name, address_line, city, state, zip)
                          VALUES (?, 'green', 'Robert B. Green', '903 W Martin St', 'San Antonio', 'TX', '78207')`,
                    args: [uh],
                });
                other = await find('green');
            }
        });

        const project = (settings = {}) => ({ id: uh, settings, timezone: 'America/Chicago' });
        const at = (date, over = {}) => ({
            id: 1, service_date: date, service_type: 'scheduled', status: 'delivered',
            zone: 3, zip: '78109', out_of_area_miles: null, pay_miles: null,
            received_at: `${date}T15:00:00.000Z`, pickup_at: `${date}T15:10:00.000Z`,
            delivered_at: `${date}T16:00:00.000Z`, ...over,
        });

        it('prices a BC3 delivery as zone 1 from 15 November', async () => {
            const priced = await priceOrder(srv.core.client, at('2026-11-15', { site_id: bc3 }), project());

            expect(priced.available).toBe(true);
            expect(priced.zone).toBe(1);
        });

        it('leaves 14 November alone, so a reopened draft prices as it did', async () => {
            const priced = await priceOrder(srv.core.client, at('2026-11-14', { site_id: bc3 }), project());

            expect(priced.available).toBe(true);
            expect(priced.zone).toBe(3);
        });

        it('does not touch any other pharmacy on the same day', async () => {
            const priced = await priceOrder(srv.core.client, at('2026-11-20', { site_id: other }), project());

            expect(priced.available).toBe(true);
            expect(priced.zone).toBe(3);
        });

        it('rescues a BC3 row with no ZIP from per-mile billing', async () => {
            /* BC3's list has no ZIP column, so these arrive unzoned and would
               otherwise fall to the out-of-area branch and bill per mile --
               the same mistake as the ZIP table, with a bigger number. */
            const priced = await priceOrder(
                srv.core.client,
                at('2026-11-20', { site_id: bc3, zone: null, zip: null, out_of_area_miles: 31 }),
                project(),
            );

            expect(priced.available).toBe(true);
            expect(priced.zone).toBe(1);
            expect(priced.notes.join(' ')).not.toMatch(/per one-way loaded mile/);
        });

        it('wins over billing by distance, since nobody drove it', async () => {
            const priced = await priceOrder(
                srv.core.client,
                at('2026-11-20', { site_id: bc3, pay_miles: 44 }),
                project({ pricing: { zoneBasis: 'distance' } }),
            );

            /* 44 miles would band as zone 3 on the pay table. */
            expect(priced.zone).toBe(1);
            expect(priced.notes.join(' ')).not.toMatch(/by distance: /);
        });

        it('says why on the line, so an invoice reader need not ask', async () => {
            const priced = await priceOrder(srv.core.client, at('2026-11-20', { site_id: bc3 }), project());

            expect(priced.notes.join(' ')).toMatch(/Zone 1 flat, from 2026-11-15/);
            expect(priced.notes.join(' ')).toMatch(/FedEx/);
        });
    });
});
