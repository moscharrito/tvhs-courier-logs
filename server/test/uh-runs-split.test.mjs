/* Splitting one counter's list between the drivers standing at it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THESE TWO ROUTES REPLACE.
 *
 * Dispatch downloaded the day's list, pasted it into an external chat
 * assistant with every patient name and address on it, asked for clusters,
 * downloaded one spreadsheet per driver and imported them back. This does
 * the same split without the list leaving the building, and ends with the
 * drivers actually assigned rather than with seven files to shuffle.
 *
 * The engine is tested on its own in uh-cluster-balance.test.mjs, against a
 * Tuesday. What is tested HERE is the part the engine cannot see: that the
 * right orders are offered, that a stale accept is refused rather than
 * half-applied, and that accepting it really does put the work on runs.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { startServer } from './helpers/server.mjs';
import { forgetMedians } from '../src/modules/uh/eta.ts';

const UH = '/api/projects/uh/uh';

/* A SERVICE DATE PER TEST, rather than clearing orders between them.
   Orders cannot be deleted once they exist: custody events reference them
   and the trigger from drizzle/0009 makes that table append-only, which is
   the point of it. So each test gets its own day and they cannot see each
   other's work. */
let dayCount = 0;
let DAY = '2026-11-24';
const nextDay = () => {
    dayCount += 1;
    const d = new Date(Date.UTC(2026, 10, 24));
    d.setUTCDate(d.getUTCDate() + dayCount);
    return d.toISOString().slice(0, 10);
};

let srv;
let admin;
let projectId;
let siteId;
let otherSiteId;
/** A counter nobody is mapped to, for the unconfigured-contract case. */
let bareSiteId;

const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

/** A courier on this contract, with a home pharmacy and optionally a shift. */
async function driver(username, name, homeSiteId, onShift) {
    await admin.post('/api/users').send({ username, name, password: 'split-pass-1', role: 'driver' });
    await admin.put(`/api/users/${username}/memberships/uh`)
        .send({ role: 'courier', settings: homeSiteId === null ? {} : { homeSiteId } });
    await sql('DELETE FROM shifts WHERE courier_username = ?', [username]);
    if (onShift) {
        await sql('INSERT INTO shifts (project_id, courier_username, started_at) VALUES (?, ?, ?)',
            [projectId, username, new Date().toISOString()]);
    }
}

/** `n` deliveries at `site`, all to one ZIP, on DAY. */
let seq = 0;
async function orders(site, zip, n, serviceType = 'adhoc') {
    const made = [];
    for (let i = 0; i < n; i += 1) {
        seq += 1;
        const r = await admin.post(`${UH}/orders`).send({
            siteId: site, serviceType,
            recipientName: `Split Patient ${seq}`,
            addressLine: `${100 + seq} Rehearsal Way`,
            zip, description: 'Oral solids', quantity: 1,
        });
        expect(r.status, r.text).toBe(201);
        await sql('UPDATE orders SET service_date = ? WHERE id = ?', [DAY, r.body.id]);
        made.push(r.body.id);
    }
    return made;
}

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    projectId = Number((await sql("SELECT id FROM projects WHERE code = 'uh'")).rows[0].id);
    const sites = (await admin.get(`${UH}/sites`)).body;
    siteId = sites.find((s) => s.code === 'discharge').id;
    otherSiteId = sites.find((s) => s.code === 'green').id;
    bareSiteId = sites.find((s) => s.code === 'southeast').id;
    expect(bareSiteId, 'the third counter the roster tests need').toBeTruthy();

    await driver('split.ana', 'Ana Driver', siteId, true);
    await driver('split.ben', 'Ben Driver', siteId, true);
    await driver('split.cal', 'Cal Driver', siteId, false);
    /* Mapped to another counter and on shift: the discharge dialog must
       not offer them, which is the whole of the 21 November change. */
    await driver('split.far', 'Far Driver', otherSiteId, true);
    /* Mapped nowhere and on shift: not offered while anybody is mapped
       here, offered at a counter nobody is mapped to. */
    await driver('split.loose', 'Loose Driver', null, true);
}, 60_000);

afterAll(async () => { await srv?.stop(); });

beforeEach(async () => {
    await sql('DELETE FROM run_stops');
    await sql('DELETE FROM runs');
    DAY = nextDay();
});

const split = (q) => admin.get(`${UH}/runs/split?${q}`);

