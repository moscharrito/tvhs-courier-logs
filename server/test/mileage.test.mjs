/* Out-of-area miles from our own record.
 *
 * Ticket 1.9. The contract bills a delivery outside the zone map per mile, a
 * mile needs two points, and one of them is a patient's home. Rather than buy
 * that from a vendor who would have to be sent the address, it is measured
 * from what the courier's phone already recorded on arrival.
 *
 * Most of what is worth testing is what it refuses to measure. A missing
 * position must stay an exception rather than becoming a guess, because the
 * number goes on an invoice.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { measureOutOfArea, GPS_BASIS, ADDRESS_BASIS } from '../src/modules/uh/mileage.ts';
import { haversineMiles } from '../src/modules/uh/sequencing.ts';

const UH = '/api/projects/uh/uh';
const DAY = '2026-09-14';

/* The Robert B. Green campus, and a delivery well outside the zone map. */
const PHARMACY = { lat: 29.4241, lng: -98.4936 };
const FAR = { lat: 29.7604, lng: -98.9200 };

let srv;
let admin;
let client;
let projectId;
let siteId;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    client = srv.core.client;
    projectId = Number((await client.execute("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
    siteId = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'discharge').id;
});
afterAll(async () => { await srv.stop(); });

const sql = (q, args = []) => client.execute({ sql: q, args });

let seq = 0;
/** An out-of-area delivery that reached a door, optionally with a position
 *  recorded on arrival and optionally with its address located. */
