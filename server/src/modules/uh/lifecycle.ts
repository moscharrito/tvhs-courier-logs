/* What may happen to an order, and what it means when it does.
 *
 * One table of transitions, one function that applies an event. Every path
 * that moves an order goes through here: the dispatch board, the courier app,
 * the import, and any future automation. A status that can be set from four
 * places is a status nobody can reason about, and this one decides whether a
 * delivery is billable and whether the 85 percent completion figure is true.
 *
 * Contract shape:
 *
 *   Arrival is a timestamp, not an outcome. Addendum 1 counts an on-time
 *   arrival as a success even when nobody answers the door, so `arrived`
 *   records a time and leaves the status alone; the outcome follows.
 *
 *   Proof of delivery needs the printed name and signature of the authorised
 *   sending AND receiving personnel (Scope 1.2.8), so a signature is captured
 *   at pickup as well as at delivery, not only at the door.
 *
 *   An undelivered package must go back to the pharmacy of origin, or to the
 *   Discharge Pharmacy after hours (Scope 1.2.9). That return is a custody
 *   fact, not a delivery outcome: a dry run stays failed and is billed as a
 *   dry run whether or not the package has made it back yet. So `returned`
 *   records a time and does not change the status, and "still in a van"
 *   is `status = failed AND returned_at IS NULL`.
 *
 *   Once a courier has custody the order cannot be cancelled. Something
 *   physical is in a vehicle and has to be delivered, failed, or returned.
 */

import type { ServiceType } from './import-parse';
import { dueTimesFor, type ProjectSettings } from '../../core/projects/settings';