describe('what it refuses to answer', () => {
    it('will not split without a pharmacy', async () => {
        const r = await split(`serviceDate=${DAY}&couriers=split.ana`);
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('split.noSite');
    });

    it('answers with the counter’s drivers when none are ticked yet', async () => {
        /* CHANGED DELIBERATELY. This used to refuse. The screen has to draw
           the tick boxes before anybody can tick one, and reading them from
           /runs/propose was wrong: that roster is stripped to what
           staffProposal takes and carries no shift state, so every driver
           came back looking off shift and nobody was ticked. */
        const r = await split(`serviceDate=${DAY}&site=discharge`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.rounds).toEqual([]);
        expect(r.body.drivers.map((d) => d.username)).toContain('split.ana');
    });

    it('offers only the drivers mapped here who are on shift', async () => {
        /* THE SHORT LIST, which is the point of it. Thirty-five names on
           this contract and eleven people standing at the counter; the
           first cut of this dialog showed all thirty-five and dispatch
           asked for the eleven. Three different people are left out here
           and each is left out for its own reason. */
        const r = await split(`serviceDate=${DAY}&site=discharge`);
        const names = r.body.drivers.map((d) => d.username);
        expect(names).toEqual(['split.ana', 'split.ben']);
        /* Mapped here, not on shift. */
        expect(names).not.toContain('split.cal');
        /* On shift, mapped to another counter. */
        expect(names).not.toContain('split.far');
        /* On shift, mapped nowhere, and somebody IS mapped here. */
        expect(names).not.toContain('split.loose');
        expect(r.body.drivers.every((d) => d.onShift)).toBe(true);
        expect(r.body.unmapped).toBe(false);
    });

    it('counts the ones who are mapped here and resting, rather than listing them', async () => {
        /* So the screen can say where everybody is without putting the
           long list back on it by another route. */
        const r = await split(`serviceDate=${DAY}&site=discharge`);
        expect(r.body.restingHere).toBe(1);
    });

    it('falls back to the unplaced drivers at a counter nobody is mapped to, and says so', async () => {
        /* THE UNCONFIGURED CONTRACT. UH's thirty-five drivers were loaded
           with no home pharmacy; a strict reading would open an empty
           dialog every morning and the list could not be split at all.
           The unplaced drivers on shift are offered instead and `unmapped`
           admits it. Somebody mapped to a DIFFERENT counter is still not
           offered -- that is the board's business. */
        const r = await split(`serviceDate=${DAY}&site=southeast`);
        expect(r.status, r.text).toBe(200);
        const names = r.body.drivers.map((d) => d.username);
        expect(names).toEqual(['split.loose']);
        expect(names).not.toContain('split.far');
        expect(r.body.unmapped).toBe(true);
        expect(r.body.restingHere).toBe(0);
    });

    it('will not take a name that is not a driver here', async () => {
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,nobody.here`);
        expect(r.status).toBe(400);
        expect(r.body.code).toBe('split.notDrivers');
    });
});

describe('what it offers', () => {
    it('splits the counter list between the ticked drivers and leaves nothing out', async () => {
        const made = await orders(siteId, '78207', 9);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.rounds).toHaveLength(2);
        const placed = r.body.rounds.flatMap((x) => x.orderIds).sort((a, b) => a - b);
        expect(placed).toEqual([...made].sort((a, b) => a - b));
    });

    it('offers each round to one of the ticked drivers, nobody else', async () => {
        await orders(siteId, '78207', 6);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        const names = r.body.rounds.map((x) => x.courier?.username);
        expect(new Set(names)).toEqual(new Set(['split.ana', 'split.ben']));
    });

    it('leaves another counter alone', async () => {
        await orders(siteId, '78207', 4);
        const elsewhere = await orders(otherSiteId, '78207', 4);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        const placed = r.body.rounds.flatMap((x) => x.orderIds);
        for (const id of elsewhere) expect(placed).not.toContain(id);
    });

    it('holds STATs back rather than burying them in a round', async () => {
        /* A STAT has an hour from pickup and cannot hold that inside a full
           loop. It must come back named, not silently included. */
        await orders(siteId, '78207', 5);
        const stats = await orders(siteId, '78207', 2, 'stat');
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        const placed = r.body.rounds.flatMap((x) => x.orderIds);
        for (const id of stats) expect(placed).not.toContain(id);
        expect(r.body.urgent.sort((a, b) => a - b)).toEqual([...stats].sort((a, b) => a - b));
        expect(r.body.notes.join(' ')).toMatch(/STAT/);
    });

    it('says when a ticked driver is not on shift, without refusing', async () => {
        await orders(siteId, '78207', 4);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.cal`);
        expect(r.status).toBe(200);
        expect(r.body.notes.join(' ')).toMatch(/not on shift: Cal Driver/);
    });

    it('does not offer an order that is already on somebody else’s run', async () => {
        const made = await orders(siteId, '78207', 4);
        const run = await admin.post(`${UH}/runs`)
            .send({ courierUsername: 'split.cal', serviceDate: DAY, orderIds: [made[0]] });
        expect(run.status, run.text).toBe(201);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.body.rounds.flatMap((x) => x.orderIds)).not.toContain(made[0]);
    });

    it('writes nothing: asking twice changes no run', async () => {
        await orders(siteId, '78207', 6);
        await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        const runs = await sql('SELECT COUNT(*) n FROM runs');
        expect(Number(runs.rows[0].n)).toBe(0);
    });
});

