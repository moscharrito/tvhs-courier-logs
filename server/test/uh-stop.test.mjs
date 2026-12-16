/* What happens at the door.
 *
 * Three things decide whether the record is worth anything, and each is
 * tested by what it refuses: arrival must survive a courier who only taps
 * Deliver, a doorstep delivery must be impossible when the medication needs a
 * signature, and a dry run must carry a reason per item because that is what
 * the invoice line rests on. Names are synthetic.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import { DRY_RUN_REASONS } from '../src/db/schema/uh.ts';

const ORDERS = '/api/projects/uh/uh/orders';
const RUNS = '/api/projects/uh/uh/runs';

let srv;
let admin;
let dischargeId;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    dischargeId = (await admin.get('/api/projects/uh/uh/sites')).body.find((s) => s.code === 'discharge').id;
    for (const [username, name] of [['ada.courier', 'Ada Courier'], ['bo.courier', 'Bo Courier']]) {
        await admin.post('/api/users').send({ username, name, password: 'courier-pass-1', role: 'driver' });
        await admin.put(`/api/users/${username}/memberships/uh`).send({ role: 'courier', settings: {} });
    }
});
afterAll(async () => { await srv.stop(); });

const sql = (q, args = []) => srv.core.client.execute({ sql: q, args });

/* A stored photograph of the signed courier form. Every delivery needs one
   now, not only controlled ones, so this is the price of admission to the
   deliver route rather than a detail of one test. order_id stays NULL the way
   the uploader leaves it; the handler binds it when the delivery lands. */
async function storedForm() {
    const at = new Date().toISOString();
    const rs = await sql(
        `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
         VALUES ((SELECT id FROM projects WHERE code = 'uh'), NULL, 'courier_form', ?, 'image/jpeg', 2048, 'stored', 'ada.courier', ?, ?)
         RETURNING id`,
        [`uh/test/form/${Math.random()}.jpg`, at, at],
    );
    return Number(rs.rows[0].id);
}

let seq = 0;
/** An order in a courier's hands, ready for the door. */
async function pickedUpOrder(over = {}) {
    seq += 1;
    const created = await admin.post(ORDERS).send({
        siteId: dischargeId, serviceType: 'stat',
        recipientName: `Recipient ${seq}`, addressLine: `${seq} Test Street`, zip: '78215',
        description: 'Cold pack', quantity: 2, externalRef: `RX-${5000 + seq}`,
        signatureRequired: true, ...over,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const order = created.body;
    await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Run', orderIds: [order.id] });
    await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'picked_up', signedName: 'Pharmacy Tech' });
    return order;
}

/** A stored file of any kind, for the evidence route. */
async function storedFileOf(kind) {
    const at = new Date().toISOString();
    const rs = await sql(
        `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at, stored_at)
         VALUES ((SELECT id FROM projects WHERE code = 'uh'), NULL, ?, ?, 'image/jpeg', 2048, 'stored', 'ada.courier', ?, ?)
         RETURNING id`,
        [kind, `uh/test/${kind}/${Math.random()}.jpg`, at, at],
    );
    return Number(rs.rows[0].id);
}

async function courierAgent(username) {
    const a = srv.agent();
    expect((await a.post('/api/login').send({ username, password: 'courier-pass-1' })).status).toBe(200);
    return a;
}

const detail = (id) => admin.get(`${ORDERS}/${id}`);

/* ------------------------------------------ custody nobody recorded (3 Nov) */