export const ORDER_STATUSES = ['pending', 'ready', 'assigned', 'picked_up', 'delivered', 'failed', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CUSTODY_EVENT_TYPES = [
    'created', 'released', 'assigned', 'unassigned', 'picked_up',
    'arrived', 'delivered', 'attempted', 'returned', 'cancelled', 'note',
] as const;
export type CustodyEventType = (typeof CUSTODY_EVENT_TYPES)[number];

export type PackageOutcome = 'pending' | 'delivered' | 'failed';

/**
 * Project roles allowed to record each event.
 *
 * `ops_manager` AND `dispatcher` NEVER EXISTED. PROJECT_ROLES, in
 * db/schema/core.ts, is admin, lead, courier, pharmacy and finance. The two
 * names here were invented when this file was written and nothing ever
 * created a user with either, so these lists meant ['admin'] and
 * ['admin','courier'] -- and `lead`, the dispatch role, matched nothing.
 *
 * WHAT THAT COST. availableEvents() builds the `allowed` array the board and
 * the run screens use to decide which actions to offer. For a lead it came
 * back EMPTY on every order in every status, so dispatch was shown no
 * lifecycle action anywhere, and the generic events route answered 403 with
 * a message naming two roles nobody can hold.
 *
 * The routes never agreed with this. `dispatch` is requireProjectRole(
 * 'admin','lead') and `operate` is ('admin','lead','courier'): every door a
 * lead walks through already admitted them. So naming `lead` here grants
 * nothing new -- it stops this file disagreeing with the four it guards.
 *
 * Found on 10 December 2026, from a failed delivery whose driver returned,
 * handed the medication over, and photographed the signed form, while the
 * stop stayed failed. The transition existed. Dispatch simply had no way to
 * reach it.
 */
const STAFF = ['admin', 'lead'] as const;
const COURIER_AND_STAFF = ['admin', 'lead', 'courier'] as const;

export interface EventRule {
    /** Statuses the order may be in for this event to be legal. */
    from: readonly OrderStatus[];
    /** Status afterwards. null means the status does not move. */
    to: OrderStatus | null;
    roles: readonly string[];
    /** Fields the caller must supply. */
    requires: readonly string[];
    /** What a person should understand this event to mean. */
    describes: string;
}

export const EVENT_RULES: Record<CustodyEventType, EventRule> = {
    created: {
        from: [], to: null, roles: STAFF, requires: [],
        describes: 'The order entered the system, from an imported list or by hand.',
    },
    released: {
        from: ['pending'], to: 'ready', roles: STAFF, requires: [],
        describes: 'Released to the dispatch board.',
    },
    assigned: {
        // Reassignment is legal: a courier calls in sick mid-shift.
        from: ['ready', 'assigned'], to: 'assigned', roles: STAFF, requires: ['courierUsername'],
        describes: 'Given to a courier.',
    },
    unassigned: {
        /* ───────── FROM A FINISHED STOP TOO, FROM 2 DECEMBER 2026.
         *
         * A driver recorded a failure, or a delivery, and dispatch needs
         * the stop to go back out with somebody else. Until now there was
         * no way to say that: this event reached only an `assigned` order,
         * `delivered` and `failed` are terminal, and no route anywhere
         * edits an order. The only door left open was CREATING A SECOND
         * ORDER for the same stop, which is how one delivery became three
         * on 18 November and what scripts/duplicate-deliveries.mjs was
         * written to go and find afterwards.
         *
         * So this is the door that should have been there. One order goes
         * back to the pool and is given to another driver; no second row,
         * no second invoice line, no second pay line.
         *
         * THE FIRST DRIVER IS NOT PAID FOR IT, at the owner's direction on
         * 2 December 2026, and that is the behaviour rather than an
         * oversight. driver-pay.ts attributes a stop to the order's
         * CURRENT `assigned_to_username`, and the clearing below empties
         * it -- so pulling a stop back takes the dry run or the delivery
         * off the driver who recorded it, and whoever completes it is paid
         * instead. Asked about explicitly before it was built, because it
         * is somebody's wages and not a detail.
         *
         * DELIVERED IS INCLUDED DELIBERATELY. A delivery pulled back for
         * an administrative reason stops being billable too -- pricing
         * reads the status and a `ready` order is provisional -- which is
         * the point of doing it, and is why the reason is demanded below.
         *
         * FROM `picked_up` TOO, from 18 December 2026 -- and the paragraph
         * this replaces is worth keeping in view, because it was wrong for
         * a reason that is easy to repeat. It said: not from picked_up,
         * that is the one state where the medication is in a van. True on
         * the day it was written, 2 December. But since 3 NOVEMBER the
         * server has written `picked_up` ITSELF the moment a courier first
         * acts on a delivery (order-events.ts): drivers do not record a
         * collection at all. So `picked_up` stopped meaning "the package is
         * in the van" a month before that sentence was written, and came
         * to mean "a driver has opened this stop" -- which is nearly every
         * assigned stop on the board by mid-morning.
         *
         * The effect was that the one button dispatch has for a driver who
         * goes off shift mid-run answered, for almost every card, "Cannot
         * record unassigned while the order is picked_up". The screen said
         * Assigned; the row said picked_up; the rule read the row. Reported
         * three times on 18 December before the cause was seen.
         *
         * THE PHYSICAL CONCERN IS REAL AND IS NOT THE RULE'S TO ENFORCE.
         * Whether the medication is at the counter or in a van is something
         * the person pressing the button knows and the database does not.
         * The pull-back clears the pickup columns (below) so the row is
         * true again -- "nobody has collected this" -- and the next driver
         * collects it from wherever it actually is. The custody chain keeps
         * the first pickup; nothing is lost.
         *
         * NO REASON IS DEMANDED HERE. That rule (further down) protects a
         * driver's PAY and an invoice line, and both attach to a finished
         * stop. A stop in progress has neither.
         *
         * ROLES SPELLED OUT RATHER THAN `STAFF`. That constant still reads
         * ['admin', 'ops_manager', 'dispatcher'] and both of those last
         * two were consolidated out of existence in ticket 5.12 -- the
         * role that replaced them, `lead`, was never added, so every rule
         * carrying STAFF is admin-only in practice. Dispatch reaches
         * assign and unassign through runs.ts, which gates on the route
         * and never consults this list, which is why nobody noticed. This
         * one event is named correctly here; the constant is still wrong
         * and is not this change's to quietly widen. */
        from: ['assigned', 'picked_up', 'failed', 'delivered'], to: 'ready',
        roles: ['admin', 'lead'], requires: [],
        describes: 'Taken back off a courier and returned to the pool.',
    },
    picked_up: {
        /* NO LONGER REQUIRES A NAME, and that is a contract change rather
         * than a loosened validation. Scope 1.2.8 has the sending personnel
         * sign at the counter, and this rule enforced it. From 3 November
         * drivers do not record a collection at all -- the server writes
         * this event when dispatch assigns the delivery, and there is
         * nobody at a counter to sign it.
         *
         * NOTHING DEMANDS ONE ANY MORE. modules/uh/pickup.ts had its
         * own `signedName: z.string().trim().min(1)`, so a human collection
         * recorded through that route is unchanged and still carries the
         * name of whoever handed the packages over. What this rule stops
         * doing is forbidding the automatic one. */
        from: ['assigned'], to: 'picked_up', roles: COURIER_AND_STAFF, requires: [],
        describes: 'The courier took custody at the pharmacy.',
    },
    arrived: {
        // Deliberately no status change. See the header comment.
        from: ['picked_up'], to: null, roles: COURIER_AND_STAFF, requires: [],
        describes: 'The courier reached the delivery location.',
    },
    delivered: {
        /* ─────────── FROM 'failed' TOO, FROM 19 NOVEMBER 2026.
         *
         * THE DAY THIS WAS WRONG. A driver recorded a dry run at a door at
         * 2:41pm. The patient rang the pharmacy back, the driver returned at
         * 3:30 and handed the medication over. What the system produced was
         * THREE deliveries for one package: the original, still failed, and
         * two complete duplicates -- same patient, same address, same
         * courier, both marked delivered, both billable, both payable.
         *
         * The duplicates came from `redeliver` creating a NEW order every
         * time it was called, and a partial unique index that was supposed
         * to stop a second one but excluded delivered rows from its
         * predicate -- so the moment the first reattempt completed, a second
         * became legal. Those are fixed where they live. This is the reason
         * either of them could happen at all: `delivered` was reachable
         * only from `picked_up`, so a driver standing at a door they had
         * already written off had no way to record the delivery they had
         * just made, and everything built to work around that invented a
         * second delivery to hang it on.
         *
         * SO THE SAME DELIVERY ENDS AS WHAT IT ACTUALLY WAS. One order, one
         * patient, one package, one invoice line -- and a custody chain that
         * still carries the attempt, because it is append-only and the dry
         * run genuinely happened. Nothing is rewritten: `attempted` stays on
         * the record with its reason and its time, and the row above it says
         * the driver went back.
         *
         * WHAT THIS MOVES, SAID PLAINLY: an order that failed and was then
         * delivered now bills as one delivery rather than as a dry run plus
         * a delivery, because there is one order where there were two. That
         * is the reading that cannot over-bill University Health, which is
         * the same choice modules/uh/pricing.ts makes everywhere else it is
         * asked an unsettled question. Open item 10 is still open.
         *
         * NOT AFTER A RETURN. `returned` means the packages are back at a
         * pharmacy counter; a driver who has handed them back cannot then
         * hand them to a patient, and a system that lets them record it is
         * offering to write down something that did not happen. Enforced in
         * applyEvent rather than here, because `returned` does not move the
         * status and so cannot be expressed as a `from`. */
        /* NO LONGER REQUIRES A NAME, 16 December 2026, and like `picked_up`
         * above this is a contract change and not a loosened validation.
         *
         * Scope 1.2.8 wants the printed name of the receiving personnel on
         * the proof of delivery, and this rule is where that was enforced.
         * It is given up for the same reason the photograph was on 15
         * December: the medication is over the threshold the moment the
         * driver says it is, and a record that refuses to say so is not
         * protecting the name, it is losing the delivery. A stop whose
         * status waits on typing is a stop that gets recorded later from
         * memory, or not at all.
         *
         * WHAT REPLACES IT IS A CHASE, NOT A GATE. The handover is recorded
         * on the tap with `signed_name` empty, and the screen then asks for
         * the name and will not stop asking while it is missing. See
         * POST /:id/proof in stop.ts, which is where the name arrives and
         * where the Medicare signer check now runs -- that check reads
         * signedName, so moving the name later moves the check with it.
         *
         * AN EMPTY NAME IS VISIBLE, not silent. uh/pod.ts prints what it
         * has, so a proof of delivery with nobody's name on it says so.
         * That is the cost, stated: it is a document that looks like proof
         * and carries less than it did. */
        from: ['picked_up', 'failed'], to: 'delivered', roles: COURIER_AND_STAFF, requires: [],
        describes: 'Handed over and signed for.',
    },
    attempted: {
        /* `failed` IS HERE FOR THE SECOND DRY RUN, 15 December 2026.
         *
         * A courier who writes a stop off, is sent back by `redeliver`, and
         * fails AGAIN could not record it: the order was already `failed`,
         * which is this rule's own `to`, so the duplicate guard below
         * answered `transition.alreadyDone`. The second trip went unrecorded
         * and the photograph taken at the second door had nowhere to go --
         * which is how it was found, as "the reattempt does not replace the
         * first upload". It never replaced anything because it never
         * happened.
         *
         * The precedent is `delivered`, three rules up, which gained
         * `failed` on 19 November for the same reason: a driver standing at
         * a door they had already written off had no way to record what
         * they had just done.
         *
         * BILLING IS UNTOUCHED, which is what made this safe to do rather
         * than a question for the client. invoices.ts bills from the
         * ORDER -- `o.status IN ('delivered','failed')` -- and counts failed
         * PACKAGES once per order. Two attempted events on one order is one
         * dry run fee, exactly as one event was. Nothing counts attempted
         * events anywhere else; the only reader is the custody chain on the
         * client portal, which is the one place a second row belongs.
         *
         * A DUPLICATE TAP IS STILL REFUSED. See the `settled` guard: this
         * opens on a reopen, not on the status. */
        /* AND NO LONGER REQUIRES A REASON, for the mirror of the argument
         * on `delivered` above. The dry run is recorded on the tap and the
         * reason follows through POST /:id/proof.
         *
         * THIS ONE HAS A PRICE THE OTHER DOES NOT, and it is written here
         * so nobody has to rediscover it: a dry run is BILLED, and
         * reports.ts builds University Health's failure-reason breakdown
         * with `AND p.failure_reason_code <> ''`. A stop recorded on the
         * tap whose reason is never filled in still counts as failed and
         * still bills, and is absent from every row of that table. It is
         * an invoice line with no category behind it.
         *
         * Accepted on 16 December on the understanding that the screen
         * chases it. If those stops start accumulating, the fix is the
         * chase, not putting this gate back: the gate never produced a
         * reason, it produced an unrecorded stop. */
        from: ['picked_up', 'failed'], to: 'failed', roles: COURIER_AND_STAFF, requires: [],
        describes: 'Attempted but not completed. Bills as a dry run, per item.',
    },
    returned: {
        // Also no status change: the delivery still failed.
        //
        // A name is required. Handing medication back over a counter is a
        // custody handover like any other, and Scope 1.2.8 asks who took it;
        // a return with nobody's name on it says only that the package left
        // the van.
        from: ['failed'], to: null, roles: COURIER_AND_STAFF, requires: ['signedName'],
        describes: 'Undelivered packages are back at the pharmacy of origin or the Discharge Pharmacy.',
    },
    cancelled: {
        from: ['pending', 'ready', 'assigned'], to: 'cancelled', roles: STAFF, requires: ['reason'],
        describes: 'Called off before a courier took custody.',
    },
    note: {
        from: [...ORDER_STATUSES], to: null, roles: COURIER_AND_STAFF, requires: ['reason'],
        describes: 'A remark on the record. Changes nothing.',
    },
};

export const TERMINAL_STATUSES: readonly OrderStatus[] = ['delivered', 'cancelled'];

/**
 * HOW A REOPENED STOP IS RECOGNISED, and it is a prose match, which wants
 * defending.
 *
 * `redeliver` records no status change -- the order stays failed until an
 * outcome is recorded -- so the only trace it leaves in custody_events is a
 * `note` whose reason begins with this. There is no column and no event type
 * for "the driver went back", and inventing one would mean a migration, a
 * new member of CUSTODY_EVENT_TYPES and a change to every reader that
 * filters on it.
 *
 * So the prefix is the marker, and it lives HERE rather than being spelled
 * out at both ends: reattempt.ts writes it, order-events.ts reads it back,
 * and a constant is the only thing that stops those two drifting apart in a
 * way that would fail silently -- a reader looking for a sentence nobody
 * writes any more simply never finds a reopen, and the driver is told their
 * second attempt is a duplicate.
 */
export const REOPENED_NOTE_PREFIX = 'Back at the door.';

/**
 * HOW A DELIVERY CANCELLED BY A LIST WITHDRAWAL IS RECOGNISED -- the same
 * device as REOPENED_NOTE_PREFIX, for the same reason. From 20 December 2026
 * a list drivers have worked is no longer deleted: it is withdrawn, its
 * undriven deliveries cancelled with this at the front of the reason, and
 * the driven ones left exactly as they were. Restoring the list looks for
 * this prefix in `failure_reason` to know which cancellations were its own
 * and may be undone; a delivery somebody cancelled by hand on the same list
 * does not carry it and stays cancelled.
 */
export const WITHDRAWN_REASON_PREFIX = 'Taken off with its list.';

export interface EventInput {
    type: CustodyEventType;
    at: Date;
    courierUsername?: string | undefined;
    /** Printed name of the person who signed, at pickup or at the door. */
    signedName?: string | undefined;
    /** Key of the stored signature image. Ticket 1.8 fills this in. */
    signatureKey?: string | undefined;
    /** The second party on a controlled-substance handover (ticket 7.13).
     *  signedName is whoever RECEIVED custody; this is whoever gave it up,
     *  which is the courier at both the counter and the door. */
    countersignedName?: string | undefined;
    countersignatureKey?: string | undefined;
    /** The photo that supports this event, such as a doorstep delivery.
     *  Carried on the event rather than attached afterwards: custody_events
     *  is append-only, so there is no afterwards. */
    fileId?: number | undefined;
    reason?: string | undefined;
    /** What was tried before giving up, on an `attempted` event. Addendum 2
     *  clause 5 requires contact efforts before a dry run may be billed. */
    contactEfforts?: readonly string[] | undefined;
    /** Minutes waited at the door, or -1 where the app did not ask. */
    waitedMinutes?: number | undefined;
    /** Which site took the packages back. Set on a `returned` event only. */
    returnedToSiteId?: number | undefined;
    lat?: number | undefined;
    lng?: number | undefined;
    /** Package ids this event applies to. Empty means the whole order. */
    packageIds?: number[] | undefined;
}

export interface OrderState {
    status: OrderStatus;
    serviceType: ServiceType;
    receivedAt: Date;
    pickupAt: Date | null;
    /** Null until the courier first reports reaching the address. */
    arrivedAt: Date | null;
    /** Null only when the clock could not start until pickup. */
    dueAt: Date | null;
    /**
     * When the undelivered packages went back over a pharmacy counter.
     *
     * Here only so that `delivered` can be refused after it. A `returned`
     * event moves no status -- the delivery still failed -- so "has this
     * been returned" cannot be expressed as a `from` on the rule, and
     * without it a driver who handed the medication back at four o'clock
     * could record a delivery of it at five.
     *
     * Optional because every caller that existed before 19 November 2026
     * builds this object by hand, and a delivery that is merely missing
     * this field must still be recordable. Undefined reads as "no return
     * recorded", which is what it was before the column was consulted.
     */
    returnedAt?: Date | null | undefined;

    /**
     * Whether the driver was sent back to the door AFTER the last dry run.
     *
     * Here for the same reason `returnedAt` is: `redeliver` moves no status,
     * so "this stop was reopened" cannot be expressed as a `from` on a rule.
     * Without it a second genuine dry run is indistinguishable from a phone
     * resending the first one, and the duplicate guard has to refuse both.
     *
     * SINCE the last attempt, not merely "at some point". A stop reopened
     * once and attempted again is reopened-then-attempted; if this said only
     * "has ever been reopened" it would stay true afterwards and the third
     * tap of that second attempt would be accepted as a fourth trip.
     *
     * Optional, and undefined reads as "not reopened" -- the behaviour every
     * caller had before 15 December 2026. Only the attempted path consults
     * it, and only order-events.ts computes it, because it costs a query.
     */
    reopenedSinceAttempt?: boolean | undefined;
}

export interface Applied {
    toStatus: OrderStatus;
    statusChanged: boolean;
    /** Column updates, already named as they are in the orders table. */
    set: Record<string, string | number | null>;
    /** Outcome to write on the packages this event names, if any. */
    packageOutcome: PackageOutcome | null;
}

export class TransitionError extends Error {
    constructor(message: string, readonly code: string) {
        super(message);
        this.name = 'TransitionError';
    }
}

/** "a", "a or b", "a, b or c". The message is read by a dispatcher. */
function list(items: readonly string[]): string {
    if (items.length <= 1) return items[0] ?? '';
    return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/** Is this event legal against this status? */
export function canApply(type: CustodyEventType, status: OrderStatus): boolean {
    return EVENT_RULES[type].from.includes(status);
}

/** Which events a person in these roles could record right now. */
export function availableEvents(status: OrderStatus, roles: readonly string[]): CustodyEventType[] {
    return CUSTODY_EVENT_TYPES.filter((t) => {
        const rule = EVENT_RULES[t];
        return rule.from.includes(status) && rule.roles.some((r) => roles.includes(r));
    });
}

/**
 * Apply an event to an order.
 *
 * Throws rather than returning a flag: an illegal transition is a bug or an
 * out-of-date client, and silently doing nothing would leave a courier
 * believing a delivery was recorded.
 */
export interface ApplyOptions {
    /** The caller has already decided this actor need not explain undoing a
     *  recorded delivery. Decided at the ROUTE, which knows the role; this
     *  module is not told who anybody is, and order-events.ts deliberately
     *  does no authorisation either. */
    reasonNotRequired?: boolean;
}

export function applyEvent(
    order: OrderState, event: EventInput, settings: ProjectSettings, opts: ApplyOptions = {},
): Applied {
    const rule = EVENT_RULES[event.type];

    if (!rule.from.includes(order.status)) {
        /* ──────── ALREADY WHERE THE EVENT WAS TRYING TO PUT IT ──────────
         *
         * Told apart from an illegal transition because to the person
         * reading it the two mean opposite things: one is "this did not
         * happen", the other is "this happened already".
         *
         * A courier's phone sent the same delivery twice on 17 November --
         * a tab restored from memory with the old screen still on it,
         * which is ordinary on a phone -- and the message built below came
         * back as `Cannot record "delivered" while the order is delivered:
         * the order must be picked_up`. A sentence that contradicts
         * itself, about work that HAD been recorded, with a line under it
         * telling the driver to go and explain the stop to dispatch.
         *
         * STILL A 409, not a 200. This call recorded nothing, and a route
         * that claims it did would be a worse lie than the one being
         * fixed. The code is what matters: the courier app reads it and
         * drops the duplicate without troubling anybody. See
         * web/src/lib/outbox.ts. */
        const settled = (rule.to !== null && order.status === rule.to)
            // `arrived` moves no status, so its record is the timestamp.
            || (event.type === 'arrived' && order.arrivedAt !== null);
        if (settled) {
            throw new TransitionError(
                `"${event.type}" is already recorded on this order.`,
                'transition.alreadyDone',
            );
        }

        const expected = rule.from.length === 0
            ? 'it is recorded when the order is created and cannot be repeated'
            : `the order must be ${list(rule.from)}`;
        throw new TransitionError(
            `Cannot record "${event.type}" while the order is ${order.status}: ${expected}.`,
            'transition.illegal',
        );
    }

    /* ── A LEGAL TRANSITION THAT IS STILL A DUPLICATE ────────────────────
     *
     * The guard above lives inside `if (!rule.from.includes(status))`,
     * because until now every duplicate was also an illegal transition: an
     * event whose `to` the order had already reached could not have a
     * matching `from`. `attempted` broke that on 15 December. Its `to` is
     * `failed` and `failed` is now one of its `from`s, so a resent tap
     * sails through the legality check and would be recorded as a second
     * dry run that never happened.
     *
     * THIS IS THE REGRESSION THAT FINDING COST, written down because it is
     * the whole reason the check is a second block rather than a condition
     * on the first. Adding `failed` to `from` silently turned the duplicate
     * guard off for this one event -- the probe said 201 where the baseline
     * said 409, and nothing in the suite objected.
     *
     * THE MESSAGE AND CODE ARE IDENTICAL to the guard above, deliberately.
     * web/src/lib/outbox.ts drops a queued event on `transition.alreadyDone`
     * and must go on doing so for a phone that resent the same dry run; a
     * second code meaning the same thing would be a second thing to
     * remember. */
    if (event.type === 'attempted'
        && order.status === 'failed'
        && order.reopenedSinceAttempt !== true) {
        throw new TransitionError(
            `"${event.type}" is already recorded on this order.`,
            'transition.alreadyDone',
        );
    }

    /* ─────────── DELIVERED, AFTER THE PACKAGES WENT BACK.
     *
     * `returned` is the driver handing the undelivered medication over a
     * pharmacy counter. It deliberately moves no status, because the
     * delivery still failed -- which is exactly why this cannot be a `from`
     * on the rule above and has to be its own check.
     *
     * A driver who has handed the packages back does not have them. Letting
     * them then record a delivery is offering to write down something that
     * did not happen, on an append-only chain that a regulator reads. The
     * same-day return to the door, which is the case this whole change is
     * about, happens BEFORE the van goes back to the pharmacy and is
     * untouched by this.
     */
    if (event.type === 'delivered' && order.status === 'failed' && (order.returnedAt ?? null) !== null) {
        throw new TransitionError(
            'These packages were returned to the pharmacy, so this delivery cannot be completed.'
            /* THE ADVICE CHANGED ON 2 DECEMBER 2026 and the old wording is
               worth remembering: it said to send it out again AS A NEW
               DELIVERY, which was the only thing possible and is also the
               exact act that put three rows on one stop in November.
               Dispatch can now put this order back in the pool and give it
               to somebody else, so the sentence points at the door that
               does not duplicate anything. */
            + ' Dispatch can return it to the pool and send it out with another driver.',
            'transition.alreadyReturned',
        );
    }

    /* ─────────── PULLING BACK FINISHED WORK IS SAID OUT LOUD, OR REFUSED.
     *
     * Taking a stop off a courier who has not started it needs no
     * explanation and runs.ts rebuilds runs that way all day, passing no
     * reason -- so this cannot live in the rule's `requires`, which is
     * static, without breaking that.
     *
     * Undoing a recorded delivery is a different act. It takes a billable
     * line off University Health's invoice, takes the pay off the driver
     * who recorded it, and leaves a custody chain that reads: delivered,
     * then put back in the pool. Whoever reads that chain in six months
     * has to find out why from the chain itself, because the person who
     * did it will not remember. */
    /* ── AN ADMINISTRATOR IS EXEMPT, at the owner's direction on 18
     * December 2026. The paragraph above is still why this exists and
     * still true of everybody else: the custody chain will read
     * "delivered, then put back in the pool" with nothing beside it, and
     * whoever reads it in six months cannot ask. What survives is the
     * audit row naming WHO did it, which is the thread back to a person
     * even when the sentence is missing.
     *
     * The judgement here is that an owner correcting their own board at
     * nine at night should not be made to write an essay about it. A lead
     * still explains, because the point of asking them was never the
     * paperwork -- it is that undoing a delivery takes the pay off the
     * driver who recorded it. */
    if (event.type === 'unassigned'
        && (order.status === 'failed' || order.status === 'delivered')
        && !opts.reasonNotRequired
        && (event.reason ?? '').trim() === '') {
        throw new TransitionError(
            `This stop is already recorded as ${order.status}. Returning it to the pool `
            + 'undoes that and takes it off the driver who did it, so it needs a reason.',
            'transition.reasonRequired',
        );
    }

    for (const field of rule.requires) {
        const value = (event as unknown as Record<string, unknown>)[field];
        if (typeof value !== 'string' || value.trim() === '') {
            throw new TransitionError(`"${event.type}" needs ${field}.`, 'transition.missingField');
        }
    }

    const at = event.at.toISOString();
    const set: Record<string, string | number | null> = {};
    let packageOutcome: PackageOutcome | null = null;

    switch (event.type) {
        case 'assigned':
            set['assigned_to_username'] = event.courierUsername!.trim();
            set['assigned_at'] = at;
            break;
        case 'unassigned':
            set['assigned_to_username'] = null;
            set['assigned_at'] = null;
            /* ─── PULLED BACK FROM A FINISHED STOP: UNDO THE OUTCOME TOO.
             *
             * Taking a stop off an `assigned` order clears two columns
             * because two columns are all that is set. Taking one off a
             * failed or delivered order and stopping there would leave a
             * row sitting in the pool still carrying its delivery time,
             * the name of whoever signed for it and the reason it failed
             * -- every screen that reads those would describe work that
             * the status says has not happened.
             *
             * NOTHING IS LOST BY CLEARING THEM. The row is what is true
             * NOW; the custody chain is what happened, it is append-only
             * behind a trigger, and the delivery, its signature and its
             * time are all still on it. That separation is the whole
             * reason the chain exists, and this is the first place that
             * has had to lean on it.
             *
             * `returned_at` AND ITS PAIR ARE LEFT ALONE, which looks
             * inconsistent and is not. The others describe an attempt
             * that is being set aside; a return is a separate act with a
             * signed form photographed against it, and clearing the
             * timestamp would orphan that document with nothing pointing
             * at it. A stop whose medication went back to the counter is
             * also exactly the one that can safely go out again, because
             * the next driver collects it from that counter. */
            /* THE PICKUP COLUMNS GO FOR A STOP IN PROGRESS AS WELL, from 18
               December 2026, for the same reason as above: a `ready` row
               still carrying a pickup time and a collector's name describes
               a collection the status says has not happened. The next
               `picked_up` event rewrites all of them, including the STAT
               pickup clock -- which is why `pickup_due_at` is cleared with
               them rather than left to say "one hour from a pickup that
               was set aside". */
            if (order.status === 'picked_up' || order.status === 'failed' || order.status === 'delivered') {
                set['arrived_at'] = null;
                set['pickup_at'] = null;
                set['picked_up_by'] = '';
                set['pickup_due_at'] = null;
            }
            if (order.status === 'failed' || order.status === 'delivered') {
                set['delivered_at'] = null;
                set['received_by'] = '';
                set['failure_reason'] = '';
            }
            break;
        case 'picked_up': {
            set['pickup_at'] = at;
            /* Empty when the server recorded it on assignment: nobody
               signed, and a name invented here would be the only untrue
               line in a document UH reads as evidence. */
            set['picked_up_by'] = (event.signedName ?? '').trim();
            // STAT's second clock starts here: one hour from pickup, on top of
            // the two hours from the request (Addendum 1). Only now is it
            // knowable, which is why it is stamped at pickup and not at import.
            const due = dueTimesFor(
                { serviceType: order.serviceType, receivedAt: order.receivedAt, pickupAt: event.at },
                settings,
            );
            set['pickup_due_at'] = due.pickupDueAt ? due.pickupDueAt.toISOString() : null;
            // Fill in a due time that could not be computed before, never
            // revise one that already exists. A pickup-clock project has no
            // deadline until this moment; everywhere else the deadline was
            // fixed at receipt and recomputing it here would silently move a
            // date somebody may have adjusted by hand.
            if (order.dueAt === null && due.dueAt) set['due_at'] = due.dueAt.toISOString();
            break;
        }
        case 'arrived':
            // First arrival wins. A courier who taps twice must not reset the
            // timestamp that decides whether the delivery was on time, and
            // Addendum 1 counts arrival as the success even when the door is
            // not answered, so this stamp is worth real money.
            if (order.arrivedAt === null) set['arrived_at'] = at;
            break;
        case 'delivered':
            set['delivered_at'] = at;
            /* `?? ''` AND NOT `!`, since 16 December. The rule above stopped
               requiring the name, so the assertion that it is there became
               a lie the compiler believed. Empty is a real state now: the
               handover was recorded on the tap and POST /:id/proof writes
               the name into this same column when it arrives. */
            set['received_by'] = (event.signedName ?? '').trim();
            packageOutcome = 'delivered';
            break;
        case 'attempted':
            /* Same as `delivered` above: the rule no longer requires it, so
               the non-null assertion had to go with it. '' is a dry run
               whose reason has not been given yet. */
            set['failure_reason'] = (event.reason ?? '').trim().slice(0, 300);
            packageOutcome = 'failed';
            break;
        case 'returned':
            set['returned_at'] = at;
            set['returned_by'] = event.signedName!.trim();
            /* Where it actually went, not where the rule expected it to go.
               An origin pharmacy that shut early is a real event, and a
               record saying the packages are somewhere they are not is worse
               than one that admits the deviation. */
            if (event.returnedToSiteId !== undefined) set['returned_to_site_id'] = event.returnedToSiteId;
            break;
        case 'cancelled':
            set['failure_reason'] = event.reason!.trim().slice(0, 300);
            break;
        case 'created':
        case 'note':
            break;
    }

    const toStatus = rule.to ?? order.status;
    if (rule.to !== null) set['status'] = rule.to;

    return { toStatus, statusChanged: rule.to !== null && rule.to !== order.status, set, packageOutcome };
}

/** Due times for a new manual order. Shared by the import and manual creation. */
export function dueForNewOrder(serviceType: ServiceType, receivedAt: Date, settings: ProjectSettings) {
    return dueTimesFor({ serviceType, receivedAt }, settings);
}

/* ------------------------------------------------------------------ SLA */

export type SlaState = 'open' | 'due_soon' | 'overdue' | 'met' | 'missed' | 'not_applicable';

export interface SlaView {
    state: SlaState;
    /** Negative once the deadline has passed. Null when there is no deadline. */
    minutesToDue: number | null;
    /** Null while the order is still open. */
    onTime: boolean | null;
    /** The instant success was measured at, and which field it came from. */
    measuredAt: string | null;
    measuredFrom: 'arrived' | 'delivered' | null;
}

export interface SlaInput {
    status: OrderStatus;
    dueAt: Date | null;
    arrivedAt: Date | null;
    deliveredAt: Date | null;
}

/**
 * How an order stands against its deadline.
 *
 * Success is measured at ARRIVAL, not at delivery. Addendum 1 counts an
 * on-time arrival as a success even when the recipient is unavailable, so a
 * courier who reached the door at 19:58 and could not hand over until 20:05
 * was on time. Measuring at delivery would under-report our own performance
 * against the figure University Health holds us to.
 *
 * Delivery time is the fallback only for records where no arrival was
 * captured, which should not happen once the courier app enforces it.
 */
export function evaluateSla(o: SlaInput, now: Date = new Date(), dueSoonMinutes = 30): SlaView {
    if (o.status === 'cancelled' || o.dueAt === null) {
        return { state: 'not_applicable', minutesToDue: null, onTime: null, measuredAt: null, measuredFrom: null };
    }

    const closed = o.status === 'delivered' || o.status === 'failed';
    if (closed) {
        const from = o.arrivedAt ? 'arrived' : o.deliveredAt ? 'delivered' : null;
        const at = o.arrivedAt ?? o.deliveredAt ?? null;
        if (at === null) {
            // Closed with no arrival and no delivery time: nothing to measure.
            return { state: 'not_applicable', minutesToDue: null, onTime: null, measuredAt: null, measuredFrom: null };
        }
        const onTime = at.getTime() <= o.dueAt.getTime();
        return {
            state: onTime ? 'met' : 'missed',
            minutesToDue: Math.round((o.dueAt.getTime() - at.getTime()) / 60000),
            onTime,
            measuredAt: at.toISOString(),
            measuredFrom: from,
        };
    }

    const minutesToDue = Math.round((o.dueAt.getTime() - now.getTime()) / 60000);
    const state: SlaState = minutesToDue < 0 ? 'overdue' : minutesToDue <= dueSoonMinutes ? 'due_soon' : 'open';
    return { state, minutesToDue, onTime: null, measuredAt: null, measuredFrom: null };
}