describe('accepting it', () => {
    async function proposeThenApply(couriers) {
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=${couriers}`);
        expect(r.status, r.text).toBe(200);
        return admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: r.body.rounds.map((x) => ({
                courierUsername: x.courier.username, orderIds: x.orderIds,
            })),
        });
    }

    it('creates a run per round and puts every stop on one', async () => {
        const made = await orders(siteId, '78207', 8);
        const out = await proposeThenApply('split.ana,split.ben');
        expect(out.status, out.text).toBe(201);
        expect(out.body.runs).toHaveLength(2);

        const stops = await sql('SELECT order_id FROM run_stops');
        expect(stops.rows.map((x) => Number(x.order_id)).sort((a, b) => a - b))
            .toEqual([...made].sort((a, b) => a - b));
    });

    it('assigns the orders, so the board stops calling them unassigned', async () => {
        await orders(siteId, '78207', 6);
        await proposeThenApply('split.ana,split.ben');
        const left = await sql(
            `SELECT COUNT(*) n FROM orders o WHERE o.service_date = ? AND o.status IN ('ready','pending')
               AND NOT EXISTS (SELECT 1 FROM run_stops rs WHERE rs.order_id = o.id)`, [DAY]);
        expect(Number(left.rows[0].n)).toBe(0);
    });

    it('refuses the whole thing when one order has moved since', async () => {
        /* The dangerous case: the dispatcher accepts a split worked out a
           minute ago, and in that minute somebody else took an order. Half
           applying it would split the list across two plans. */
        const made = await orders(siteId, '78207', 6);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana,split.ben`);
        await admin.post(`${UH}/runs`)
            .send({ courierUsername: 'split.cal', serviceDate: DAY, orderIds: [made[0]] });

        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: r.body.rounds.map((x) => ({
                courierUsername: x.courier.username, orderIds: x.orderIds,
            })),
        });
        expect(out.status).toBe(409);
        expect(out.body.code).toBe('split.stale');
        expect(out.body.orderIds).toContain(made[0]);

        /* Nothing half-made: only Cal's run exists. */
        const runs = await sql('SELECT courier_username FROM runs');
        expect(runs.rows.map((x) => String(x.courier_username))).toEqual(['split.cal']);
    });

    it('refuses one order on two rounds', async () => {
        const made = await orders(siteId, '78207', 4);
        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: [
                { courierUsername: 'split.ana', orderIds: [made[0], made[1]] },
                { courierUsername: 'split.ben', orderIds: [made[1], made[2]] },
            ],
        });
        expect(out.status).toBe(400);
        expect(out.body.code).toBe('split.duplicateOrder');
        expect(Number((await sql('SELECT COUNT(*) n FROM runs')).rows[0].n)).toBe(0);
    });

    it('refuses a courier who is not on this contract', async () => {
        const made = await orders(siteId, '78207', 2);
        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: [{ courierUsername: 'nobody.here', orderIds: made }],
        });
        expect(out.status).toBe(400);
        expect(out.body.code).toBe('split.notDrivers');
    });

    it('refuses an order from another counter, even if it exists', async () => {
        const elsewhere = await orders(otherSiteId, '78207', 2);
        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: [{ courierUsername: 'split.ana', orderIds: elsewhere }],
        });
        expect(out.status).toBe(409);
        expect(out.body.code).toBe('split.stale');
    });
});

/* ───────────────────── the order each round is driven in (21 November)
 *
 * Clustering answers who carries which stops. Until the BAA landed on
 * 20 November nothing answered what order they drive them in: rounds came
 * out sorted by deadline and the spreadsheet a driver was handed zig-zagged
 * across the city. These are about the other half of "cluster by nearest
 * neighbour to reduce drive time".
 */