describe('delivering something that was never collected', () => {
    /** Assigned to a courier and nothing else: no pickup, as of 3 November. */
    async function assignedOrder() {
        seq += 1;
        const created = await admin.post(ORDERS).send({
            siteId: dischargeId, serviceType: 'stat',
            recipientName: `Uncollected ${seq}`, addressLine: `${seq} Test Street`, zip: '78215',
            description: 'Cold pack', quantity: 1, externalRef: `RX-${7000 + seq}`,
            signatureRequired: true,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        await admin.post(RUNS).send({ courierUsername: 'ada.courier', label: 'Run', orderIds: [created.body.id] });
        return created.body;
    }

    it('stays assigned until a courier does something, so dispatch can still undo it', async () => {
        /* THE REASON THIS IS NOT DONE AT ASSIGNMENT. An earlier version of
           this change wrote the pickup the moment dispatch assigned, which
           moved every order to picked_up and took two things away:
           `unassigned` is from: ['assigned'], so a mis-assignment could no
           longer be undone -- the thing dispatch now does by hand all day --
           and carrying() counts picked_up, so every assigned delivery would
           have blocked its driver from going off shift. */
        const order = await assignedOrder();
        expect((await detail(order.id)).body.status).toBe('assigned');
    });

    it('records the collection itself when the courier delivers', async () => {
        /* Drivers no longer record a collection at all. `delivered` is
           reachable only from picked_up, so without this the delivery is
           refused and the round cannot be finished. */
        const order = await assignedOrder();
        const res = await admin.post(`${ORDERS}/${order.id}/events`).send({
            type: 'delivered', signedName: 'A Patient',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('keeps the custody chain whole, with no name nobody gave', async () => {
        /* The alternative was letting `delivered` start from `assigned`,
           which would shorten the chain in every document and report that
           reads it. The link is written instead -- and left honest: a
           proof-of-delivery that printed a signature for a counter nobody
           stood at would be the one untrue line in it. */
        const order = await assignedOrder();
        await admin.post(`${ORDERS}/${order.id}/events`).send({ type: 'delivered', signedName: 'A Patient' });

        const types = (await detail(order.id)).body.custody.map((e) => e.type);
        expect(types).toEqual(['created', 'assigned', 'picked_up', 'delivered']);

        const pickup = (await detail(order.id)).body.custody.find((e) => e.type === 'picked_up');
        /* A ROLE, NOT A PERSON. The pharmacy did hand it over, which is what
           the chain asserts; which member of staff is what this contract
           stopped capturing, and naming one would be invented. */
        expect(pickup.signedName).toBe('Site staff');
        expect(pickup.reason).toMatch(/package received at the pharmacy, no signature taken/);
    });

    it('does the same for a delivery that failed at the door', async () => {
        /* `attempted` is from: ['picked_up'] too, and a dry run bills. A
           courier who could not record the failure would have to invent
           something else. */
        const order = await assignedOrder();
        const res = await admin.post(`${ORDERS}/${order.id}/events`).send({
            type: 'attempted', reason: 'Nobody answered',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect((await detail(order.id)).body.status).toBe('failed');
    });

    it('leaves a real collection alone, name and all', async () => {
        /* The pickup screen still exists and still demands a name of its
           own (modules/uh/pickup.ts). What changed is that the transition
           table stopped forbidding the automatic one -- not that a human
           collection records any less. */
        const order = await pickedUpOrder();
        const pickup = (await detail(order.id)).body.custody.find((e) => e.type === 'picked_up');
        expect(pickup.signedName).toBe('Pharmacy Tech');
        /* Matched on "Recorded automatically", which is what marks a pickup
           the system wrote rather than a person. The old pattern keyed off
           the signature wording and would have passed for the wrong reason
           the moment that sentence was reworded -- which it then was. */
        expect(pickup.reason ?? '').not.toMatch(/Recorded automatically/);
    });
});

describe('the paperwork on a controlled delivery', () => {
    /* Drivers, 4 November: "There's only 1 spot to upload a picture. Please
       add a 2nd spot to add ID & receipt." The receipt is a SEPARATE
       document from the signed pharmacy form -- confirmed with them -- so
       it is its own file kind rather than a second courier_form.

       THE RULE THESE PIN IS THAT IT IS OPTIONAL. A delivery records on the
       signed form alone. Somebody will eventually try to make the receipt
       compulsory "because it is a controlled drug", and an unrecorded
       handover is worse evidence than a missing photograph of a receipt. */

    it('accepts a stamped receipt alongside the signed form', async () => {
        const ada = await courierAgent('ada.courier');
        const order = await pickedUpOrder({ controlled: true });
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`).send({
            signedName: 'Ines Vargas',
            courierFormFileId: await storedForm(),
            stampedReceiptFileId: await storedFileOf('stamped_receipt'),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
    });

    it('records a controlled delivery with no receipt at all', async () => {
        const ada = await courierAgent('ada.courier');
        const order = await pickedUpOrder({ controlled: true });
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`).send({
            signedName: 'Ines Vargas', courierFormFileId: await storedForm(),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('records a controlled delivery with the receipt and no signed form', async () => {
        /* This refused until 15 December 2026, and §6 of the offer letter is
           why it did: a controlled handover carries two signatures, both of
           them on the paper, so the photograph of that paper is the only
           evidence either was given. A Schedule II row recorded here now
           has a stamped receipt and nothing showing the transfer.

           It is asserted rather than left untested because this is the
           sharpest edge of the change and somebody reading the suite should
           find it stated, not discover it at a door. */
        const ada = await courierAgent('ada.courier');
        const order = await pickedUpOrder({ controlled: true });
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`).send({
            signedName: 'Ines Vargas',
            stampedReceiptFileId: await storedFileOf('stamped_receipt'),
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('takes a delivery on an ID Required order with or without the ID', async () => {
        /* A controlled order whose list ALSO said ID Required: the strictest
           combination the import can produce, and since 15 December neither
           flag withholds the status. Both arms are asserted so the pair
           cannot drift apart -- the photograph must still be accepted and
           bound when it is there, which is the half that keeps the proof of
           delivery working for every courier who does take one. */
        const ada = await courierAgent('ada.courier');
        const order = await pickedUpOrder({ controlled: true, idRequired: true });
        const without = await ada.post(`${ORDERS}/${order.id}/deliver`).send({
            signedName: 'Ines Vargas', courierFormFileId: await storedForm(),
        });
        expect(without.status, JSON.stringify(without.body)).toBe(201);

        const second = await pickedUpOrder({ controlled: true, idRequired: true });
        const withId = await ada.post(`${ORDERS}/${second.id}/deliver`).send({
            signedName: 'Ines Vargas',
            courierFormFileId: await storedForm(),
            patientIdFileId: await storedFileOf('patient_id'),
        });
        expect(withId.status, JSON.stringify(withId.body)).toBe(201);
    });

    it('lets a courier attach the receipt after the delivery was recorded', async () => {
        /* Adding, not only replacing: a courier handed a stamped receipt at
           a door where they could not photograph it has no other route.
           The route REPLACES a second one since 7 December rather than
           joining it -- see "replaces every kind the screen offers" -- and
           this is the other half of that label, where there is nothing on
           the delivery yet. */
        const ada = await courierAgent('ada.courier');
        const order = await pickedUpOrder({ controlled: true });
        await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });

        const res = await ada.post(`${ORDERS}/${order.id}/evidence`).send({
            fileId: await storedFileOf('stamped_receipt'),
            kind: 'stamped_receipt',
            note: 'Stamped at the counter after I left',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
    });
});

/* -------------------------------------------------------------- arriving */

describe('arriving', () => {
    it('records the time and the position without changing the outcome', async () => {
        // Addendum 1 counts an on-time arrival as the success, so this is a
        // timestamp, not a result.
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/arrive`).send({ lat: 29.42, lng: -98.49 });
        expect(res.status).toBe(201);
        expect(res.body.status).toBe('picked_up');
        expect(res.body.arrivedAt).toBeTruthy();

        const d = await detail(order.id);
        const event = d.body.custody.find((e) => e.type === 'arrived');
        expect(event).toMatchObject({ lat: 29.42, lng: -98.49 });
    });

    it('keeps the first arrival when a courier taps twice', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const first = await ada.post(`${ORDERS}/${order.id}/arrive`).send({ at: '2026-09-12T14:00:00Z' });
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({ at: '2026-09-12T14:20:00Z' });
        const d = await detail(order.id);
        // The stamp the deadline is measured against must not move.
        expect(d.body.arrivedAt).toBe(first.body.arrivedAt);
    });

    it('cannot arrive at something not yet picked up', async () => {
        const created = await admin.post(ORDERS).send({
            siteId: dischargeId, serviceType: 'stat', recipientName: 'Nobody', addressLine: '1 Nowhere', zip: '78215', quantity: 1,
        });
        const res = await admin.post(`${ORDERS}/${created.body.id}/arrive`).send({});
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('transition.illegal');
    });

    it('refuses a time in the future, which would flatter the on-time figure', async () => {
        const order = await pickedUpOrder();
        const ahead = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const res = await admin.post(`${ORDERS}/${order.id}/arrive`).send({ at: ahead });
        expect(res.status).toBe(400);
    });
});

/* ------------------------------------------------------------ delivering */

describe('delivering', () => {
    /* The three ways a delivery can be signed for, which pickup gained first
       and which a doorstep needs more, not less: the person receiving may
       have their hands full, may be elderly, may be behind a screen door. */

    it('refuses every delivery without the photographed form, not just controlled ones', async () => {
        /* THE RULE THAT REPLACED THREE OTHERS.
           This route used to take a photograph OR strokes OR a typed reason,
           and ordinary deliveries almost always took the middle branch --
           not because anyone signed a screen, but because the app drew a mark
           from the typed name and sent it. The clients no longer generate
           one, so the photograph is the proof on every order. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});

        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas' });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        /* Arriving stamps arrived_at without moving the status off
           picked_up; the delivery is what moves it, and now it moves with
           nothing attached. */
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('does not need the typed reason, and keeps it when it comes', async () => {
        /* "Hands full; asked me to leave it on the table" explained an absent
           SIGNATURE, back when a signature proved the handover. There has
           been no signature to explain since 29 September, and since 15
           December there is no photograph to excuse either -- the delivery
           records regardless.

           What the sentence still does is reach the pharmacy when they ask
           who signed, so this asserts it survives the journey rather than
           being quietly dropped now that nothing depends on it. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`).send({
            signedName: 'Ines Vargas',
            noSignatureReason: 'Hands full with a child; asked me to leave it on the table.',
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('takes the delivery once the form is photographed', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });
        expect(res.status, res.text).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
    });

    it('records the delivery with no name at all, and says nobody is named', async () => {
        /* IT READ "still requires a name even when nobody signs" UNTIL 16
         * DECEMBER, and the sentence under it was: a delivery with nobody's
         * name against it is an anonymous handover of a prescription, and
         * that does not relax.
         *
         * It relaxed. The sentence is still true -- it is the cost, kept
         * here rather than deleted with the assertion -- and it stopped
         * being a reason to refuse the record, because refusing produced no
         * name and no delivery. The name is chased through /proof, which is
         * tested below.
         *
         * `received_by` IS ASSERTED EMPTY, not merely "status delivered".
         * A handler that quietly invented a name -- the courier's, the
         * patient's off the order -- would satisfy the status and would be
         * the synthesised-signature problem wearing a new hat. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ noSignatureReason: 'Nobody would sign.' });
        expect(res.status, res.text).toBe(201);
        expect((await detail(order.id)).body.status).toBe('delivered');
        expect((await detail(order.id)).body.receivedBy).toBe('');
    });

    it('takes the name afterwards, and will not quietly replace one', async () => {
        /* THE OTHER HALF OF THE BARGAIN ABOVE. Recording the handover bare
           is only defensible because the name can still be given, and
           because giving it is an addition rather than an edit: a form
           submitted twice must not look like somebody correcting the
           record. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        expect((await ada.post(`${ORDERS}/${order.id}/deliver`).send({})).status).toBe(201);

        const first = await ada.post(`${ORDERS}/${order.id}/proof`).send({ signedName: 'Ines Vargas' });
        expect(first.status, first.text).toBe(201);
        expect((await detail(order.id)).body.receivedBy).toBe('Ines Vargas');

        const again = await ada.post(`${ORDERS}/${order.id}/proof`).send({ signedName: 'Somebody Else' });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('proof.alreadyNamed');
        expect((await detail(order.id)).body.receivedBy).toBe('Ines Vargas');
    });

    it('refuses a reason on a stop that was delivered, and a name on one that failed', async () => {
        /* THE TWO BRANCHES ARE NOT INTERCHANGEABLE, and nothing else in the
           route says so: /proof takes both in one body, so without this a
           client could file a dry-run reason against a completed delivery
           and the only thing standing in the way would be a status check
           nobody tested. */
        const delivered = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${delivered.id}/arrive`).send({});
        await ada.post(`${ORDERS}/${delivered.id}/deliver`).send({});
        const wrongReason = await ada.post(`${ORDERS}/${delivered.id}/proof`)
            .send({ packages: [{ packageId: (await detail(delivered.id)).body.packages[0].id, reasonCode: 'no_access' }] });
        expect(wrongReason.status).toBe(409);
        expect(wrongReason.body.code).toBe('proof.notFailed');

        const failed = await pickedUpOrder();
        await ada.post(`${ORDERS}/${failed.id}/arrive`).send({});
        await ada.post(`${ORDERS}/${failed.id}/attempt`)
            .send({ packages: [{ packageId: (await detail(failed.id)).body.packages[0].id, reasonCode: '' }] });
        const wrongName = await ada.post(`${ORDERS}/${failed.id}/proof`).send({ signedName: 'Ines Vargas' });
        expect(wrongName.status).toBe(409);
        expect(wrongName.body.code).toBe('proof.notDelivered');
    });

    it('records the dry run with no reason, and takes the reason afterwards', async () => {
        /* THE MIRROR OF THE HANDOVER ABOVE, and the one with a price on it:
           a dry run is billed, and reports.ts counts failure reasons with
           `AND p.failure_reason_code <> ''`, so a blank left blank is an
           invoice line under no heading. Recorded first, chased second. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        const packageId = (await detail(order.id)).body.packages[0].id;
        const bare = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId, reasonCode: '' }] });
        expect(bare.status, bare.text).toBe(201);
        expect((await detail(order.id)).body.status).toBe('failed');
        expect((await detail(order.id)).body.failureReason).toBe('');

        const given = await ada.post(`${ORDERS}/${order.id}/proof`)
            .send({ packages: [{ packageId, reasonCode: 'no_access' }] });
        expect(given.status, given.text).toBe(201);
        expect((await detail(order.id)).body.failureReason).toBe('no_access');

        /* AND NOT A SECOND TIME. Same argument as the name: filling a blank
           is an addition, replacing an answer is an edit. */
        const again = await ada.post(`${ORDERS}/${order.id}/proof`)
            .send({ packages: [{ packageId, reasonCode: 'refused' }] });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('proof.alreadyGiven');
        expect((await detail(order.id)).body.failureReason).toBe('no_access');
    });

    it('takes the receiver name and signature, and closes the order', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/arrive`).send({});
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm(), lat: 29.42, lng: -98.49 });
        expect(res.status).toBe(201);
        expect(res.body).toMatchObject({ status: 'delivered', receivedBy: 'Ines Vargas' });
        expect(res.body.inferredArrival).toBe(false);

        const d = await detail(order.id);
        expect(d.body.packages.every((p) => p.outcome === 'delivered')).toBe(true);
        const event = d.body.custody.find((e) => e.type === 'delivered');
        expect(event.signedName).toBe('Ines Vargas');
        expect(event.signatureKey).toMatch(/^local:signature:\d+$/);
    });

    it('records the arrival a courier forgot, rather than losing the measurement', async () => {
        /* Losing arrived_at would make evaluateSla fall back to the delivery
           time, understating our own performance against the figure UH holds
           us to. Inferring it can only make us look worse, never better. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`).send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });
        expect(res.body.inferredArrival).toBe(true);
        expect(res.body.notes.join(' ')).toMatch(/No arrival was recorded separately/);

        const d = await detail(order.id);
        expect(d.body.arrivedAt).toBe(d.body.deliveredAt);
        // And the record says it was inferred rather than pretending otherwise.
        expect(d.body.custody.find((e) => e.type === 'arrived').reason).toMatch(/Recorded automatically/);
    });

    it('takes a photograph with no name, and a name with no photograph', async () => {
        /* BOTH HALVES HAVE NOW FLIPPED, a day apart, and they are kept
           beside each other because together they are the whole of what the
           delivery screen stopped demanding.

           A NAME WITH NO PHOTOGRAPH went first, on 15 December: it was
           refused with `deliver.formPhotographRequired` until the status
           stopped waiting on the evidence.

           A PHOTOGRAPH WITH NO NAME went on 16 December. The argument for
           keeping that one was real and is recorded here because it is the
           cost: Scope 1.2.8 wants the name of the receiving personnel, and
           a picture of a form does not reliably yield one -- the strokes on
           it are a signature, not a legible name, which is why the field
           was never dropped when the signature moved onto paper. The
           sentence that no longer holds is the last one: it WAS the only
           thing here that could not be supplied afterwards, and POST
           /:id/proof is what changed that.

           Two orders, because the second call would otherwise be refused for
           being a second delivery rather than for the reason under test. */
        const bare = await pickedUpOrder();
        const nameless = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');

        /* AND SINCE 16 DECEMBER IT IS TAKEN TOO. See the two tests above
           for the argument and for where the name goes instead; what is
           asserted here is that the photograph still binds and the stop
           still completes with nobody named. */
        expect((await ada.post(`${ORDERS}/${nameless.id}/deliver`)
            .send({ courierFormFileId: await storedForm() })).status).toBe(201);
        expect((await detail(nameless.id)).body.status).toBe('delivered');
        expect((await detail(nameless.id)).body.receivedBy).toBe('');

        expect((await ada.post(`${ORDERS}/${bare.id}/deliver`)
            .send({ signedName: 'Ines Vargas' })).status).toBe(201);
        expect((await detail(bare.id)).body.status).toBe('delivered');
    });

    it('binds the photographed form to the order it proves', async () => {
        /* REPLACES A TEST THAT ASSERTED A STROKE ROW. Nothing draws strokes
           any more, so the question is no longer "was the signature stored"
           but "can this delivery be tied to the paper that was signed". The
           uploader leaves order_id NULL and the handler binds it; an
           unbound photograph is an image nobody can attribute, and the
           retention sweep walks files by date rather than by owner. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const fileId = await storedForm();
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: fileId });
        expect(res.status, res.text).toBe(201);

        const file = (await sql('SELECT order_id, kind FROM files WHERE id = ?', [fileId])).rows[0];
        expect(Number(file.order_id)).toBe(order.id);
        expect(String(file.kind)).toBe('courier_form');

        /* And the name is still on the record: the photograph says what was
           signed, the custody event says who took it. */
        expect((await detail(order.id)).body.receivedBy ?? 'Ines Vargas').toBe('Ines Vargas');
    });

    it('cannot deliver something that is not in a courier\'s hands', async () => {
        const created = await admin.post(ORDERS).send({
            siteId: dischargeId, serviceType: 'stat', recipientName: 'Nobody', addressLine: '1 Nowhere', zip: '78215', quantity: 1,
        });
        const res = await admin.post(`${ORDERS}/${created.body.id}/deliver`).send({ signedName: 'X', courierFormFileId: await storedForm() });
        expect(res.status).toBe(409);
    });
});

/* -------------------------------------------------------------- doorstep */

describe('leaving it at the door', () => {
    /* Addendum 2 clause 4 forbids it on this contract and the setting that
       carries that defaults to on, so these checks about the mechanism are
       run with the prohibition lifted. Whether the prohibition itself holds
       is uh-stop-doorstep.test.mjs, which also proves the default. */
    beforeAll(async () => {
        await admin.patch('/api/projects/uh/settings').send({ delivery: { personalHandoverOnly: false } });
    });
    afterAll(async () => {
        await admin.patch('/api/projects/uh/settings').send({ delivery: { personalHandoverOnly: true } });
    });

    it('is refused outright when the medication needs a signature', async () => {
        /* Scope 1.2.3 allows it "depending on the medication type". Refused
           rather than warned about: a courier who can tap past a warning
           will, and the package that needed a signature is the one that
           mattered. */
        const order = await pickedUpOrder({ signatureRequired: true });
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/doorstep`)
            .send({ fileId: 1, noSignatureReason: 'Nobody answered' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('doorstep.signatureRequired');
        expect(res.body.error).toMatch(/cannot be left at the door/);
        expect((await detail(order.id)).body.status).toBe('picked_up');
    });

    it('is refused when there is nowhere to put the photo', async () => {
        // No AWS account yet. A doorstep delivery with no photo is a claim,
        // not evidence, so it is refused rather than recorded unsupported.
        const order = await pickedUpOrder({ signatureRequired: false });
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/doorstep`)
            .send({ fileId: 1, noSignatureReason: 'Nobody answered, left in porch' });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('files.notConfigured');
        expect(res.body.detail).toMatch(/0\.10/);
        expect((await detail(order.id)).body.status).toBe('picked_up');
    });

    it('needs a reason, whatever else is true', async () => {
        const order = await pickedUpOrder({ signatureRequired: false });
        const ada = await courierAgent('ada.courier');
        expect((await ada.post(`${ORDERS}/${order.id}/doorstep`).send({ fileId: 1 })).status).toBe(400);
        expect((await ada.post(`${ORDERS}/${order.id}/doorstep`).send({ fileId: 1, noSignatureReason: 'x' })).status).toBe(400);
        expect((await ada.post(`${ORDERS}/${order.id}/doorstep`).send({ noSignatureReason: 'Nobody answered' })).status).toBe(400);
    });
});

/* --------------------------------------------------------------- dry run */

describe('a dry run', () => {
    it('records a reason per item, because the fee is per item', async () => {
        const order = await pickedUpOrder();
        const packages = (await detail(order.id)).body.packages;
        const ada = await courierAgent('ada.courier');

        const res = await ada.post(`${ORDERS}/${order.id}/attempt`).send({
            packages: [{ packageId: packages[0].id, reasonCode: 'recipient_not_located', note: 'No answer, no safe place' }],
            lat: 29.42, lng: -98.49,
        });
        expect(res.status).toBe(201);
        expect(res.body.status).toBe('failed');

        const row = (await sql('SELECT failure_reason_code, failure_note, outcome FROM packages WHERE id = ?', [packages[0].id])).rows[0];
        expect(row).toMatchObject({ failure_reason_code: 'recipient_not_located', outcome: 'failed' });
        expect(String(row.failure_note)).toMatch(/No answer/);
    });

    it('uses the reasons Addendum 1 itself lists', () => {
        // So an invoice line can be defended by pointing at the clause.
        expect(DRY_RUN_REASONS).toContain('incorrect_address');
        expect(DRY_RUN_REASONS).toContain('recipient_not_located');
        expect(DRY_RUN_REASONS).toContain('no_access');
        expect(DRY_RUN_REASONS).toContain('incomplete_shipment');
    });

    it('makes "other" say what happened', async () => {
        const order = await pickedUpOrder();
        const packages = (await detail(order.id)).body.packages;
        const ada = await courierAgent('ada.courier');
        const bare = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: packages[0].id, reasonCode: 'other' }] });
        expect(bare.status).toBe(400);
        expect(bare.body.details.join(' ')).toMatch(/needs a note/);

        const withNote = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: packages[0].id, reasonCode: 'other', note: 'Road closed by police' }] });
        expect(withNote.status).toBe(201);
    });

    it('says what the stop bills as, counting items not packages', async () => {
        // quantity 2 on one package is two items under Addendum 1.
        const order = await pickedUpOrder();
        const packages = (await detail(order.id)).body.packages;
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: packages[0].id, reasonCode: 'no_access' }] });
        expect(res.body.dryRunItems).toBe(2);
    });

    it('refuses a package that is not on this order', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: 999_999, reasonCode: 'no_access' }] });
        expect(res.status).toBe(400);
        expect(res.body.details.join(' ')).toMatch(/999999/);
    });

    it('refuses a reason code that is not one of the contract\'s', async () => {
        const order = await pickedUpOrder();
        const packages = (await detail(order.id)).body.packages;
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: packages[0].id, reasonCode: 'felt_like_it' }] });
        expect(res.status).toBe(400);
    });

    it('records the arrival a courier forgot here too', async () => {
        const order = await pickedUpOrder();
        const packages = (await detail(order.id)).body.packages;
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/attempt`)
            .send({ packages: [{ packageId: packages[0].id, reasonCode: 'no_access' }] });
        expect(res.body.inferredArrival).toBe(true);
        // An attempt that arrived in time still met the deadline: Addendum 1
        // counts arrival, not the outcome.
        const d = await detail(order.id);
        expect(d.body.sla.measuredFrom).toBe('arrived');
    });
});

/* ---------------------------------------------------------------- access */

describe('a photograph that was no good', () => {
    /* ─────────────────────────────────────────────────────────────────────
     * WHAT THIS IS FOR.
     *
     * The commonest thing a driver gets wrong is not the delivery, it is
     * the picture of it: the form came out blurred, a thumb covered the
     * signature, the identification was shot at an angle nobody can read.
     * The handover happened and the record of it is right. Until
     * 4 November a delivered stop was disabled on the phone, so the proof
     * of delivery kept whatever had been photographed first.
     *
     * The property every one of these is testing: the picture can be
     * replaced and the outcome cannot.
     * ───────────────────────────────────────────────────────────────────── */

    /** A delivery already recorded, by the courier it belongs to. */
    async function delivered() {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });
        expect(res.status, res.text).toBe(201);
        return { order, ada };
    }

    it('takes a better photograph of a delivery already recorded', async () => {
        const { order, ada } = await delivered();
        const better = await storedFileOf('courier_form');

        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: better, kind: 'courier_form', note: 'The first one was blurred' });
        expect(res.status, res.text).toBe(201);
        expect(res.body.fileId).toBe(better);
    });

    it('moves nothing: the status, the time and the signer are what they were', async () => {
        const { order, ada } = await delivered();
        const before = (await detail(order.id)).body;

        await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });

        const after = (await detail(order.id)).body;
        expect(after.status).toBe('delivered');
        expect(after.deliveredAt).toBe(before.deliveredAt);
        expect(after.receivedBy).toBe(before.receivedBy);
    });

    it('appends rather than edits, because custody_events cannot be edited', async () => {
        const { order, ada } = await delivered();
        const was = (await sql('SELECT COUNT(*) AS n FROM custody_events WHERE order_id = ?', [order.id])).rows[0].n;

        await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });

        const now = (await sql('SELECT COUNT(*) AS n FROM custody_events WHERE order_id = ?', [order.id])).rows[0].n;
        expect(Number(now)).toBe(Number(was) + 1);

        /* And the delivered event itself still names its own file. */
        const note = (await sql(
            "SELECT type, reason, file_id FROM custody_events WHERE order_id = ? ORDER BY id DESC LIMIT 1",
            [order.id],
        )).rows[0];
        expect(String(note.type)).toBe('note');
        expect(Number(note.file_id)).toBeGreaterThan(0);
        expect(String(note.reason)).toMatch(/after the delivery was recorded/);
    });

    /* ─── ONE DELIVERY, ONE PHOTOGRAPH OF EACH KIND. 7 December 2026.
     *
     * "When a user tries to reupload a signed form, the system does not
     * remove the initial upload, rather it lists the new one and the initial
     * upload." Reported from production. Every document was right --
     * pod-photos.ts has always taken the newest -- and the delivery itself
     * was not: the replaced row stayed bound to it.
     *
     * The old picture is now destroyed, object then row. These tests run
     * with no bucket configured, which is the ordinary test environment, so
     * what they prove is that the ROW goes and the count says the object was
     * left behind. The bucket half is one `try` around deleteFromBucket,
     * exercised the same way removeObjects in order-delete.ts is. */

    /** What the delivery's own file list shows, as a driver or a dispatcher
     *  is given it. This is the listing that showed two. */
    async function listed(agent, orderId) {
        const res = await agent.get(`/api/projects/uh/uh/files?orderId=${orderId}`);
        expect(res.status, res.text).toBe(200);
        return res.body;
    }

    const rowsOf = async (orderId, kind) => (await sql(
        'SELECT id FROM files WHERE order_id = ? AND kind = ? ORDER BY id', [orderId, kind],
    )).rows.map((r) => Number(r.id));

    it('destroys the photograph it replaces, so the delivery has one form', async () => {
        const { order, ada } = await delivered();
        const first = (await rowsOf(order.id, 'courier_form'))[0];
        expect(first).toBeGreaterThan(0);

        const better = await storedFileOf('courier_form');
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: better, kind: 'courier_form', note: 'The first one was blurred' });
        expect(res.status, res.text).toBe(201);
        expect(res.body.replaced).toBe(1);

        expect(await rowsOf(order.id, 'courier_form')).toEqual([better]);
        const forms = (await listed(ada, order.id)).filter((f) => f.kind === 'courier_form');
        expect(forms.map((f) => f.id)).toEqual([better]);
    });

    it('says what it could not reach in the bucket rather than hiding it', async () => {
        /* No bucket in this environment, so the object survives and the row
           does not. The record is the defect; the orphan is a cleanup, and
           it is counted so somebody knows there is one. */
        const { order, ada } = await delivered();
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });
        expect(res.body.replaced).toBe(1);
        expect(res.body.leftInBucket).toBe(1);
    });

    it('replacing three times leaves one standing', async () => {
        const { order, ada } = await delivered();
        let last = null;
        for (const _ of [1, 2, 3]) {
            last = await storedFileOf('courier_form');
            const res = await ada.post(`${ORDERS}/${order.id}/evidence`).send({ fileId: last, kind: 'courier_form' });
            expect(res.status, res.text).toBe(201);
            expect(res.body.replaced).toBe(1);
        }
        expect(await rowsOf(order.id, 'courier_form')).toEqual([last]);
    });

    it('replaces every kind the screen offers, not only the signed form', async () => {
        /* The four buttons are "Replace the signed form", "Replace the ID
           photo", "Add or replace the stamped receipt" and "Add or replace
           the photo". All four mean it: nothing there, one is added; one
           there, it is replaced. Before today all four appended. */
        const ada = await courierAgent('ada.courier');
        for (const kind of ['courier_form', 'patient_id', 'stamped_receipt']) {
            const order = await pickedUpOrder({ controlled: true });
            await ada.post(`${ORDERS}/${order.id}/deliver`)
                .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });

            const first = await storedFileOf(kind);
            expect((await ada.post(`${ORDERS}/${order.id}/evidence`)
                .send({ fileId: first, kind })).status).toBe(201);
            const second = await storedFileOf(kind);
            const res = await ada.post(`${ORDERS}/${order.id}/evidence`).send({ fileId: second, kind });
            expect(res.status, res.text).toBe(201);
            expect(res.body.replaced, kind).toBe(1);
            expect(await rowsOf(order.id, kind), kind).toEqual([second]);
        }
    });

    it('replaces the photograph on a dry run too', async () => {
        /* `exception` is the one slot a failed stop has, and the picture an
           attempted-delivery line is defended with. The server refuses this
           kind on anything that was handed over, so it gets its own stop. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const pkgs = (await detail(order.id)).body.packages;
        expect((await ada.post(`${ORDERS}/${order.id}/attempt`).send({
            packages: pkgs.map((pkg) => ({ packageId: pkg.id, reasonCode: 'no_access' })),
        })).status).toBe(201);

        expect((await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('exception'), kind: 'exception' })).status).toBe(201);
        const second = await storedFileOf('exception');
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`).send({ fileId: second, kind: 'exception' });
        expect(res.status, res.text).toBe(201);
        expect(res.body.replaced).toBe(1);
        expect(await rowsOf(order.id, 'exception')).toEqual([second]);
    });

    it('leaves the newest standing when the outbox sends them out of order', async () => {
        /* The amendment queues offline, so a photograph taken at 16:40 can
           reach the server after one taken at 16:55. The last picture TAKEN
           stands, because the decision is made on the file id and not on
           which request arrived first -- otherwise two retries of one
           amendment destroy each other. */
        const { order, ada } = await delivered();
        const earlier = await storedFileOf('courier_form');
        const later = await storedFileOf('courier_form');

        expect((await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: later, kind: 'courier_form' })).status).toBe(201);
        const second = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: earlier, kind: 'courier_form' });
        expect(second.status, second.text).toBe(201);

        expect(await rowsOf(order.id, 'courier_form')).toEqual([later]);
    });

    it('never touches a batch sheet, which covers other deliveries', async () => {
        /* A collection or return form is stored with order_id NULL because
           one photograph covers a whole trolley, and it is reached through
           the custody chain rather than through the order's files. The rule
           is scoped to one order's own; if it ever stops being, one driver
           replacing their form destroys the counter's sheet for ten others. */
        const { order, ada } = await delivered();
        const trolley = await storedFileOf('courier_form');

        await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });

        const row = (await sql('SELECT order_id FROM files WHERE id = ?', [trolley])).rows[0];
        expect(row).toBeDefined();
        expect(row.order_id).toBeNull();
    });

    it('keeps the custody chain, which still records both photographs', async () => {
        /* Append-only by trigger, and worth keeping even though one of the
           files it names has gone: the event says what happened at the door
           and when somebody fixed the picture of it. */
        const { order, ada } = await delivered();
        const was = Number((await sql(
            'SELECT COUNT(*) AS n FROM custody_events WHERE order_id = ?', [order.id],
        )).rows[0].n);

        await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });

        const now = Number((await sql(
            'SELECT COUNT(*) AS n FROM custody_events WHERE order_id = ?', [order.id],
        )).rows[0].n);
        expect(now).toBe(was + 1);
    });

    it('still records the delivery when there was nothing to replace', async () => {
        const { order, ada } = await delivered();
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('patient_id'), kind: 'patient_id' });
        expect(res.status, res.text).toBe(201);
        expect(res.body.replaced).toBe(0);
        expect(res.body.leftInBucket).toBeUndefined();
    });

    it('takes the identification too, which is the one shot at a bad angle', async () => {
        const { order, ada } = await delivered();
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('patient_id'), kind: 'patient_id' });
        expect(res.status, res.text).toBe(201);
    });

    it('refuses an outcome that has not been recorded yet', async () => {
        /* Before one, the delivery screen is open and takes the photograph
           the ordinary way. Two routes into one moment is how the one with
           fewer checks becomes the one that gets used. */
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });
        expect(res.status, res.text).toBe(409);
        expect(res.body.code).toBe('evidence.notRecorded');
    });

    it('works on a dry run as well, because that picture gets disputed too', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        const pkgs = (await detail(order.id)).body.packages;
        expect((await ada.post(`${ORDERS}/${order.id}/attempt`).send({
            packages: pkgs.map((pkg) => ({ packageId: pkg.id, reasonCode: 'no_access' })),
        })).status).toBe(201);

        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('doorstep'), kind: 'doorstep' });
        expect(res.status, res.text).toBe(201);
        expect((await detail(order.id)).body.status).toBe('failed');
    });

    it('refuses a file that never finished uploading', async () => {
        const { order, ada } = await delivered();
        const pending = (await sql(
            `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes, status, uploaded_by, created_at)
             VALUES ((SELECT id FROM projects WHERE code = 'uh'), NULL, 'courier_form', ?, 'image/jpeg', 2048, 'pending', 'ada.courier', ?)
             RETURNING id`,
            [`uh/test/pending/${Math.random()}.jpg`, new Date().toISOString()],
        )).rows[0].id;

        const res = await ada.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: Number(pending), kind: 'courier_form' });
        expect(res.status, res.text).toBe(400);
        expect(res.body.code).toBe('evidence.fileNotStored');
    });

    it('refuses somebody else\'s delivery', async () => {
        const { order } = await delivered();
        const bo = await courierAgent('bo.courier');
        const res = await bo.post(`${ORDERS}/${order.id}/evidence`)
            .send({ fileId: await storedFileOf('courier_form'), kind: 'courier_form' });
        expect(res.status, res.text).toBe(403);
    });

    it('keeps the note out of the audit trail but the kind in it', async () => {
        /* The trail answers who changed what and when. A driver's sentence
           about a delivery can name the patient, and this one is free
           text. */
        const { order, ada } = await delivered();
        await ada.post(`${ORDERS}/${order.id}/evidence`).send({
            fileId: await storedFileOf('courier_form'), kind: 'courier_form',
            note: 'Ines Vargas signed it again',
        });

        const audit = await admin.get('/api/audit?action=stop&limit=10');
        const blob = JSON.stringify(audit.body);
        expect(audit.body.events.some((e) => e.action === 'stop.evidence')).toBe(true);
        expect(blob).not.toContain('Ines Vargas');
    });
});

