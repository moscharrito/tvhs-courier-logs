/* One package, one delivery, however many trips it took.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 18 NOVEMBER 2026, AND WHAT CAME OUT OF THE OTHER END.
 *
 * A driver recorded a dry run at a door at 2:41pm -- no access. The patient
 * rang the pharmacy back. The driver returned at 3:29, tapped the control on
 * the failed stop, and handed the medication over at 3:30.
 *
 * What the pharmacy's screen then showed was this:
 *
 *     #6786   [one patient, one address]   Failed
 *     #6939   [the same patient, the same address]   Delivered
 *     #6960   [the same patient, the same address]   Delivered
 *
 * The numbers are here because they are what somebody needs to find the rows;
 * the patient and the address are not, and this repository is public.
 *
 * Three deliveries. One package. Two of them billable to University Health
 * for work that never happened, and payable to a driver for a trip they
 * never made.
 *
 * TWO FAULTS MET. `redeliver` created a NEW order every time it was called,
 * and the partial unique index meant to stop a second one excluded
 * `delivered` from its predicate -- so the instant 6939 completed it left
 * the index and 6960 became legal. A lock that releases the moment the thing
 * it protects succeeds is not a lock.
 *
 * Underneath both: `delivered` was reachable only from `picked_up`, so a
 * driver standing at a door they had already written off could not record
 * the delivery they had just made, and everything built to work around that
 * had to invent a second delivery to hang it on.
 *
 * So the fix is not a better index. The same package went to the same door
 * twice and arrived the second time -- which is ONE delivery that took two
 * trips, and that is what the record now says.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';

const UH = '/api/projects/uh/uh';

let srv;
let admin;
let driver;
let siteId;

/** A delivery, assigned to our driver, taken to a door and written off. */
async function failedAtTheDoor(reason = 'no_access') {
    const created = await admin.post(`${UH}/orders`).send({
        siteId, serviceType: 'adhoc', recipientName: 'Rehearsal Patient',
        addressLine: '9 Rehearsal Way', city: 'San Antonio', state: 'TX', zip: '78215',
        description: 'Oral solids', quantity: 1,
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.id;
    const assigned = await admin.post(`${UH}/orders/${id}/events`).send({
        type: 'assigned', courierUsername: 'dee.courier',
    });
    expect(assigned.status, assigned.text).toBeLessThan(300);
    /* Through the driver's own stop screen, which is the path that infers
       the collection and the arrival -- and the path that was writing the
       collection down twice. A dry run is recorded per package, because it
       bills per package. */
    const packages = (await srv.core.client.execute({
        sql: 'SELECT id FROM packages WHERE order_id = ?', args: [id],
    })).rows.map((r) => ({ packageId: Number(r.id), reasonCode: reason }));
    expect(packages.length).toBeGreaterThan(0);
    const failed = await driver.post(`${UH}/orders/${id}/attempt`).send({
        packages, lat: 29.4098, lng: -98.5964,
    });
    expect(failed.status, failed.text).toBeLessThan(300);
    return id;
}

/* A stored photograph of the signed courier form, bound to this delivery.
 *
 * WRITTEN STRAIGHT INTO `files` RATHER THAN UPLOADED, because the bucket is
 * not what this file is about -- the upload path has its own suite. What
 * matters here is that the second trip files its photograph against the
 * right delivery, which is why one is made at all.
 *
 * It used to be here because the delivery DEMANDED one, and the first
 * version of this test proved that by failing with
 * `deliver.formPhotographRequired` when it tried to skip the photograph.
 * That refusal was removed on 15 December 2026; the photograph stays in
 * this fixture because a duplicate-detection test wants a realistic
 * delivery, not because the route would refuse one without it.
 */
async function proofFor(orderId) {
    const projectId = (await srv.core.client.execute({
        sql: 'SELECT project_id AS p FROM orders WHERE id = ?', args: [orderId],
    })).rows[0].p;
    const at = new Date().toISOString();
    const rs = await srv.core.client.execute({
        sql: `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes,
                                 status, uploaded_by, created_at, stored_at)
              VALUES (?, ?, 'courier_form', ?, 'image/jpeg', 2048, 'stored', 'dee.courier', ?, ?)
              RETURNING id`,
        args: [projectId, orderId, `uh/test/${orderId}-${Date.now()}.jpg`, at, at],
    });
    return Number(rs.rows[0].id);
}

/** Every order in the project that looks like this one's duplicate. */
async function ordersFor(recipient) {
    const rs = await srv.core.client.execute({
        sql: 'SELECT id, status, reattempt_of_order_id FROM orders WHERE recipient_name = ? ORDER BY id',
        args: [recipient],
    });
    return rs.rows.map((r) => ({
        id: Number(r.id), status: String(r.status),
        reattemptOf: r.reattempt_of_order_id === null ? null : Number(r.reattempt_of_order_id),
    }));
}

/* Made on demand: only the two reason tests need one, and creating a user
   per test file that does not use it is a cost on every run. */
let _lead = null;
const leadAgent = async () => {
    if (_lead) return _lead;
    await admin.post('/api/users').send({
        username: 'ret.lead', name: 'Ret Lead', password: TEST_PASS, role: 'driver',
    });
    /* SCOPED TO THE SITE THESE ORDERS ARE ON, or the route answers 404
       before it ever reaches the reason rule -- which would make the test
       below pass for the wrong reason. */
    await admin.put('/api/users/ret.lead/memberships/uh').send({
        role: 'lead', settings: { siteIds: [siteId] },
    });
    const a = srv.agent();
    const ok = await a.post('/api/login').send({ username: 'ret.lead', password: TEST_PASS });
    expect(ok.status, ok.text).toBe(200);
    _lead = a;
    return a;
};

/* ── ONE THROWAWAY PASSWORD FOR THIS FILE'S USERS.
 *
 * A SECOND literal of this shape tripped GitGuardian while the first did
 * not -- the scanner reads a new credential-looking string in a diff, and
 * on a public repo a red security check is not something to wave through
 * even when the value is worthless. There was no reason for two: both
 * users live in a local test database that is discarded when the run
 * ends. */
const TEST_PASS = 'redeliver-pass-1';

const chainOf = async (id) => (await srv.core.client.execute({
    sql: 'SELECT type, from_status, to_status FROM custody_events WHERE order_id = ? ORDER BY id',
    args: [id],
})).rows.map((r) => `${String(r.type)}:${String(r.from_status)}>${String(r.to_status)}`);

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    siteId = (await admin.get(`${UH}/sites`)).body.find((s) => s.code === 'southwest').id;
    await admin.post('/api/users').send({
        username: 'dee.courier', name: 'Dee Courier', password: TEST_PASS, role: 'driver',
    });
    await admin.put('/api/users/dee.courier/memberships/uh').send({
        role: 'courier', settings: { homeSiteId: siteId },
    });
    driver = srv.agent();
    const inOk = await driver.post('/api/login').send({ username: 'dee.courier', password: TEST_PASS });
    expect(inOk.status, inOk.text).toBe(200);
    await driver.post(`${UH}/shifts/start`).send({});
}, 60_000);