describe('the order each round is driven in', () => {
    /** Put a point on the pickup counter, which is the route's origin. */
    const originAt = (lat, lng) =>
        sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [lat, lng, siteId]);
    const pointAt = (orderId, lat, lng) =>
        sql('UPDATE orders SET lat = ?, lng = ?, geocode_status = ? WHERE id = ?',
            [lat, lng, 'ok', orderId]);

    it('falls back to deadline order when the stops have no coordinates', async () => {
        /* THE STATE OF THE CONTRACT TODAY. Nothing is geocoded, so this is
           what every split currently does, and it has to say so rather than
           implying the drive was solved. */
        await originAt(29.5077, -98.5764);
        const made = await orders(siteId, '78207', 4);
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);

        expect(r.status, r.text).toBe(200);
        expect(r.body.rounds[0].ordering).toBe('due');
        expect(r.body.rounds[0].driveMiles).toBeNull();
        expect(r.body.rounds[0].orderIds).toHaveLength(made.length);
        expect(r.body.notes.join(' ')).toMatch(/deadline order instead of driving order/i);
    });

    it('puts the stops in nearest-first order from the pharmacy', async () => {
        /* Three stops due north of the counter at increasing distance,
           made in an order that is NOT the driving order, so a
           pass-through cannot pass by accident.

           ── A FAR-FIRST ORDERING REPLACED THIS FOR ABOUT AN HOUR on 29
           November 2026, built from an instruction that the distant
           postcode should be the first stop, and reversed the same day:
           "nearest first is the goal". Noted so the idea is not
           re-proposed as new. All three stops share a postcode, so the
           grouping below changes nothing here -- which is the point of
           keeping this case unchanged. */
        await originAt(29.50, -98.50);
        const [far, near, middle] = await orders(siteId, '78207', 3);
        await pointAt(far, 29.60, -98.50);
        await pointAt(near, 29.51, -98.50);
        await pointAt(middle, 29.55, -98.50);

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.rounds).toHaveLength(1);
        expect(r.body.rounds[0].ordering).toBe('grouped');
        expect(r.body.rounds[0].orderIds).toEqual([near, middle, far]);
        expect(r.body.rounds[0].driveMiles).toBeGreaterThan(0);
        expect(r.body.notes.join(' ')).toMatch(/takes no account of deadlines/i);
    });

    it('finishes a postcode before moving to the next closest one', async () => {
        /* ── THE CASE PLAIN NEAREST-NEIGHBOUR GETS WRONG, and it is not
         * about distance.
         *
         * Asked for on 29 November 2026: "near first, then next near stop
         * all within same zip and next closest zip. pretty much letting
         * drivers complete their deliveries in record time".
         *
         * Two postcodes INTERLEAVED along one road north of the counter:
         *
         *   78207 at 29.510        A
         *   78202 at 29.515        B
         *   78207 at 29.520        C
         *   78202 at 29.525        D
         *
         * Greedy stepping walks A, B, C, D and crosses between the two
         * postcodes three times -- each crossing a driver re-entering a
         * neighbourhood they had finished with. Grouped clears 78207
         * first (A, C) and then 78202 (B, D). Barely any difference in
         * miles; a real one in time. */
        await originAt(29.50, -98.50);
        const [a, b, c, d] = await orders(siteId, '78207', 4);
        await sql('UPDATE orders SET zip = ? WHERE id IN (?, ?)', ['78202', b, d]);
        await pointAt(a, 29.510, -98.50);
        await pointAt(b, 29.515, -98.50);
        await pointAt(c, 29.520, -98.50);
        await pointAt(d, 29.525, -98.50);

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.rounds[0].ordering).toBe('grouped');
        expect(r.body.rounds[0].orderIds).toEqual([a, c, b, d]);
        /* AND NOT THE GREEDY ANSWER, said out loud: these two orderings
           differ only here, so without this the grouping could be removed
           and every other test would still pass. */
        expect(r.body.rounds[0].orderIds).not.toEqual([a, b, c, d]);
    });

    it('sends a whole round back to deadline order if one stop has no coordinates', async () => {
        /* REFUSES RATHER THAN DEGRADES, which is sequencing.ts's rule and
           not this endpoint's to overrule. A route that is geographic for
           two stops out of three is worse than one that is not: the
           dispatcher believes the drive is solved and it is not. */
        await originAt(29.50, -98.50);
        const [a, b, c] = await orders(siteId, '78207', 3);
        await pointAt(a, 29.51, -98.50);
        await pointAt(b, 29.55, -98.50);
        void c;

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.body.rounds[0].ordering).toBe('due');
        expect(r.body.rounds[0].driveMiles).toBeNull();
        expect(r.body.rounds[0].orderIds).toHaveLength(3);
    });

    it('falls back when the pharmacy itself has never been looked up', async () => {
        /* There is no point to measure a route FROM. Ticket 1.4's button is
           on the Pickup locations panel and may simply not have been
           pressed. */
        await sql('UPDATE sites SET lat = NULL, lng = NULL WHERE id = ?', [siteId]);
        const made = await orders(siteId, '78207', 2);
        await pointAt(made[0], 29.51, -98.50);
        await pointAt(made[1], 29.55, -98.50);

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.body.rounds[0].ordering).toBe('due');
        expect(r.body.notes.join(' ')).toMatch(/pharmacy addresses have not been looked up/i);
    });

    it('writes the stops in that order, so the phone and the sheet agree with the screen', async () => {
        /* The apply honours the array it is given rather than re-deriving
           it. If it did not, the dispatcher would accept one route and the
           driver would be handed another. */
        await originAt(29.50, -98.50);
        const [far, near, middle] = await orders(siteId, '78207', 3);
        await pointAt(far, 29.60, -98.50);
        await pointAt(near, 29.51, -98.50);
        await pointAt(middle, 29.55, -98.50);

        const seen = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        const round = seen.body.rounds[0];
        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: [{ courierUsername: round.courier.username, orderIds: round.orderIds }],
        });
        expect(out.status, out.text).toBe(201);

        const stops = await sql(
            'SELECT order_id FROM run_stops WHERE run_id = ? ORDER BY sequence',
            [out.body.runs[0].id],
        );
        expect(stops.rows.map((x) => Number(x.order_id))).toEqual([near, middle, far]);
    });
});