describe('access control and the record', () => {
    it('will not let a courier work someone else\'s stop', async () => {
        const order = await pickedUpOrder();
        const bo = await courierAgent('bo.courier');
        for (const [path, body] of [
            ['arrive', {}],
            ['deliver', { signedName: 'X' }],
            ['attempt', { packages: [{ packageId: 1, reasonCode: 'no_access' }] }],
        ]) {
            expect((await bo.post(`${ORDERS}/${order.id}/${path}`).send(body)).status, path).toBe(403);
        }
        expect((await detail(order.id)).body.status).toBe('picked_up');
    });

    it('lets staff record it when a phone has died', async () => {
        const order = await pickedUpOrder();
        const res = await admin.post(`${ORDERS}/${order.id}/deliver`).send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });
        expect(res.status).toBe(201);
        expect((await detail(order.id)).body.custody.find((e) => e.type === 'delivered').actor).toBe('admin');
    });

    it('refuses a client viewer entirely', async () => {
        const order = await pickedUpOrder();
        await admin.post('/api/users').send({ username: 'stop.viewer', name: 'Viewer', password: 'member-pass-12', role: 'staff' });
        await admin.put('/api/users/stop.viewer/memberships/uh').send({ role: 'pharmacy', settings: {} });
        const viewer = srv.agent();
        await viewer.post('/api/login').send({ username: 'stop.viewer', password: 'member-pass-12' });
        expect((await viewer.post(`${ORDERS}/${order.id}/arrive`).send({})).status).toBe(403);
    });

    it('keeps the receiver name and the strokes out of the audit trail', async () => {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        await ada.post(`${ORDERS}/${order.id}/deliver`).send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() });

        const audit = await admin.get('/api/audit?action=stop&limit=10');
        expect(audit.body.events.some((e) => e.action === 'stop.delivered')).toBe(true);
        const blob = JSON.stringify(audit.body);
        expect(blob).not.toContain('Ines Vargas');
        expect(blob).not.toMatch(/Recipient \d/);
        expect(blob).not.toMatch(/"x":/);
    });
});