afterAll(async () => { await srv?.stop(); });

describe('the driver goes back to the door', () => {
    it('finishes the SAME delivery rather than inventing another', async () => {
        const id = await failedAtTheDoor();

        const back = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        expect(back.status, back.text).toBe(200);
        /* The same delivery, handed back. The app opens `id` and the driver
           carries on down the ordinary screen, which is why no client had to
           change for this. */
        expect(back.body.id).toBe(id);
        expect(back.body.reattemptOf).toBeNull();
        expect(back.body.reopened).toBe(true);

        const done = await driver.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', lat: 29.4097, lng: -98.5964,
            courierFormFileId: await proofFor(id),
        });
        expect(done.status, done.text).toBeLessThan(300);

        const rows = await ordersFor('Rehearsal Patient');
        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe('delivered');
    });

    it('keeps the dry run on the record, because it happened', async () => {
        /* The custody chain is append-only and a regulator reads it. The
           attempt is not rewritten by the delivery that followed it: both
           rows are there, in order, with the status moving failed ->
           delivered on the second one. "This took two trips" stays a
           question with an answer. */
        const rows = await ordersFor('Rehearsal Patient');
        const chain = await chainOf(rows[0].id);
        expect(chain).toContain('attempted:picked_up>failed');
        expect(chain).toContain('delivered:failed>delivered');
        expect(chain.filter((e) => e.startsWith('attempted')).length).toBe(1);
        expect(chain.filter((e) => e.startsWith('delivered')).length).toBe(1);
    });

    it('records the collection ONCE, which it did not before', async () => {
        /* ─────────────────────────────────────────────────────────────────
         * THE DUPLICATE PICKED-UP, which is on every chain of custody on
         * this contract that has an inferred arrival:
         *
         *     Picked up   assigned to picked_up   (recorded automatically)
         *     Arrived                             (recorded automatically)
         *     Picked up   assigned to picked_up   (recorded automatically)
         *     Attempted   picked_up to failed
         *
         * The package is received at the pharmacy twice, a minute after it
         * was already in the van, on a document whose whole purpose is to
         * be true. Nothing wrote it twice on purpose: ensureArrived
         * recorded the arrival, which moved the order to picked_up in the
         * database, and then handed the same in-memory row -- still saying
         * 'assigned' -- to the outcome, which inferred the collection all
         * over again. */
        const rows = await ordersFor('Rehearsal Patient');
        const chain = await chainOf(rows[0].id);
        expect(chain.filter((e) => e.startsWith('picked_up')).length).toBe(1);
        expect(chain.filter((e) => e.startsWith('arrived')).length).toBe(1);
    });
});