/* ────────────────────────── the file each driver is handed (21 November)
 *
 * WHAT WAS WRONG WITH IT, which is worth writing down because it looked
 * fine. The dialog's per-driver Excel link pointed at /runs/export.xlsx --
 * the runs REGISTER -- filtered to that courier and that day. The right
 * filter on the wrong file: it downloaded cleanly, it was named
 * runs-2026-11-21.xlsx whoever it was for, and it contained one row of run
 * metadata with a COUNT of stops rather than the stops. A dispatcher who
 * clustered fifty deliveries between three drivers got three files with
 * three lines in them and no address anywhere.
 *
 * These are about the manifest that replaced it: that it is the stops, that
 * they are in the order the clusterer put them in, and that it is named
 * after the person it is for.
 */
describe("the file each driver is handed", () => {
    const asBuffer = (res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
    };

    const originAt = (lat, lng) =>
        sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [lat, lng, siteId]);
    const pointAt = (orderId, lat, lng) =>
        sql('UPDATE orders SET lat = ?, lng = ?, geocode_status = ? WHERE id = ?',
            [lat, lng, 'ok', orderId]);

    /** Cluster the day to one driver, accept it, and hand back the run. */
    async function clusterToAna() {
        const seen = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        const round = seen.body.rounds[0];
        const out = await admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: [{ courierUsername: round.courier.username, orderIds: round.orderIds }],
        });
        expect(out.status, out.text).toBe(201);
        return out.body.runs[0];
    }

    const sheetOf = async (res) => {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.body);
        return wb;
    };

    /** The values of one column, top row down, header excluded. */
    const column = (sheet, header) => {
        const head = sheet.getRow(1).values;
        const at = head.indexOf(header);
        expect(at, `a column called ${header}`).toBeGreaterThan(0);
        const out = [];
        sheet.eachRow((row, n) => { if (n > 1) out.push(row.getCell(at).value); });
        return out;
    };

    it('is named after the driver, not after the day', async () => {
        /* Three drivers, three downloads, one folder. "runs-2026-11-21.xlsx"
           three times over is two files called runs-2026-11-21(2).xlsx and a
           dispatcher opening each one to find out whose it is. */
        await orders(siteId, '78207', 2);
        const run = await clusterToAna();

        const res = await admin.get(`${UH}/runs/${run.id}/manifest.xlsx`).buffer(true).parse(asBuffer);
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toMatch(/spreadsheetml/);
        expect(res.headers['content-disposition']).toMatch(/Ana Driver/);
        expect(res.headers['content-disposition']).not.toMatch(/^.*runs-/);
    });

    it('holds the stops themselves, one row each, with what is needed at the door', async () => {
        const made = await orders(siteId, '78207', 3);
        const run = await clusterToAna();

        const res = await admin.get(`${UH}/runs/${run.id}/manifest.xlsx`).buffer(true).parse(asBuffer);
        const wb = await sheetOf(res);
        const stops = wb.getWorksheet('Stops');

        expect(stops.rowCount - 1, 'one row per stop').toBe(made.length);
        expect(column(stops, 'Stop')).toEqual([1, 2, 3]);
        /* The things the dispatcher used to get back from the outside
           assistant, and the things a courier is asked for at the door. */
        for (const header of ['RX #', 'Patient', 'Phone', 'Address', 'City', 'ZIP', 'Due', 'Handling']) {
            expect(column(stops, header).length).toBe(made.length);
        }
        expect(column(stops, 'Address').every((a) => /Rehearsal Way/.test(String(a)))).toBe(true);
    });

    it('lists them in the order they are to be driven, nearest stop first', async () => {
        /* THE WHOLE ASK: "list the orders in each clustered file based on
           the zip closest to each other". The sheet is read top to bottom,
           so the row order has to be the sequence the clusterer worked out
           -- not the order they were imported in and not the order they
           happen to come out of the table. */
        await originAt(29.50, -98.50);
        const [far, near, middle] = await orders(siteId, '78207', 3);
        await pointAt(far, 29.60, -98.50);
        await pointAt(near, 29.51, -98.50);
        await pointAt(middle, 29.55, -98.50);

        const run = await clusterToAna();
        const res = await admin.get(`${UH}/runs/${run.id}/manifest.xlsx`).buffer(true).parse(asBuffer);
        const wb = await sheetOf(res);

        const refs = column(wb.getWorksheet('Stops'), 'RX #').map(String);
        const refOf = async (id) =>
            String((await sql('SELECT external_ref FROM orders WHERE id = ?', [id])).rows[0].external_ref);
        expect(refs).toEqual([await refOf(near), await refOf(middle), await refOf(far)]);
    });

    it('says on the file which kind of order that is', async () => {
        /* Numbered rows get followed top to bottom whether or not anybody
           measured a distance. Today nothing is geocoded on this contract,
           so the honest line is the deadline one -- and a driver handed a
           sheet that implies the drive was solved when it was not is the
           failure this whole feature exists to stop. */
        await originAt(29.50, -98.50);
        await orders(siteId, '78207', 2);
        const run = await clusterToAna();

        const res = await admin.get(`${UH}/runs/${run.id}/manifest.xlsx`).buffer(true).parse(asBuffer);
        const wb = await sheetOf(res);
        const about = JSON.stringify(wb.getWorksheet('About').getSheetValues());

        expect(about).toMatch(/Stop order/);
        expect(about).toMatch(/By delivery deadline/);
        expect(about).toMatch(/2 of 2 stops have no map point/);
        /* And it declares what is in it, because it is full of patients. */
        expect(about).toMatch(/Contains patient data/);
    });

    it('is not another driver\u2019s to download', async () => {
        await orders(siteId, '78207', 2);
        const run = await clusterToAna();

        const ben = srv.agent();
        const in_ = await ben.post('/api/login').send({ username: 'split.ben', password: 'split-pass-1' });
        expect(in_.status, in_.text).toBe(200);
        expect((await ben.get(`${UH}/runs/${run.id}/manifest.xlsx`)).status).toBe(403);
    });
});