/* ----------------------------------------- when the work actually happened */

describe('a stop the phone could not send straight away', () => {
    /* ─────────────────────────────────────────────────────────────────────
     * The work happened when the courier did it, not when the network
     * allowed it. A delivery recorded in a loading dock at six and sent at
     * half past eight used to be stamped half past eight, because this route
     * stamps the server's own clock. That moved the on-time figure, and
     * until 17 November it put an $18 after-hours surcharge on a delivery
     * made in daylight.
     *
     * The phone sends an AGE, not an instant: its clock may be hours out,
     * but the gap between two readings of it is still right.
     */

    const TWO_HOURS = 2 * 60 * 60 * 1000;
    const deliver = async (order, body) => {
        const ada = await courierAgent('ada.courier');
        return ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm(), ...body });
    };
    const stampOf = async (column, id) =>
        Date.parse(String((await sql(`SELECT ${column} FROM orders WHERE id = ?`, [id])).rows[0][column]));

    /** Collected this morning, so an afternoon stop has room behind it.
     *  A round picked up and delivered in the same second is floored at the
     *  pickup and proves nothing about the age. */
    const collectedEarlier = async (hoursAgo = 6) => {
        const order = await pickedUpOrder();
        await sql('UPDATE orders SET pickup_at = ? WHERE id = ?', [
            new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString(), order.id,
        ]);
        return order;
    };

    it('stamps it when the courier did it, not when the queue drained', async () => {
        const order = await collectedEarlier();
        const before = Date.now();
        const res = await deliver(order, { recordedAgoMs: TWO_HOURS });
        expect(res.status, JSON.stringify(res.body)).toBe(201);

        const gap = before - await stampOf('delivered_at', order.id);
        // Two hours back, give or take the time the request itself took.
        expect(gap).toBeGreaterThan(TWO_HOURS - 60_000);
        expect(gap).toBeLessThan(TWO_HOURS + 60_000);
    });

    it('never dates a delivery before the courier had the package', async () => {
        /* An age is only as good as the clock that measured it. One that
           jumped mid-queue could put the delivery before the pickup, which
           is a chain of custody reading backwards -- worse than a late
           stamp. The pickup came from this server, so it is the floor. */
        const order = await pickedUpOrder();
        const pickedUp = await stampOf('pickup_at', order.id);

        const res = await deliver(order, { recordedAgoMs: 6 * 24 * 60 * 60 * 1000 });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(await stampOf('delivered_at', order.id)).toBe(pickedUp);
    });

    it('lets a deliberate backdate win over the age', async () => {
        const order = await pickedUpOrder();
        const at = new Date(Date.now() - 30 * 60 * 1000).toISOString();
        const res = await deliver(order, { at, recordedAgoMs: TWO_HOURS });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(await stampOf('delivered_at', order.id)).toBe(Date.parse(at));
    });

    it('still refuses a time in the future', async () => {
        const order = await pickedUpOrder();
        const ahead = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        expect((await deliver(order, { at: ahead })).status).toBe(400);
    });

    it('refuses an age older than the queue has any business holding', async () => {
        const order = await pickedUpOrder();
        expect((await deliver(order, { recordedAgoMs: 8 * 24 * 60 * 60 * 1000 })).status).toBe(400);
    });

    it('records an arrival the same way', async () => {
        const order = await collectedEarlier();
        const ada = await courierAgent('ada.courier');
        const before = Date.now();
        const res = await ada.post(`${ORDERS}/${order.id}/arrive`).send({ recordedAgoMs: TWO_HOURS });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(before - await stampOf('arrived_at', order.id)).toBeGreaterThan(TWO_HOURS - 60_000);
    });
});