describe('the button tapped twice', () => {
    /* THE ONE THAT MADE 6960. Whatever makes a person press a button twice
       on a phone -- a slow connection, a screen that did not move, a glove
       -- the second press must not be able to produce a delivery. */
    it('is the same answer both times, and makes nothing', async () => {
        const id = await failedAtTheDoor();
        const first = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        const second = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(second.body.id).toBe(first.body.id);
        expect(second.body.id).toBe(id);

        const rs = await srv.core.client.execute({
            sql: 'SELECT COUNT(*) AS n FROM orders WHERE reattempt_of_order_id = ?', args: [id],
        });
        expect(Number(rs.rows[0].n)).toBe(0);
    });

    it('is still the same answer AFTER the delivery has been completed', async () => {
        /* The exact shape of 6960: the second tap landed after the first
           trip had already succeeded. That is the moment the old partial
           unique index had let go. */
        const id = await failedAtTheDoor();
        await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        const done = await driver.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', courierFormFileId: await proofFor(id),
        });
        expect(done.status, done.text).toBeLessThan(300);

        const late = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        /* Refused, and refused for the right reason: this is no longer a
           failed delivery at all. Nothing is created either way, which is
           the property that matters. */
        expect(late.status).toBe(409);
        const rs = await srv.core.client.execute({
            sql: 'SELECT COUNT(*) AS n FROM orders WHERE reattempt_of_order_id = ?', args: [id],
        });
        expect(Number(rs.rows[0].n)).toBe(0);
    });
});

describe('what may not be reopened', () => {
    it('refuses once the packages have gone back over a counter', async () => {
        /* `returned` moves no status, so a returned stop goes on LOOKING
           reattemptable for ever. A driver who has handed the medication
           back does not have it, and a system that lets them record a
           delivery of it is offering to write down something that did not
           happen. */
        const id = await failedAtTheDoor();
        /* THE NOTE IS NOT DECORATION, IT IS WHAT MAKES THIS TEST ABOUT WHAT
           IT SAYS IT IS ABOUT.
        
           Returns are routed by the hour: destinationFor() sends them to the
           originating counter during opening hours and to the after-hours
           site outside them, and a load that arrives anywhere else is
           refused with returns.offRule unless somebody explains why.
        
           Without the note this test passed all afternoon and failed on CI
           at 02:04 UTC -- 20:04 in Chicago, four minutes after the counters
           close. Green on a developer's machine, red after eight in the
           evening, for a test about something else entirely.
        
           What is being proved here is that a RETURNED order cannot be
           reopened. The routing of the return is modules/uh/returns.ts's
           business and has its own tests, so this one says why it is coming
           here and stops depending on the clock. */
        const back = await driver.post(`${UH}/returns`).send({
            siteId, signedName: 'Pharmacy Tech', orderIds: [id], countedPackages: 1,
            note: 'Brought back to the counter it came from.',
        });
        expect(back.status, back.text).toBeLessThan(300);

        const again = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('reattempt.alreadyReturned');

        /* And the delivery itself is refused underneath, so a client that
           skips the button cannot get around it either. */
        const sneak = await driver.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', courierFormFileId: await proofFor(id),
        });
        expect(sneak.status).toBe(409);
    });

    it('refuses when dispatch already sent it out as its own delivery', async () => {
        /* The other way to two-deliveries-one-package: dispatch reattempts
           at a desk while the driver is still out, and the driver then
           completes the original as well. */
        const id = await failedAtTheDoor();
        const sent = await admin.post(`${UH}/orders/${id}/reattempt`).send({ reason: 'Patient called back' });
        expect(sent.status, sent.text).toBe(201);
        const second = sent.body.id;

        const back = await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        expect(back.status).toBe(409);
        expect(back.body.code).toBe('reattempt.alreadyOpen');
        /* And it says WHICH one, so the driver can go and open it. */
        expect(back.body.orderId).toBe(second);
    });
});