/* ───────────── and WITHOUT the permission, nothing is sent anywhere
 *
 * The counterpart to the test in uh-geocode-orders.test.mjs, which boots
 * with GEO_BAA_COVERS_PATIENT_ADDRESSES set. This suite does not, which is
 * the state of any deployment without an agreement -- and the clusterer
 * reaching for a lookup it is not permitted to use would be the leak the
 * whole gate exists to stop. A `patientAddresses &&` is one refactor away
 * from being deleted by somebody tidying up, so it is pinned here.
 */
describe('a deployment with no agreement', () => {
    it('clusters without touching the delivery addresses', async () => {
        const [id] = await orders(siteId, '78207', 1);

        const res = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(res.status, res.text).toBe(200);

        const row = (await sql('SELECT lat, lng, geocode_status FROM orders WHERE id = ?', [id])).rows[0];
        expect(row.lat).toBeNull();
        /* 'pending', not 'failed': a failure is a lookup that was tried. */
        expect(row.geocode_status).toBe('pending');
    });
});

/* ────────────── TELLING THE PATIENTS, WHICH IS WHY CLUSTERING IS THE MOMENT
 *
 * Until 22 November 2026 a patient's "a delivery is coming" text came from a
 * sweep between 7am and noon. It had two faults and only one was visible: a
 * list released after noon got no text at all and nothing said so, and at
 * 7am nothing is known about a delivery beyond its existence, so the message
 * could promise no more than "today, 9am-5pm".
 *
 * Clustering is where both are fixed. The order has a driver by then, so the
 * text can name them and quote the deadline already on the order.
 */