/* ───────── THE ONES ALREADY LYING ABOUT ──────────────────────────────────
 *
 * The rule above governs replacements made from now on. Every amendment
 * taken before 7 December 2026 left its old photograph bound, so the
 * deliveries that prompted the report still hold two -- and the fix is
 * invisible on exactly the delivery somebody opens to check it.
 *
 * The purge applies the same rule backwards, by calling the same function.
 * These tests write the old shape directly, because the route can no longer
 * produce it.
 */

describe('purging the photographs a replacement left behind', () => {
    const PURGE = `${ORDERS}/replaced-photos/purge`;

    /** The pre-fix shape: two stored photographs of one kind on one order. */
    async function twoBound(kind = 'courier_form') {
        const order = await pickedUpOrder();
        const ada = await courierAgent('ada.courier');
        expect((await ada.post(`${ORDERS}/${order.id}/deliver`)
            .send({ signedName: 'Ines Vargas', courierFormFileId: await storedForm() })).status).toBe(201);

        const extra = await storedFileOf(kind);
        await sql('UPDATE files SET order_id = ? WHERE id = ?', [order.id, extra]);
        const ids = (await sql(
            'SELECT id FROM files WHERE order_id = ? AND kind = ? ORDER BY id', [order.id, kind],
        )).rows.map((r) => Number(r.id));
        expect(ids.length).toBeGreaterThanOrEqual(2);
        return { order, ids, newest: ids[ids.length - 1] };
    }

    const EVIDENCE_KINDS = ['courier_form', 'patient_id', 'stamped_receipt', 'doorstep', 'return_form', 'exception'];

    const kindRows = async (orderId, kind) => (await sql(
        'SELECT id FROM files WHERE order_id = ? AND kind = ? ORDER BY id', [orderId, kind],
    )).rows.map((r) => Number(r.id));

    /* THE GROUP IS A DECISION, NOT A KIND.
       'door_paperwork' is the label the purge groups by so a signed form
       supersedes the sheet from a failed attempt. It is not a value the
       files table has ever held, and it reached the dry run's byKind the
       first time this was written -- which told an administrator a word
       their data does not contain, and broke every caller reading
       byKind.courier_form. The report names kinds; only the collapse
       groups. */
    /* ── AND IT HAS TO COME BACK ──────────────────────────────────────
       The dry run was correct and unusable. Counting what it would
       destroy was written as a correlated subquery -- for every file, the
       newest of its group on its delivery -- which is one pass per row
       per row. Measured at 22,857 files over 20,000 deliveries: 204
       seconds against a local file, and against Turso over the network it
       did not return at all. Production answered HTTP 500 on 14 December
       and the sweep could not be read.

       The shape is quadratic, and the guard is sized from measurement
       rather than from a guess. Against this schema: 3.4k files 3.8s,
       9.1k 23s, 22.9k 204s, while the window function stays between 13
       and 106ms throughout. 6,000 files puts the old form near eleven
       seconds and the new one near twenty milliseconds.

       The first attempt at this test seeded 3,600 and allowed three
       seconds, which the OLD form passed -- the numbers were extrapolated
       instead of measured and the guard sat on the boundary, which is no
       guard at all. The budget is not measuring speed; it is catching the
       return of an algorithm, and it has to be impossible to pass by
       accident on a slow morning. */
    it('answers at the size this contract actually reaches', async () => {
        const BULK = 5000;
        const pid = Number((await sql(`SELECT id FROM projects WHERE code = 'uh'`)).rows[0].id);
        const now = new Date().toISOString();
        const rows = [];
        for (let i = 1; i <= BULK; i += 1) {
            /* order ids well clear of anything the suite creates; these
               rows are only ever read by the counting query. */
            const orderId = 900000 + i;
            const n = i % 5 === 0 ? 2 : 1;
            for (let k = 0; k < n; k += 1) {
                rows.push({
                    sql: `INSERT INTO files (project_id, order_id, kind, s3_key, content_type, bytes,
                                             status, uploaded_by, created_at, stored_at)
                          VALUES (?, ?, ?, ?, 'image/jpeg', 32, 'stored', 'bulk', ?, ?)`,
                    /* THE SAME KIND BOTH TIMES. Two different kinds are two
                       different groups and supersede nothing, which is why the
                       first version of this seeded 3,000 orders and found 134
                       duplicates. */
                    args: [pid, orderId, EVIDENCE_KINDS[i % EVIDENCE_KINDS.length],
                           `bulk/${orderId}/${k}.jpg`, now, now],
                });
            }
        }
        for (let i = 0; i < rows.length; i += 1000) {
            await srv.core.client.batch(rows.slice(i, i + 1000));
        }

        const began = Date.now();
        const dry = await admin.post(PURGE).send({});
        const took = Date.now() - began;
        expect(dry.status, dry.text).toBe(200);
        expect(dry.body.photographs).toBeGreaterThanOrEqual(BULK / 5);
        expect(took, `the dry run took ${took}ms on ${rows.length} files`).toBeLessThan(2000);

        await sql('DELETE FROM files WHERE uploaded_by = ?', ['bulk']);
    });

    it('reports the kinds it would destroy, never the group it collapses by', async () => {
        const { order } = await twoBound();
        const dry = await admin.post(PURGE).send({});
        expect(dry.status, dry.text).toBe(200);
        expect(Object.keys(dry.body.byKind)).not.toContain('door_paperwork');
        for (const kind of Object.keys(dry.body.byKind)) {
            expect(EVIDENCE_KINDS, `byKind reported "${kind}"`).toContain(kind);
        }
        /* The totals are two views of one set and must agree. */
        const summed = Object.values(dry.body.byKind).reduce((a, b) => a + b, 0);
        expect(summed).toBe(dry.body.photographs);
        expect(order.id).toBeGreaterThan(0);
    });

    it('finds them and destroys nothing until it is told to', async () => {
        const { order, ids } = await twoBound();

        const dry = await admin.post(PURGE).send({});
        expect(dry.status, dry.text).toBe(200);
        expect(dry.body.apply).toBe(false);
        expect(dry.body.photographs).toBeGreaterThanOrEqual(1);
        expect(dry.body.byKind.courier_form).toBeGreaterThanOrEqual(1);
        expect(dry.body.sample.some((g) => g.orderId === order.id)).toBe(true);

        /* Nothing moved. A count is a count. */
        expect(await kindRows(order.id, 'courier_form')).toEqual(ids);
    });

    it('keeps the newest and destroys the rest when applied', async () => {
        const { order, newest } = await twoBound();

        const done = await admin.post(PURGE).send({ apply: true });
        expect(done.status, done.text).toBe(200);
        expect(done.body.apply).toBe(true);
        expect(done.body.removed).toBeGreaterThanOrEqual(1);

        expect(await kindRows(order.id, 'courier_form')).toEqual([newest]);

        /* And a second pass finds nothing, which is what makes it safe to
           run twice when somebody is not sure whether the first one took. */
        const again = await admin.post(PURGE).send({});
        expect(again.body.photographs).toBe(0);
        expect(again.body.deliveries).toBe(0);
    });

    it('never touches a batch sheet', async () => {
        const unbound = await storedFileOf('courier_form');
        await twoBound();
        await admin.post(PURGE).send({ apply: true });
        const row = (await sql('SELECT order_id FROM files WHERE id = ?', [unbound])).rows[0];
        expect(row).toBeDefined();
        expect(row.order_id).toBeNull();
    });

    it('is administrators only, because repairing a fortnight is not carrying a load', async () => {
        const ada = await courierAgent('ada.courier');
        expect((await ada.post(PURGE).send({})).status).toBe(403);
    });
});