describe('dispatch sending somebody back on a later day', () => {
    it('still creates its own delivery, because that is two days of work', async () => {
        const id = await failedAtTheDoor();
        const sent = await admin.post(`${UH}/orders/${id}/reattempt`).send({
            reason: 'Patient called back', serviceDate: '2026-11-25',
        });
        expect(sent.status, sent.text).toBe(201);
        expect(sent.body.id).not.toBe(id);
        expect(sent.body.reattemptOf).toBe(id);
    });

    it('refuses a SECOND one, which is the hole the index had', async () => {
        /* The index's predicate was `status NOT IN
           ('delivered','failed','cancelled')`. Complete the reattempt and
           the row leaves the index, and before this change a second
           reattempt of the same original was accepted. */
        const id = await failedAtTheDoor();
        const first = await admin.post(`${UH}/orders/${id}/reattempt`).send({ reason: 'Patient called back' });
        expect(first.status).toBe(201);
        await admin.post(`${UH}/orders/${first.body.id}/events`).send({ type: 'assigned', courierUsername: 'dee.courier' });
        await admin.post(`${UH}/orders/${first.body.id}/events`).send({ type: 'picked_up', signedName: 'Site staff' });
        const done = await admin.post(`${UH}/orders/${first.body.id}/events`).send({ type: 'delivered', signedName: 'A Household Member' });
        expect(done.status, done.text).toBeLessThan(300);

        const again = await admin.post(`${UH}/orders/${id}/reattempt`).send({ reason: 'Patient called back again' });
        expect(again.status).toBe(409);
        expect(again.body.orderId).toBe(first.body.id);

        const rs = await srv.core.client.execute({
            sql: 'SELECT COUNT(*) AS n FROM orders WHERE reattempt_of_order_id = ?', args: [id],
        });
        expect(Number(rs.rows[0].n)).toBe(1);
    });

    it('refuses a second one while the first is still out, as it always did', async () => {
        const id = await failedAtTheDoor();
        const first = await admin.post(`${UH}/orders/${id}/reattempt`).send({ reason: 'Patient called back' });
        expect(first.status).toBe(201);
        const second = await admin.post(`${UH}/orders/${id}/reattempt`).send({ reason: 'Again' });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('reattempt.alreadyOpen');
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * AND THE OTHER WAY OUT OF A FINISHED STOP, FROM 2 DECEMBER 2026.
 *
 * Everything above is the driver going back to the same door themselves.
 * This is dispatch deciding somebody ELSE should go, which until now could
 * not be said at all: `unassigned` reached an `assigned` order only, and
 * `failed` and `delivered` are terminal. The only door left open was
 * creating a second order for the same stop -- the exact act that put three
 * rows on one patient in November and that scripts/duplicate-deliveries.mjs
 * was written to find afterwards.
 *
 * So the test that matters is the same one as above, asked of the other
 * route: one stop, one row, however many drivers it took.
 */
describe('dispatch putting a finished stop back in the pool', () => {
    /** A second driver, because the whole point is that it is not the first. */
    let other;
    beforeAll(async () => {
        await admin.post('/api/users').send({
            username: 'ren.courier', name: 'Ren Courier', password: 'repool-pass-1', role: 'driver',
        });
        await admin.put('/api/users/ren.courier/memberships/uh').send({
            role: 'courier', settings: { homeSiteId: siteId },
        });
        other = srv.agent();
        const inOk = await other.post('/api/login').send({ username: 'ren.courier', password: 'repool-pass-1' });
        expect(inOk.status, inOk.text).toBe(200);
        await other.post(`${UH}/shifts/start`).send({});
    }, 60_000);

    it('lets another driver finish it, and makes no second row', async () => {
        /* COUNTED BEFORE AND AFTER, not asserted as one. `ordersFor` keys on
           the recipient and every test above leaves another stop behind at
           that name, so "there is exactly one" is only true of the first
           test in the file to ask. What this test is actually about is
           whether reassigning CREATES one, which is a difference. */
        const before = (await ordersFor('Rehearsal Patient')).length;
        const id = await failedAtTheDoor();

        const pooled = await admin.post(`${UH}/orders/${id}/events`).send({
            type: 'unassigned', reason: 'Driver went off shift; Ren is nearer.',
        });
        expect(pooled.status, pooled.text).toBeLessThan(300);

        const back = await admin.post(`${UH}/orders/${id}/events`).send({
            type: 'assigned', courierUsername: 'ren.courier',
        });
        expect(back.status, back.text).toBeLessThan(300);

        const done = await other.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', lat: 29.4097, lng: -98.5964,
            courierFormFileId: await proofFor(id),
        });
        expect(done.status, done.text).toBeLessThan(300);

        /* THE WHOLE POINT. One stop, one row, two drivers: the only order
           added across the whole reassignment is the one we started with. */
        const rows = await ordersFor('Rehearsal Patient');
        expect(rows).toHaveLength(before + 1);
        const mine = rows.filter((r) => r.id === id);
        expect(mine).toHaveLength(1);
        expect(mine[0].status).toBe('delivered');
        expect(mine[0].reattemptOf).toBeNull();
        /* And nothing was hung off it as a reattempt either. */
        expect(rows.filter((r) => r.reattemptOf === id)).toHaveLength(0);
    });

    it('pays the driver who finished it and not the one who did not', async () => {
        const id = await failedAtTheDoor();
        await admin.post(`${UH}/orders/${id}/events`)
            .send({ type: 'unassigned', reason: 'Reassigning to Ren.' });

        /* THE COLUMN PAY IS READ FROM, asserted on its own before anybody
           delivers anything. driver-pay.ts attributes a stop to the order's
           CURRENT assigned driver, so this being empty is the mechanism by
           which the first driver is not paid for the trip -- which is the
           owner's instruction of 2 December and not a side effect to tidy. */
        const mid = (await srv.core.client.execute({
            sql: 'SELECT assigned_to_username AS who FROM orders WHERE id = ?', args: [id],
        })).rows[0].who;
        expect(mid).toBeNull();

        await admin.post(`${UH}/orders/${id}/events`)
            .send({ type: 'assigned', courierUsername: 'ren.courier' });
        await other.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', lat: 29.4097, lng: -98.5964,
            courierFormFileId: await proofFor(id),
        });

        const who = (await srv.core.client.execute({
            sql: 'SELECT assigned_to_username AS who FROM orders WHERE id = ?', args: [id],
        })).rows[0].who;
        expect(who).toBe('ren.courier');
    });

    it('leaves nothing on the row claiming the first attempt happened', async () => {
        /* A pooled order still carrying its failure reason would be
           described by every screen as work that the status says has not
           been done. The CHAIN keeps it; the row is what is true now. */
        const id = await failedAtTheDoor();
        await admin.post(`${UH}/orders/${id}/events`)
            .send({ type: 'unassigned', reason: 'Pulling it back.' });

        const row = (await srv.core.client.execute({
            sql: `SELECT status, failure_reason AS why, delivered_at AS done,
                         arrived_at AS arrived, pickup_at AS got
                    FROM orders WHERE id = ?`,
            args: [id],
        })).rows[0];
        expect(row.status).toBe('ready');
        expect(row.why).toBe('');
        expect(row.done).toBeNull();
        expect(row.arrived).toBeNull();
        expect(row.got).toBeNull();

        /* And the attempt is still on the record, because it happened. */
        expect(await chainOf(id)).toContain('attempted:picked_up>failed');
    });

    it('refuses to undo finished work without saying why, for a lead', async () => {
        /* ── THE QUESTION IS STILL ASKED, OF DISPATCH. What it protects is
           not the paperwork: undoing a recorded delivery takes the pay off
           the driver who recorded it, and the custody chain is left reading
           "delivered, then put back in the pool" for whoever opens it in
           six months. A lead explains. */
        const lead = await leadAgent();
        const id = await failedAtTheDoor();
        const bare = await lead.post(`${UH}/orders/${id}/events`).send({ type: 'unassigned' });
        expect(bare.status).toBe(409);
        expect(bare.body.code).toBe('transition.reasonRequired');

        /* Refused means refused: the stop is untouched, not half-pulled. */
        const row = (await srv.core.client.execute({
            sql: 'SELECT status, assigned_to_username AS who FROM orders WHERE id = ?', args: [id],
        })).rows[0];
        expect(row.status).toBe('failed');
        expect(row.who).toBe('dee.courier');
    });

    it('lets an ADMINISTRATOR undo it with no reason at all', async () => {
        /* At the owner's direction, 18 December 2026. An owner correcting
           their own board at nine at night is not made to write an essay
           about it.
        
           WHAT STILL SURVIVES is the audit row naming who did it, which is
           the thread back to a person even when the sentence is missing.
           The custody chain will read "failed, then ready" with nothing
           beside it, and that is the accepted cost of the decision. */
        const id = await failedAtTheDoor();
        const bare = await admin.post(`${UH}/orders/${id}/events`).send({ type: 'unassigned' });
        /* 201: recording an event CREATES a custody row. */
        expect(bare.status, JSON.stringify(bare.body)).toBe(201);

        const row = (await srv.core.client.execute({
            sql: 'SELECT status, assigned_to_username AS who FROM orders WHERE id = ?', args: [id],
        })).rows[0];
        expect(row.status).toBe('ready');
        /* The pay goes with the stop: it is off the driver who failed it. */
        expect(row.who ?? '').toBe('');
    });

    it('takes back a DELIVERED stop too, which is what it is for', async () => {
        /* Asked for explicitly on 2 December: a delivery pulled back for an
           administrative reason. It stops being billable the moment it is
           `ready`, which is the point of doing it. */
        const id = await failedAtTheDoor();
        await driver.post(`${UH}/orders/${id}/redeliver`).send({});
        await driver.post(`${UH}/orders/${id}/deliver`).send({
            signedName: 'A Household Member', lat: 29.4097, lng: -98.5964,
            courierFormFileId: await proofFor(id),
        });

        const pulled = await admin.post(`${UH}/orders/${id}/events`).send({
            type: 'unassigned', reason: 'Recorded against the wrong stop.',
        });
        expect(pulled.status, pulled.text).toBeLessThan(300);

        const row = (await srv.core.client.execute({
            sql: 'SELECT status, delivered_at AS done, received_by AS signer FROM orders WHERE id = ?',
            args: [id],
        })).rows[0];
        expect(row.status).toBe('ready');
        expect(row.done).toBeNull();
        expect(row.signer).toBe('');

        /* The delivery is not erased. It is on the chain, under the row
           that says it was taken back. */
        const chain = await chainOf(id);
        expect(chain).toContain('delivered:failed>delivered');
        expect(chain).toContain('unassigned:delivered>ready');
    });

    it('still takes an unstarted stop off a courier with no reason at all', async () => {
        /* runs.ts rebuilds runs this way all day and passes none, so the
           demand for a reason had to be conditional rather than part of the
           rule's `requires`. This is the test that pins that difference. */
        const created = await admin.post(`${UH}/orders`).send({
            siteId, serviceType: 'adhoc', recipientName: 'Pooled Patient',
            addressLine: '11 Rehearsal Way', city: 'San Antonio', state: 'TX', zip: '78215',
            description: 'Oral solids', quantity: 1,
        });
        const id = created.body.id;
        await admin.post(`${UH}/orders/${id}/events`)
            .send({ type: 'assigned', courierUsername: 'dee.courier' });

        const off = await admin.post(`${UH}/orders/${id}/events`).send({ type: 'unassigned' });
        expect(off.status, off.text).toBeLessThan(300);
    });
});