describe('the texts a round sends when it is built', () => {
    const queued = async () => (await sql(
        "SELECT order_id, body FROM patient_messages WHERE kind = 'delivery_today' ORDER BY order_id",
    )).rows;

    /* Its own copy: the one in "accepting it" is scoped to that block. */
    async function proposeThenApply(couriers) {
        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=${couriers}`);
        expect(r.status, r.text).toBe(200);
        return admin.post(`${UH}/runs/split/apply`).send({
            serviceDate: DAY,
            siteId,
            rounds: r.body.rounds.map((x) => ({
                courierUsername: x.courier.username, orderIds: x.orderIds,
            })),
        });
    }

    /* The shared orders() helper writes no phone, because most of this file
       is about geography. A patient with no number is a real and common row
       -- the pharmacy's data quality, which queueRoundNotices counts rather
       than swallows instead of pretending everyone was told. These set one
       deliberately, and one test leaves a row without. */
    async function withPhones(ids, skipLast = false) {
        const reach = skipLast ? ids.slice(0, -1) : ids;
        for (const [i, id] of reach.entries()) {
            await sql(
                'UPDATE orders SET recipient_phone = ? WHERE id = ?',
                [`210555${String(1000 + i)}`, id],
            );
        }
        return ids;
    }

    /** Switch patient texts on for this project, since they ship paused. */
    async function smsOn(over = {}) {
        const res = await admin.patch('/api/projects/uh/settings').send({
            /* A DISPATCH NUMBER COMES WITH THE UNPAUSE, and the server
               refuses the patch without one: since 26 November every
               switched-on stage quotes a phone number, and these drivers
               have none on the roster, so without this the texts below
               would be skipped as `noContact` and every count would read
               zero for a reason that has nothing to do with rounds. */
            patientSms: { paused: false, dispatchPhone: '(210) 555-0100', ...over },
        });
        expect(res.status, res.text).toBe(200);
    }

    it('writes one per patient on the round, naming the driver', async () => {
        await smsOn();
        await withPhones(await orders(siteId, '78207', 4), true);
        const out = await proposeThenApply('split.ana,split.ben');
        expect(out.status, out.text).toBe(201);

        const rows = await queued();
        expect(rows.length).toBe(3);
        /* The fourth had no number. Counted and reported rather than
           quietly dropped: one patient who will not be told is a thing
           somebody at the pharmacy can fix, and only if they hear of it. */
        expect(out.body.texted.noPhone).toBe(1);
        /* The count travels back in the response, because "how many
           patients did that just tell" is the first question dispatch will
           have the morning this is switched on. */
        expect(out.body.texted.queued).toBe(rows.length);

        for (const r of rows) {
            const body = String(r.body);
            /* ── A SPAN SINCE 28 NOVEMBER 2026, NOT A CLOCK TIME.
               It quoted the order's own due_at, which is a contractual
               deadline rather than a doorstep estimate: a STAT released
               late in the day carries one past midnight, and a patient
               was texted "arriving by 3:48 AM". No time of any kind
               reaches a patient from this message now. */
            expect(body, body).toContain('is bringing it today');
            expect(body, body).not.toMatch(/\d{1,2}:\d{2} (AM|PM)/);
            /* The sender's own name leads. Not a regex on one word: the
               default company is three of them. */
            expect(body, body).toContain('has your med Order');
            /* ── A NUMBER, NOT A PROMISE TO CALL, SINCE 26 NOVEMBER 2026.
               Both would not fit under 160 characters and the number is
               the half a patient can act on. It is the dispatch line
               here because these drivers have none on the roster, which
               is also true of all 41 on the live contract. And since 28
               November it says what ringing it is for. */
            expect(body, body).toMatch(
                /is bringing it today, call or text to give driver special instructions: \(210\) 555-0100/,
            );
            expect(body, body).not.toContain('will call about');
            /* No opt-out line since 22 November. STOP still works -- Twilio
               suppresses the number at their end and sendQueued records it
               -- it is simply no longer advertised. See the note where the
               validator's STOP rule used to be, in sms-template.ts. */
            expect(body, body).not.toContain('STOP');
            /* One segment. Two is twice the bill, every patient, every day. */
            expect(body.length, body).toBeLessThanOrEqual(160);
        }
    });

    it('does not tell the same patient twice when a list is re-clustered', async () => {
        /* Dispatch re-cluster a day when something changes. The unique index
           on (order_id, kind) is what makes that safe rather than a rule
           somebody has to remember, and this is the test that it holds
           through the real route. */
        await smsOn();
        await withPhones(await orders(siteId, '78207', 3));
        await proposeThenApply('split.ana');
        const first = await queued();
        expect(first.length).toBeGreaterThan(0);

        await proposeThenApply('split.ana,split.ben');
        expect((await queued()).length).toBe(first.length);
    });

    it('tells a patient whose stop was assigned by hand, not by the clusterer', async () => {
        /* ── THE HOLE THIS FEATURE SHIPPED WITH FOR AN HOUR.
         *
         * The notice was first queued by split/apply, which is how most
         * work is handed out and not how all of it is. A dispatcher
         * building a run by hand, or moving one stop onto somebody else's,
         * never comes through that handler -- so those patients were
         * silently skipped, and nothing on any screen would have said so.
         *
         * It is hooked to the `assigned` custody event now, which every
         * route recording an assignment passes through. This builds a run
         * the other way to prove it. */
        await smsOn();
        const made = await withPhones(await orders(siteId, '78207', 2));
        const before = (await queued()).length;

        const run = await admin.post(`${UH}/runs`)
            .send({ courierUsername: 'split.cal', serviceDate: DAY, orderIds: made });
        expect(run.status, run.text).toBe(201);

        const rows = await queued();
        expect(rows.length).toBe(before + 2);
        for (const r of rows.slice(-2)) {
            expect(String(r.body)).toContain('is bringing it today');
        }
    });

    it('quotes the deadline in the project zone, not in UTC, when it quotes one', async () => {
        /* San Antonio is six hours behind UTC, so an order due at 4:08pm
           reads 10:08 PM to anybody who forgot to pass the zone --
           recordOrderEvent defaults it to UTC rather than refusing to write
           the notice, which is the right trade for a pharmacy timestamp and
           the wrong one for a time a patient will plan their afternoon
           around. addStop did not pass it until this was caught.

           ── AND THE DEFAULT WORDING STOPPED QUOTING A DEADLINE ON 28
           NOVEMBER 2026, which is why this test now sets one that does.
           The alternative was deleting it, and that would have thrown away
           coverage of a real bug in a real code path: {by} is still offered
           on the settings screen, clockIn still renders it, and the zone it
           renders in is still the thing that was wrong. A placeholder
           nobody tests is a placeholder that breaks silently the first time
           somebody uses it. */
        await smsOn({
            stages: {
                delivery_today: {
                    template: '{company} has a delivery for you today, arriving by {by}. '
                        + '{driver} is bringing it: {driverPhone}.',
                },
            },
        });
        const made = await withPhones(await orders(siteId, '78207', 1));
        const before = (await queued()).length;
        const run = await admin.post(`${UH}/runs`)
            .send({ courierUsername: 'split.cal', serviceDate: DAY, orderIds: made });
        expect(run.status, run.text).toBe(201);

        const row = (await queued())[before];
        const due = String((await sql('SELECT due_at FROM orders WHERE id = ?', [made[0]])).rows[0].due_at);
        const expected = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hour12: true,
        }).format(new Date(due));
        expect(String(row.body)).toContain(`arriving by ${expected}`);

        /* Put it back, or every test after this one is asserting against a
           wording this one chose. */
        await sql(`UPDATE projects
                     SET settings = json_remove(settings,
                           '$.patientSms.stages.delivery_today.template')
                   WHERE code = 'uh'`);
    });

    it('sends nothing at all while the project is paused', async () => {
        /* Paused is the main switch and it ships on. Everything else here
           is built and wired; this one boolean is what stands between a
           half-configured project and eight hundred texts. */
        const res = await admin.patch('/api/projects/uh/settings').send({
            patientSms: { paused: true },
        });
        expect(res.status, res.text).toBe(200);

        /* Counted before and after rather than expecting an empty table:
           the tests above this one queued real messages, and a paused
           project must leave those alone rather than there being none. */
        const before = (await queued()).length;
        await withPhones(await orders(siteId, '78207', 3));
        const out = await proposeThenApply('split.ana');
        expect(out.status, out.text).toBe(201);
        expect(out.body.texted.queued).toBe(0);
        expect((await queued()).length).toBe(before);
    });
});

/* ───────────────── HOW LONG EACH ROUND WILL TAKE
 *
 * Asked for on 29 November 2026 after a split put 35 stops on one driver:
 * whether that is a nine-hour day belongs in front of the dispatcher
 * BEFORE they press Assign, not in the afternoon when it does not finish.
 *
 * MEASURED, NOT ASSUMED, and that is the whole design. The obvious build
 * is an average speed and a minutes-per-drop, both invented, and a column
 * of hours is believed whatever it rests on. This reuses eta.ts: the
 * median gap between one completed stop and the next over the last 28 days
 * of this project's own deliveries, which already contains the driving,
 * the parking, the walk and the signature -- measured on these roads by
 * these drivers. It is also the identical median the client portal quotes
 * patients, so dispatch and the pharmacy cannot disagree about one round.
 */
describe('the hours a round is likely to take', () => {
    /* Local copies: the other blocks define these inside their own
       describe, and sharing them would mean moving somebody else's
       fixture to module scope for the sake of this one. */
    const originAt = (lat, lng) => sql('UPDATE sites SET lat = ?, lng = ? WHERE id = ?', [lat, lng, siteId]);
    const pointAt = (orderId, lat, lng) => sql('UPDATE orders SET lat = ?, lng = ? WHERE id = ?', [lat, lng, orderId]);

    beforeEach(() => { forgetMedians(); });

    it('says nothing rather than inventing a figure with no history', async () => {
        /* eta.ts refuses below MIN_SAMPLES completed stops because a median
           over two is noise wearing a suit, and this column must not be
           the place that quietly invents one. */
        await originAt(29.50, -98.50);
        const made = await orders(siteId, '78207', 3);
        for (const id of made) await pointAt(id, 29.51, -98.50);

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.minutesPerStop).toBeNull();
        expect(r.body.rounds[0].estimatedMinutes).toBeNull();
    });

    it('is the stop count times what a stop has actually been taking', async () => {
        /* Twelve minutes a stop, taught from completed deliveries, so a
           three-stop round reads 36 minutes. Asserted as the arithmetic
           rather than against a constant read from the same place the code
           reads it -- a wrong median must not be able to agree with
           itself. */
        const runRes = await admin.post(`${UH}/runs`)
            .send({ courierUsername: 'split.ana', serviceDate: DAY, label: 'History', orderIds: [] });
        const runId = runRes.body?.id;
        /* WITHIN THE LEARNING WINDOW, which is the whole trick here.
           eta.ts learns from the last 28 days measured against the clock
           the caller passes, and this endpoint passes the real one -- so a
           fixed date in September teaches nothing and the median comes
           back null. Three days ago, and the gaps stay under the two-hour
           cut that filters out lunch breaks. */
        let at = Date.now() - 3 * 24 * 60 * 60 * 1000;
        for (let i = 0; i < 12; i += 1) {
            const [id] = await orders(siteId, '78207', 1);
            await sql('UPDATE orders SET status = ?, delivered_at = ? WHERE id = ?',
                ['delivered', new Date(at).toISOString(), id]);
            await sql('INSERT INTO run_stops (project_id, run_id, order_id, sequence) VALUES (?, ?, ?, ?)',
                [projectId, runId, id, i + 1]);
            at += 12 * 60000;
        }
        forgetMedians();

        await originAt(29.50, -98.50);
        const made = await orders(siteId, '78207', 3);
        for (const id of made) await pointAt(id, 29.51, -98.50);

        const r = await split(`serviceDate=${DAY}&site=discharge&couriers=split.ana`);
        expect(r.status, r.text).toBe(200);
        expect(r.body.minutesPerStop).toBe(12);
        const round = r.body.rounds.find((x) => x.orderIds.length === 3);
        expect(round, 'the three unassigned stops should be one round').toBeTruthy();
        expect(round.estimatedMinutes).toBe(3 * 12);
    });
});