async function outOfAreaDelivery({
    arrival = FAR, arrivalType = 'arrived', located = null, status = 'delivered',
    /* Defaulted to what every existing case here uses, so adding them
       changes nothing above. The flat-zone block below is the only caller
       that needs another counter or another date, and it needs both: the
       rule is keyed on the pharmacy AND dated. */
    site = null, day = DAY,
} = {}) {
    seq += 1;
    const created = await admin.post(`${UH}/orders`).send({
        siteId: site ?? siteId, serviceType: 'stat', recipientName: `Far Recipient ${seq}`,
        addressLine: `${seq} Far Road`, zip: '78006', description: 'Oral solids',
        quantity: 1, externalRef: `RX-FAR-${seq}`, signatureRequired: false,
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.id;
    // Out of area is a null zone, and the door has been reached.
    await sql('UPDATE orders SET zone = NULL, service_date = ?, status = ? WHERE id = ?', [day, status, id]);
    /* What the geocoder would have written, had the address been looked up.
       Orders are created without coordinates: the importer does not geocode
       and neither does this endpoint. */
    if (located) {
        await sql("UPDATE orders SET lat = ?, lng = ?, geocode_status = 'ok' WHERE id = ?", [located.lat, located.lng, id]);
    }
    if (arrival) {
        await sql(
            `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, lat, lng)
             VALUES (?, ?, ?, ?, 'far.courier', 'picked_up', 'picked_up', ?, ?)`,
            [projectId, id, arrivalType, `${day}T14:00:00.000Z`, arrival.lat, arrival.lng],
        );
    }
    return id;
}

const measure = (over = {}) => measureOutOfArea(client, { projectId, from: DAY, to: DAY, ...over });

describe('measuring from where the courier stood', () => {
    beforeAll(async () => {
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
    });

    it('measures a delivery that has both points', async () => {
        const id = await outOfAreaDelivery();
        const result = await measure();

        const line = result.measured.find((m) => m.orderId === id);
        expect(line).toBeTruthy();
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
        // Written, with the basis beside it.
        const row = (await sql('SELECT out_of_area_miles, out_of_area_basis FROM orders WHERE id = ?', [id])).rows[0];
        expect(Number(row.out_of_area_miles)).toBeCloseTo(line.miles, 2);
        expect(row.out_of_area_basis).toBe(GPS_BASIS);
    });

    it('measures one where the courier never tapped Arrived', async () => {
        /* THE COMMON CASE IN THE FIELD, and the one this missed for a
           month. Tapping Arrived is optional -- it moves no status -- so
           most couriers go straight to Delivered. The position is on that
           event just the same, because the stop screen attaches one to
           everything it sends. Reading only 'arrived' was looking in the
           one place the fix usually is not. */
        const id = await outOfAreaDelivery({ arrival: FAR, arrivalType: 'delivered' });
        const result = await measure();

        const line = result.measured.find((m) => m.orderId === id);
        expect(line, 'a delivered-event position is a position at the door').toBeTruthy();
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
        expect(line.basis).toBe(GPS_BASIS);
    });

    it('prefers the arrival over the handover when it has both', async () => {
        /* Earliest at the door wins, which needs no priority list: an
           arrival is recorded before the handover it precedes. Asserted
           with the two far apart so picking the wrong one cannot give the
           right distance by accident. */
        const NEARER = { lat: (PHARMACY.lat + FAR.lat) / 2, lng: (PHARMACY.lng + FAR.lng) / 2 };
        const id = await outOfAreaDelivery({ arrival: FAR });
        await sql(
            `INSERT INTO custody_events (project_id, order_id, type, at, actor, from_status, to_status, lat, lng)
             VALUES (?, ?, 'delivered', ?, 'far.courier', 'picked_up', 'delivered', ?, ?)`,
            [projectId, id, `${DAY}T14:30:00.000Z`, NEARER.lat, NEARER.lng],
        );

        const line = (await measure()).measured.find((m) => m.orderId === id);
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
    });

    it('measures a failed attempt too, because a dry run out of area is still a journey', async () => {
        const id = await outOfAreaDelivery({ status: 'failed' });
        const result = await measure();
        expect(result.measured.some((m) => m.orderId === id)).toBe(true);
    });

    it('changes nothing on a dry run', async () => {
        const id = await outOfAreaDelivery();
        const result = await measure({ dryRun: true });
        expect(result.measured.some((m) => m.orderId === id)).toBe(true);

        const row = (await sql('SELECT out_of_area_miles FROM orders WHERE id = ?', [id])).rows[0];
        expect(row.out_of_area_miles).toBeNull();
    });

    it('leaves a figure that is already there alone', async () => {
        /* Re-measuring something that has been invoiced would change a number
           a client has already seen. */
        const id = await outOfAreaDelivery();
        await sql('UPDATE orders SET out_of_area_miles = 99, out_of_area_basis = ? WHERE id = ?', ['agreed-with-uh', id]);
        await measure();
        const row = (await sql('SELECT out_of_area_miles, out_of_area_basis FROM orders WHERE id = ?', [id])).rows[0];
        expect(Number(row.out_of_area_miles)).toBe(99);
        expect(row.out_of_area_basis).toBe('agreed-with-uh');
    });
});

/* ───────────────── THE SECOND SOURCE, WHICH ONLY BECAME LEGAL ON 20 NOVEMBER
 *
 * Until the business associate agreement was signed, a delivery address
 * could not be sent to a geocoder, so a courier with no fix meant a delivery
 * that could not be measured at all. It is locatable now, which turns "no
 * position" from the end of the road into one of two roads.
 */
describe('measuring to the address when the phone recorded nothing', () => {
    beforeAll(async () => {
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
    });

    it('measures to the located address and says that is what it did', async () => {
        const id = await outOfAreaDelivery({ arrival: null, located: FAR });
        const result = await measure();

        const line = result.measured.find((m) => m.orderId === id);
        expect(line, 'an address was located and should have been measured to').toBeTruthy();
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
        expect(line.basis).toBe(ADDRESS_BASIS);

        const row = (await sql('SELECT out_of_area_miles, out_of_area_basis FROM orders WHERE id = ?', [id])).rows[0];
        expect(row.out_of_area_basis).toBe(ADDRESS_BASIS);
    });

    it('prefers where the courier stood when it has both', async () => {
        /* THE CONTRACT BILLS MILES DRIVEN. The arrival fix is a record of
           the journey; the address is a record of the paperwork. Asserted
           with the two deliberately far apart so that picking the wrong one
           cannot produce the right distance by accident -- the address here
           is a third of the way to the door. */
        const HALFWAY = { lat: (PHARMACY.lat + FAR.lat) / 2, lng: (PHARMACY.lng + FAR.lng) / 2 };
        const id = await outOfAreaDelivery({ arrival: FAR, located: HALFWAY });
        const result = await measure();

        const line = result.measured.find((m) => m.orderId === id);
        expect(line.basis).toBe(GPS_BASIS);
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
        /* And emphatically not the other one, which is roughly half as far. */
        expect(line.miles).toBeGreaterThan(haversineMiles(PHARMACY, HALFWAY) * 1.5);
    });

    it('falls through to the address when the fix was taken inside the pharmacy', async () => {
        /* A useless arrival fix must not consume the order's one chance to
           be measured. Before the two sources were tried in order this was
           a real hazard: the first candidate was also the last. */
        const id = await outOfAreaDelivery({
            arrival: { lat: PHARMACY.lat + 0.0001, lng: PHARMACY.lng },
            located: FAR,
        });
        const result = await measure();

        const line = result.measured.find((m) => m.orderId === id);
        expect(line, 'the useless fix should not have ended the attempt').toBeTruthy();
        expect(line.basis).toBe(ADDRESS_BASIS);
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
    });
});

/* ──────── THE CAP ON A LOOKED-UP ADDRESS, ADDED THE DAY THIS FIRST RAN LIVE
 *
 * The first production run measured thirty deliveries at 4,336.9 miles
 * between them: median 110, longest 495.8, and twenty-nine of the thirty
 * resting on the geocoder rather than on anywhere a courier was recorded
 * standing. A 495-mile straight line from San Antonio is another state.
 *
 * The straight-line basis is safe to bill on exactly one argument -- a road
 * is longer than a straight line, so it under-states and never over-states
 * -- and that argument holds only while both ends are right. A destination
 * in the wrong county is a long measurement of a journey nobody made.
 */
describe('an address the lookup put somewhere implausible', () => {
    /* ~500 miles north-east of the pharmacy, which is to say not Texas. */
    const ANOTHER_STATE = { lat: 34.5, lng: -92.3 };

    beforeAll(async () => {
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
    });

    it('bills it, because withholding a line is not this code\'s decision', async () => {
        /* THE DEFAULT, SET BY THE BUSINESS OWNER on the evening of 29
           November after seeing seventeen held back: "just use patient
           address to calculate". The reasoning against is in the module
           header and has not stopped being true -- it stopped being ours
           to act on unasked. Deciding silently at midnight in a draft
           builder is the failure that left thirty deliveries unbilled for
           a month. */
        const id = await outOfAreaDelivery({ arrival: null, located: ANOTHER_STATE });
        const line = (await measure()).measured.find((m) => m.orderId === id);
        expect(line, 'no cap by default, so it bills however far out').toBeTruthy();
        expect(line.basis).toBe(ADDRESS_BASIS);
        expect(line.miles).toBeGreaterThan(400);
    });

    it('withholds it when a caller does ask for a cap, and quotes the distance', async () => {
        /* The mechanism survives for whoever wants it back. QUOTED, NOT
           SWALLOWED: a cap exists to stop a number reaching an invoice
           unchecked, never to stop anybody seeing it. */
        const id = await outOfAreaDelivery({ arrival: null, located: ANOTHER_STATE });
        const result = await measureOutOfArea(client, {
            projectId, from: DAY, to: DAY, dryRun: true, maxAddressMiles: 100,
        });

        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
        const mine = result.blocked.find((b) => b.orderId === id);
        expect(mine.reason).toMatch(/Check the address/i);
        expect(mine.reason).toMatch(/\d{3}\.\d miles from the pharmacy/);
        expect(mine.miles).toBeGreaterThan(400);

        /* Counted apart from the ones with nothing to measure at all.
           Rolled in together this reads as missing data, and the person
           goes looking for a lookup to run rather than an address to
           check: different problems, different remedies. */
        const capped = result.unmeasured.find((u) => /further than \d+ miles/i.test(u.reason));
        expect(capped, 'the cap needs its own line in the summary').toBeTruthy();
        expect(capped.reason).toMatch(/adjustment/i);
    });

    it('bills it anyway when a courier was recorded standing there', async () => {
        /* A phone that recorded a position is evidence a person was there;
           a lookup is evidence a string parsed. The cap is on the lookup,
           so a genuine long haul with a fix at the door still bills. */
        const id = await outOfAreaDelivery({ arrival: ANOTHER_STATE, located: ANOTHER_STATE });
        const line = (await measure()).measured.find((m) => m.orderId === id);
        expect(line, 'a recorded position outranks the cap').toBeTruthy();
        expect(line.basis).toBe(GPS_BASIS);
        expect(line.miles).toBeGreaterThan(400);
    });

    it('does not let a wild address point sink a sound arrival fix', async () => {
        /* THE ORDERING TRAP. Written as "measure, then reject if too far"
           this order would be refused outright: the address is the only
           candidate the cap touches, but a cap applied to the WINNER rather
           than to each candidate would throw away the good reading with the
           bad one. Here the arrival is ordinary and the address is absurd. */
        const id = await outOfAreaDelivery({ arrival: FAR, located: ANOTHER_STATE });
        const line = (await measure()).measured.find((m) => m.orderId === id);
        expect(line, 'the arrival fix was fine and should have been used').toBeTruthy();
        expect(line.basis).toBe(GPS_BASIS);
        expect(line.miles).toBeCloseTo(haversineMiles(PHARMACY, FAR), 1);
    });

    it('lets the caller set the line wherever they want it', async () => {
        /* The BAFO caps nothing -- $1.95 per one-way loaded mile and stop.
           Any number here is somebody's judgement, so the same delivery
           has to be able to come out either way depending on the figure
           passed, and nothing in between may be baked in. */
        const id = await outOfAreaDelivery({ arrival: null, located: ANOTHER_STATE });
        const ask = (maxAddressMiles) => measureOutOfArea(client, {
            projectId, from: DAY, to: DAY, dryRun: true, maxAddressMiles,
        });
        expect((await ask(600)).measured.some((m) => m.orderId === id)).toBe(true);
        expect((await ask(200)).measured.some((m) => m.orderId === id)).toBe(false);
    });
});

describe('what it refuses to measure', () => {
    it('a delivery with no position recorded and no address located', async () => {
        await sql('UPDATE orders SET out_of_area_miles = NULL WHERE project_id = ?', [projectId]);
        const id = await outOfAreaDelivery({ arrival: null });
        const result = await measure();

        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
        expect(result.unmeasured.some((u) => /has not been located/i.test(u.reason))).toBe(true);
        /* Named one delivery at a time as well, because an invoice has to
           tell somebody what to do about a line, not hand them a total. */
        expect(result.blocked.find((b) => b.orderId === id).reason).toMatch(/has not been located/i);
        // Still an exception on the invoice, which is the correct outcome.
        const row = (await sql('SELECT out_of_area_miles FROM orders WHERE id = ?', [id])).rows[0];
        expect(row.out_of_area_miles).toBeNull();
    });

    it('a fix taken inside the pharmacy, which is not a delivery next door', async () => {
        /* Zero miles on a per-mile line is a line worth nothing that invites a
           question. Better to leave it unmeasured. */
        const id = await outOfAreaDelivery({ arrival: { lat: PHARMACY.lat + 0.0001, lng: PHARMACY.lng } });
        const result = await measure();
        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
    });

    it('anything at all when the pharmacy has no coordinates', async () => {
        await sql('UPDATE sites SET lat = NULL, lng = NULL WHERE id = ?', [siteId]);
        await sql('UPDATE orders SET out_of_area_miles = NULL WHERE project_id = ?', [projectId]);
        await outOfAreaDelivery();

        const result = await measure();
        expect(result.measured).toEqual([]);
        expect(result.unmeasured.some((u) => /no coordinates/.test(u.reason))).toBe(true);
        // Said to whoever reads the report, not to whoever wrote the server.
        expect(result.unmeasured.every((u) => !/POST |ticket /i.test(u.reason))).toBe(true);

        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
    });

    it('a delivery inside the zone map, which is billed by zone and not by mile', async () => {
        const id = await outOfAreaDelivery();
        await sql('UPDATE orders SET zone = 2, out_of_area_miles = NULL WHERE id = ?', [id]);
        const result = await measure();
        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
    });

    it('a delivery that has not reached a door yet', async () => {
        const id = await outOfAreaDelivery();
        await sql("UPDATE orders SET status = 'assigned', out_of_area_miles = NULL WHERE id = ?", [id]);
        const result = await measure();
        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
    });
});

describe('over HTTP', () => {
    it('says what the numbers mean, every time, because they go on an invoice', async () => {
        /* One explanation per basis actually used, rather than a single
           paragraph naming a basis half the figures were not measured on.
           A reader should not have to work out which of two applies. */
        await sql('UPDATE orders SET out_of_area_miles = NULL WHERE project_id = ?', [projectId]);
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
        await outOfAreaDelivery({ arrival: FAR });
        await outOfAreaDelivery({ arrival: null, located: FAR });

        const res = await admin.post(`${UH}/geocode/mileage?from=${DAY}&to=${DAY}`).send({});
        expect(res.status).toBe(201);
        expect(Object.keys(res.body.means).sort()).toEqual([ADDRESS_BASIS, GPS_BASIS].sort());
        for (const text of Object.values(res.body.means)) expect(text).toMatch(/under-states/);
        expect(res.body.openQuestion).toMatch(/loaded miles/);
    });

    it('wants a date range rather than measuring everything ever recorded', async () => {
        const res = await admin.post(`${UH}/geocode/mileage`).send({});
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/from and to/);
    });

    it('is closed to couriers, because it decides what is billed', async () => {
        /* Was closed to dispatchers too, when that was a role of its own.
           Ticket 5.12 made whoever works the board an admin, so the remaining
           line is between running the contract and driving for it. */
        await admin.post('/api/users').send({ username: 'mile.driver', name: 'Mile', password: 'mile-pass-11', role: 'driver' });
        await admin.put('/api/users/mile.driver/memberships/uh').send({ role: 'courier', settings: {} });
        const a = srv.agent();
        await a.post('/api/login').send({ username: 'mile.driver', password: 'mile-pass-11' });
        expect((await a.post(`${UH}/geocode/mileage?from=${DAY}&to=${DAY}`).send({})).status).toBe(403);
    });

    it('shows the basis on the status screen as well', async () => {
        const res = await admin.get(`${UH}/geocode`);
        expect(res.body.outOfAreaMileage.basis).toBe(GPS_BASIS);
        expect(res.body.outOfAreaMileage.measure).toBe('POST /uh/geocode/mileage');
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * A PHARMACY THAT BILLS FLAT, WHICH IS NOT AN OUT-OF-AREA PROBLEM AT ALL.
 *
 * `o.zone IS NULL` is the raw column and it answers the wrong question. BC3
 * has no ZIP column, so every one of its rows is unzoned -- and since 15
 * November every one of them bills at zone 1 flat, because the packages go
 * out by FedEx and nobody drives to the address.
 *
 * Before 7 December this query swept all of them in. It measured 4,337
 * miles of consignments nobody carried on one fortnight, --record would
 * have stamped those miles onto the orders, and the dry run reported 31
 * out-of-area deliveries for a period whose invoice has two. That last one
 * is the real cost: the figure was read as $8,458 of unbilled work, and the
 * other 29 were BC3, already billed as zone 1 and already on the document.
 *
 * Nothing was ever billed wrongly -- priceOrder applies the flat rule before
 * the per-mile branch can see the null -- so these tests are about the
 * measurement agreeing with the pricing on which deliveries the question
 * applies to at all.
 */
describe('a counter that bills flat has no journey to measure', () => {
    /* FLAT_ZONE_SITES puts the BC3 rule at 2026-11-15. Both sides of that
       date are tested: the rule is dated, and a test that only proved the
       site was excluded would pass just as well against a version that
       dropped the date and silently changed what October bills. */
    const AFTER = '2026-11-20';
    const BEFORE = '2026-11-14';
    let bc3;

    beforeAll(async () => {
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, siteId]);
        const find = async () => {
            const rs = await sql("SELECT id FROM sites WHERE project_id = ? AND code = 'bc3'", [projectId]);
            return rs.rows[0] ? Number(rs.rows[0].id) : null;
        };
        bc3 = await find();
        if (bc3 === null) {
            await sql(
                `INSERT INTO sites (project_id, code, name, address_line, city, state, zip)
                 VALUES (?, 'bc3', 'Business Center III', '4502 Medical Dr', 'San Antonio', 'TX', '78229')`,
                [projectId],
            );
            bc3 = await find();
        }
        /* Geocoded, so that nothing below can pass for the wrong reason: an
           unlocated pharmacy is refused by a different branch entirely. */
        await sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [PHARMACY.lat, PHARMACY.lng, bc3]);
    });

    it('leaves it out of the measurement entirely, fix at the door or not', async () => {
        const id = await outOfAreaDelivery({ site: bc3, day: AFTER });
        const result = await measure({ from: AFTER, to: AFTER });

        expect(result.measured.some((m) => m.orderId === id)).toBe(false);
        /* AND NOT BLOCKED EITHER, which is the half that is easy to get
           wrong. A blocked row is a line somebody is asked to go and fix;
           this one is not a problem, it is a different kind of delivery. */
        expect(result.blocked.some((b) => b.orderId === id)).toBe(false);
        expect(result.considered).toBe(0);
    });

    it('records no mileage on it, so --record cannot stamp a figure that means nothing', async () => {
        const id = await outOfAreaDelivery({ site: bc3, day: AFTER });
        await measureOutOfArea(client, { projectId, from: AFTER, to: AFTER });

        const row = (await sql('SELECT out_of_area_miles, out_of_area_basis FROM orders WHERE id = ?', [id])).rows[0];
        expect(row.out_of_area_miles).toBeNull();
        /* Not toBeNull: the column defaults to the empty string on insert,
           so "still null" would be a claim about the default rather than
           about this function. What matters is that neither measurement
           stamped its name on a delivery it never measured. */
        expect([GPS_BASIS, ADDRESS_BASIS]).not.toContain(row.out_of_area_basis);
    });

    it('still measures that same counter before the rule starts', async () => {
        const id = await outOfAreaDelivery({ site: bc3, day: BEFORE });
        const result = await measure({ from: BEFORE, to: BEFORE });

        expect(result.measured.some((m) => m.orderId === id)).toBe(true);
    });

    it('still measures another pharmacy on the same day', async () => {
        const id = await outOfAreaDelivery({ day: AFTER });
        const result = await measure({ from: AFTER, to: AFTER });

        expect(result.measured.some((m) => m.orderId === id)).toBe(true);
    });
});
