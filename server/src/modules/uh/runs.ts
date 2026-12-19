/* Runs: one courier's batch of stops for part of a day.
 *
 *   GET    /api/projects/:pid/uh/runs                     members; couriers see their own
 *   POST   /api/projects/:pid/uh/runs                     dispatch, create a run
 *   GET    /api/projects/:pid/uh/runs/:id                 the run and its stops in sequence
 *   PATCH  /api/projects/:pid/uh/runs/:id                 dispatch, label, notes, status
 *   POST   /api/projects/:pid/uh/runs/:id/stops           dispatch, add orders
 *   DELETE /api/projects/:pid/uh/runs/:id/stops/:orderId  dispatch, take one off
 *   PUT    /api/projects/:pid/uh/runs/:id/sequence        dispatch, reorder the whole run
 *   GET    /api/projects/:pid/uh/runs/propose             dispatch, a wave, unapplied
 *
 * Adding a stop is what assigns an order, and removing one is what unassigns
 * it. Both go through the transition table in modules/uh/order-events, so
 * there is no way to put work in a courier's hands without the custody event
 * that says who did it and when. That is why this file never writes
 * orders.status itself.
 *
 * The sequence is the route the courier drives. Ticket 2.2 will propose one
 * by nearest-neighbour from the origin site once ticket 1.9 supplies
 * coordinates; for now a dispatcher sets it.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { leadScope, leadMaySee, isLead } from './lead-scope';
import { todayIn } from '../../core/dates';
import { getConfig } from '../../config';
import { resolveSettings } from '../../core/projects/settings';
import { recordOrderEvent, type OrderStateRow } from './order-events';
import { availableEvents, evaluateSla, TransitionError, type OrderStatus } from './lifecycle';
import {
    sequenceStops, sequenceByRoad, SequencingError,
    type SequenceStop, type SequenceStrategy,
} from './sequencing';
import { unavailableOptimizer, type Optimizer } from '../../core/routing/google-route-optimization';
import { sendSpreadsheet, tooManyRows, EXPORT_MAX_ROWS } from '../../core/http/spreadsheet';
import { presentHandling, signingInstruction, handlingFlags, handlingColumns, type HandlingRow } from './handling';
import { proposeRuns, staffProposal, balanceAcross, DEFAULT_CLUSTER_SETTINGS, type Clusterable, type RosterDriver } from './cluster';
import {
    clusterByRoad, balanceByRoad, RoadClusterError, DEFAULT_MIN_STOPS_PER_RUN, type SitePoint,
} from './cluster-road';
import { cachedMinutesPerStop, roundCost, roundMinutes } from './eta';
import { coverList } from './roster';
import { zipPointMap } from './zones';
import { paidBandFor } from './driver-pay';
import { locateDeliveries } from './geocode';
import type { GeoLookup } from '../../core/geo/lookup';

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

const CreateRun = z.object({
    courierUsername: z.string().trim().min(1).max(80),
    serviceDate: isoDate.optional(),
    label: z.string().trim().max(80).default(''),
    notes: z.string().trim().max(500).default(''),
    /** Orders to put on it straight away, in this order. */
    orderIds: z.array(z.number().int().positive()).max(500).default([]),
});

const PatchRun = z.object({
    label: z.string().trim().max(80).optional(),
    notes: z.string().trim().max(500).optional(),
    status: z.enum(['planned', 'started', 'completed', 'cancelled']).optional(),
}).refine((o) => Object.keys(o).length > 0, { message: 'nothing to update' });

const AddStops = z.object({
    orderIds: z.array(z.number().int().positive()).min(1).max(500),
    /** Where to insert. Omitted means the end of the run. */
    position: z.number().int().min(1).optional(),
    /** Take the order off whatever run it is on first. Dragging between
     *  lanes on the board means exactly this, and doing it in one request
     *  keeps the two custody events together and avoids leaving an order
     *  unassigned if the second call never arrives. */
    allowMove: z.boolean().default(false),
});

const Reorder = z.object({
    /** Every order currently on the run, in the order it should be driven. */
    orderIds: z.array(z.number().int().positive()).min(1).max(500),
});

const AutoSequence = z.object({
    /** 'nearest' needs coordinates and refuses without them (ticket 1.9).
     *  'road' needs them too, plus a configured optimizer, and asks Google
     *  for an order measured on real roads rather than straight lines. */
    strategy: z.enum(['nearest', 'due', 'road']).default('nearest'),
    /** Compute and return the proposal without applying it. */
    preview: z.boolean().default(false),
});

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown, res: Response): z.output<S> | null {
    const r = schema.safeParse(body);
    if (r.success) return r.data as z.output<S>;
    res.status(400).json({ error: 'Invalid request', details: r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) });
    return null;
}

interface RunRow {
    id: number; project_id: number; courier_username: string; service_date: string;
    label: string; status: string; started_at: string | null; completed_at: string | null;
    notes: string; created_by: string; created_at: string | null; updated_at: string | null;
}

const presentRun = (r: RunRow) => ({
    id: Number(r.id),
    courierUsername: r.courier_username,
    serviceDate: r.service_date,
    label: r.label,
    status: r.status,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    notes: r.notes,
    createdBy: r.created_by,
});

export function createRunsRouter(
    { client, lookup, patientAddresses = false, optimizer = unavailableOptimizer('Google Route Optimization is not configured.') }: {
        client: Client;
        /** Driving order from Google. Unavailable by default so that every
         *  existing test boots without one and gets the old behaviour. */
        optimizer?: Optimizer;
        /* ── THE CLUSTERER LOOKS ADDRESSES UP ITSELF (21 November) ──────
         *
         * Optional, and false by default, so a test that does not care
         * about geography boots without a provider and gets the old
         * behaviour. legacy.ts passes both.
         *
         * It is here rather than left to the button on Pickup locations
         * because driving order cannot depend on somebody remembering a
         * step. It was left to the button for one day and every round on
         * the contract came out in deadline order. */
        lookup?: GeoLookup;
        /** config.geo.patientGeocodeAllowed. No lookup happens without it. */
        patientAddresses?: boolean;
    },
): Router {
    const router = Router({ mergeParams: true });
    /* THE LEAD DISPATCHES NOW, AND THIS FILE WAS THE LAST TO HEAR.
     *
     * These gates were written for a model with eight leads, each standing at
     * one counter. The comment that stood here said so: "moving an order
     * between drivers is the lead's one write... a lead cannot create a run,
     * resequence one, or close it", because dispatch was somebody else.
     *
     * Ticket 7.20 replaced all eight with one Site Manager who IS dispatch.
     * Several modules were widened to match -- returns, discrepancies,
     * reports, driver records -- and this one was missed, which left the
     * dispatch board offering a Site Manager four controls the server then
     * refused: start a run, auto-sequence it, propose a wave, apply one. Only
     * moving a stop between two existing runs worked, and runs could not even
     * be LISTED, because `readers` was admin and courier.
     *
     * So the split is no longer "who dispatches" -- it is "who is doing the
     * driving". Nothing in a run carries a rate, a price or an invoice line,
     * so widening this takes nothing across the line 7.20 drew: the
     * commercials live in invoices.ts and pricing-routes.ts and stay admin. */
    const dispatch = requireProjectRole('admin', 'lead');
    /* Kept as its own name because the handlers below check the order's site
     * against the caller's scope. That mattered when a lead held one counter;
     * the Site Manager holds all eight, so it now permits everything while
     * still refusing a lead who was scoped to fewer. */
    const reassign = dispatch;
    /* A run is a courier's day and every stop on it. Couriers read their own
     * (narrowed below); a client viewer has no business reading any of it. */
    const readers = requireProjectRole('admin', 'lead', 'courier');

    const roleOf = (req: Request) => req.membership?.role ?? '';
    const isCourier = (req: Request) => roleOf(req) === 'courier';
    const actorOf = (req: Request) => req.session.user?.username ?? '';

    async function findRun(projectId: number, id: number): Promise<RunRow | null> {
        const rs = await client.execute({ sql: 'SELECT * FROM runs WHERE project_id = ? AND id = ?', args: [projectId, id] });
        const r = rs.rows[0];
        return r ? (Object.fromEntries(Object.entries(r)) as unknown as RunRow) : null;
    }

    async function loadOr404(req: Request, res: Response): Promise<RunRow | null> {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Run not found' }); return null; }
        const run = await findRun(req.project!.id, id);
        if (!run) { res.status(404).json({ error: 'Run not found' }); return null; }
        if (isCourier(req) && run.courier_username !== actorOf(req)) {
            res.status(403).json({ error: 'That run is not yours' });
            return null;
        }
        return run;
    }

    /**
     * Refuse a lead who is reaching at an order outside their pharmacies.
     *
     * Checked on the ORDER rather than on the run, deliberately. A run belongs
     * to a courier, not to a site, and a driver's round can legitimately carry
     * work from more than one pharmacy. What a lead may move is a package from
     * their own counter, wherever it is going and whoever is carrying it.
     *
     * Answers 404 rather than 403, so a lead cannot discover which ids exist
     * at another pharmacy by trying them.
     */
    async function leadMayMove(req: Request, res: Response, orderIds: number[]): Promise<boolean> {
        if (!isLead(req)) return true;
        const scope = leadScope(req, 'site_id');
        if (!scope || orderIds.length === 0) { res.status(404).json({ error: 'Order not found' }); return false; }

        const rs = await client.execute({
            sql: `SELECT id FROM orders
                  WHERE project_id = ? AND id IN (${orderIds.map(() => '?').join(',')}) AND ${scope.sql}`,
            args: [req.project!.id, ...orderIds, ...scope.args],
        });
        const mine = new Set(rs.rows.map((r) => Number(r['id'])));
        const theirs = orderIds.filter((id) => !mine.has(id));
        if (theirs.length > 0) {
            /* Named, because a lead moving a batch needs to know which one was
               refused rather than that the request failed. They are ids the
               caller already sent, so nothing is disclosed by listing them. */
            res.status(404).json({
                error: 'Those orders are not at your pharmacy.',
                orderIds: theirs,
            });
            return false;
        }
        return true;
    }

    /** A courier must actually be a member of the project before work lands on them. */
    async function courierIsMember(projectId: number, username: string): Promise<boolean> {
        const rs = await client.execute({
            sql: `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                  WHERE u.username = ? AND m.project_id = ?`,
            args: [username, projectId],
        });
        return rs.rows.length > 0;
    }

    async function stopsOf(projectId: number, runId: number) {
        const rs = await client.execute({
            sql: `SELECT s.sequence, o.*
                  FROM run_stops s JOIN orders o ON o.id = s.order_id
                  WHERE s.project_id = ? AND s.run_id = ? ORDER BY s.sequence, s.id`,
            args: [projectId, runId],
        });
        return rs.rows.map((o) => ({
            sequence: Number(o['sequence']),
            orderId: Number(o['id']),
            externalRef: String(o['external_ref']),
            serviceType: String(o['service_type']),
            recipientName: String(o['recipient_name']),
            address: [String(o['address_line']), String(o['address_line2'])].filter(Boolean).join(', '),
            city: String(o['city']),
            zip: String(o['zip']),
            /* THE THIRD IDENTIFIER, and the reason it is on the manifest at
             * all. University Health asks the courier to confirm the patient's
             * name, address AND phone number at the door. The first two were
             * already here; without this one the check cannot be made, and a
             * courier asked to verify something the app never showed them
             * would have to either skip it or make it up.
             *
             * Empty where the pharmacy's list did not carry one, which the
             * app must show as "not provided" rather than as a blank field:
             * those are different facts and only one of them is our problem. */
            recipientPhone: String(o['recipient_phone'] ?? ''),
            /* How the pharmacy handed it over (drizzle/0051),
               through the shared presenter so this manifest, the door screen
               and the proof of delivery cannot describe it differently.
               
               idRequired comes through here now rather than on its own
               line, and the reason it was called out separately still
               holds for all of them: the courier cannot record a delivery
               without photographing identification, so they need to know
               before they knock rather than at the moment they are refused.
               
               The same is true of the rest. A courier plans the run off
               this list: the cold ones decide what goes in the cooler and
               in what order, and "patient only" decides which doors cannot
               be left to whoever answers. Both are decisions made before
               leaving the counter, so they belong on the manifest rather
               than only at the door. */
            ...presentHandling(o as unknown as HandlingRow),
            signingInstruction: signingInstruction(
                presentHandling(o as unknown as HandlingRow), String(o['recipient_name'] ?? ''),
            ),
            handlingFlags: handlingFlags(presentHandling(o as unknown as HandlingRow)),
            zone: o['zone'] === null ? null : Number(o['zone']),
            /* ── WHAT THE COURIER IS ACTUALLY PAID FOR THIS STOP ──────────
             *
             * `zone` above is University Health's band and prices their
             * invoice. It was the only zone on this payload until
             * 9 November, which meant the courier's own manifest showed
             * them a number that looked like their pay band and was not:
             * a stop fourteen road miles out read "zone 1", which on their
             * offer letter means 5.00, while the letter bands it at 7.25.
             * One of them checked it against a map and said so.
             *
             * The miles travel with the band because the band alone cannot
             * be argued with, and this is the number the dispute was about. */
            payZone: o['pay_zone'] === null || o['pay_zone'] === undefined ? null : Number(o['pay_zone']),
            payMiles: o['pay_miles'] === null || o['pay_miles'] === undefined ? null : Number(o['pay_miles']),
            /* ── AND THE BAND THEY ARE ACTUALLY PAID ON, WHICH SINCE
             * 12 NOVEMBER IS NOT ALWAYS `payZone` ABOVE.
             *
             * `payZone` is what the measured distance bands to. The rule is
             * the HIGHER of that and University Health's band, so that the
             * 208 pharmacy/ZIP pairs where UH's map runs long did not take
             * a pay cut when the first measurement landed. driver-pay.ts
             * owns the rule; this asks it rather than repeating it.
             *
             * It is sent SEPARATELY rather than overwriting `payZone`
             * because the two say different things and the manifest shows
             * both: the band, and the miles that either justify it or do
             * not. A chip reading "zone 3 - 8.7 mi" with nothing else on it
             * is a courier checking eight miles against their offer letter
             * and concluding the system is wrong about their work -- the
             * same complaint that started this, pointing the other way. */
            ...((): { paidZone: number | null; payHeld: boolean } => {
                const band = paidBandFor(
                    o['zone'] === null ? null : Number(o['zone']),
                    o['pay_zone'] === null || o['pay_zone'] === undefined ? null : Number(o['pay_zone']),
                );
                return { paidZone: band.zone, payHeld: band.heldAbove !== null };
            })(),
            status: String(o['status']),
            dueAt: o['due_at'] === null ? null : String(o['due_at']),
            sla: evaluateSla({
                status: String(o['status']) as OrderStatus,
                dueAt: o['due_at'] ? new Date(String(o['due_at'])) : null,
                arrivedAt: o['arrived_at'] ? new Date(String(o['arrived_at'])) : null,
                deliveredAt: o['delivered_at'] ? new Date(String(o['delivered_at'])) : null,
            }),
        }));
    }

    /** Renumber a run's stops 1..n in their current order, with no gaps. */
    async function renumber(projectId: number, runId: number): Promise<void> {
        const rs = await client.execute({
            sql: 'SELECT id FROM run_stops WHERE project_id = ? AND run_id = ? ORDER BY sequence, id',
            args: [projectId, runId],
        });
        let n = 1;
        for (const r of rs.rows) {
            await client.execute({ sql: 'UPDATE run_stops SET sequence = ? WHERE id = ?', args: [n, Number(r['id'])] });
            n += 1;
        }
    }

    /**
     * Put one order on a run: record the assignment, then insert the stop.
     *
     * The event goes first deliberately. If the transition is refused the
     * stop is never created, so a run cannot contain an order that the order
     * itself does not believe is assigned.
     */
    async function addStop(req: Request, run: RunRow, orderId: number, sequence: number, allowMove = false): Promise<{ ok: true } | { ok: false; status: number; body: unknown }> {
        const projectId = req.project!.id;
        const rs = await client.execute({ sql: 'SELECT * FROM orders WHERE project_id = ? AND id = ?', args: [projectId, orderId] });
        const row = rs.rows[0];
        if (!row) return { ok: false, status: 404, body: { error: `Order ${orderId} not found in this project` } };
        const order = Object.fromEntries(Object.entries(row)) as unknown as OrderStateRow & { status: string };

        const existing = await client.execute({
            sql: 'SELECT run_id FROM run_stops WHERE project_id = ? AND order_id = ?',
            args: [projectId, orderId],
        });
        const onRun = existing.rows[0];
        if (onRun) {
            const other = Number(onRun['run_id']);
            if (other === Number(run.id)) {
                return { ok: false, status: 409, body: { error: `Order ${orderId} is already on this run`, code: 'stop.duplicate' } };
            }
            if (!allowMove) {
                return {
                    ok: false, status: 409,
                    body: { error: `Order ${orderId} is already on run ${other}. Take it off that run first.`, code: 'stop.onAnotherRun', runId: other },
                };
            }
            /* Moving: unassign from the old run first. If that transition is
             * refused nothing is changed, and the order stays where it is.
             * Since 18 December a picked_up stop moves too: the server stamps
             * picked_up on first contact, so refusing it met dispatch on
             * nearly every card. See the unassigned rule in lifecycle.ts. */
            try {
                await recordOrderEvent(client, {
                    projectId, order, actor: actorOf(req),
                    settings: resolveSettings(req.project!.settings),
                    event: { type: 'unassigned', at: new Date(), reason: `Moved to run ${run.id}.` },
                });
            } catch (err) {
                if (err instanceof TransitionError) {
                    return {
                        ok: false, status: 409,
                        body: {
                            error: `Order ${orderId} cannot be moved: ${err.message}`, code: err.code,
                            orderId, status: order.status, runId: other,
                        },
                    };
                }
                throw err;
            }
            await client.execute({ sql: 'DELETE FROM run_stops WHERE project_id = ? AND order_id = ?', args: [projectId, orderId] });
            await renumber(projectId, other);
            // Re-read: the unassign moved the status back to ready.
            const again = await client.execute({ sql: 'SELECT * FROM orders WHERE project_id = ? AND id = ?', args: [projectId, orderId] });
            Object.assign(order, Object.fromEntries(Object.entries(again.rows[0]!)));
        }

        try {
            await recordOrderEvent(client, {
                projectId,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                /* ── THE ZONE, WHICH THIS DID NOT PASS AND NOW MUST.
                 *
                 * recordOrderEvent defaults it to UTC when it is absent --
                 * deliberately, so a notification is written in the wrong
                 * zone rather than not written at all. That was a fair
                 * trade while the only reader was a pharmacy notice with a
                 * timestamp on it.
                 *
                 * Since 22 November an assignment also texts the patient
                 * the time their delivery is due, and San Antonio is six
                 * hours behind UTC: an order due at 4:08pm would have told
                 * somebody 10:08 PM. A wrong time in a patient's text is
                 * worse than no time at all, because they will plan around
                 * it. */
                timezone: req.project!.timezone,
                event: { type: 'assigned', at: new Date(), courierUsername: run.courier_username },
            });
        } catch (err) {
            if (err instanceof TransitionError) {
                return {
                    ok: false, status: 409,
                    body: {
                        error: err.message, code: err.code, orderId, status: order.status,
                        allowed: availableEvents(order.status as OrderStatus, [roleOf(req)]),
                    },
                };
            }
            throw err;
        }

        await client.execute({
            sql: 'INSERT INTO run_stops (project_id, run_id, order_id, sequence) VALUES (?, ?, ?, ?)',
            args: [projectId, Number(run.id), orderId, sequence],
        });
        return { ok: true };
    }

    /* -------------------------------------------------------------- create */

    router.post('/', dispatch, wrap(async (req, res) => {
        const body = parse(CreateRun, req.body, res);
        if (!body) return;
        const project = req.project!;

        if (!(await courierIsMember(project.id, body.courierUsername))) {
            res.status(400).json({ error: 'Invalid request', details: ['courierUsername: not a member of this project'] });
            return;
        }
        const serviceDate = body.serviceDate ?? todayIn(project.timezone);

        const rs = await client.execute({
            sql: `INSERT INTO runs (project_id, courier_username, service_date, label, notes, created_by)
                  VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
            args: [project.id, body.courierUsername, serviceDate, body.label, body.notes, actorOf(req)],
        });
        const run = Object.fromEntries(Object.entries(rs.rows[0]!)) as unknown as RunRow;

        const rejected: unknown[] = [];
        let sequence = 1;
        for (const orderId of body.orderIds) {
            const result = await addStop(req, run, orderId, sequence);
            if (result.ok) sequence += 1; else rejected.push(result.body);
        }

        await req.audit('run.create', 'run', String(run.id), {
            courier: body.courierUsername, serviceDate,
            stops: sequence - 1, rejected: rejected.length,
        });

        res.status(201).json({ ...presentRun(run), stops: await stopsOf(project.id, Number(run.id)), rejected });
    }));

    /* --------------------------------------------------------------- stops */

    router.post('/:id/stops', reassign, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        if (run.status === 'completed' || run.status === 'cancelled') {
            res.status(409).json({ error: `This run is ${run.status}; stops cannot be added to it.` });
            return;
        }
        const body = parse(AddStops, req.body, res);
        if (!body) return;
        if (!await leadMayMove(req, res, body.orderIds)) return;
        const projectId = req.project!.id;

        const countRs = await client.execute({
            sql: 'SELECT COUNT(*) AS n FROM run_stops WHERE project_id = ? AND run_id = ?',
            args: [projectId, Number(run.id)],
        });
        const existingCount = Number(countRs.rows[0]?.['n'] ?? 0);

        /* Inserting in the middle: push everything at or after the position
         * down by the number of orders arriving, so the renumber below finds
         * them already in the right relative order. */
        const insertAt = body.position !== undefined ? Math.min(body.position, existingCount + 1) : existingCount + 1;
        if (body.position !== undefined) {
            await client.execute({
                sql: 'UPDATE run_stops SET sequence = sequence + ? WHERE project_id = ? AND run_id = ? AND sequence >= ?',
                args: [body.orderIds.length, projectId, Number(run.id), insertAt],
            });
        }

        const added: number[] = [];
        const rejected: unknown[] = [];
        let sequence = insertAt;
        for (const orderId of body.orderIds) {
            const result = await addStop(req, run, orderId, sequence, body.allowMove);
            if (result.ok) { added.push(orderId); sequence += 1; } else rejected.push(result.body);
        }
        await renumber(projectId, Number(run.id));

        await req.audit('run.stops.add', 'run', String(run.id), {
            added: added.length, rejected: rejected.length, courier: run.courier_username,
        });

        res.status(rejected.length > 0 && added.length === 0 ? 409 : 200)
            .json({ ...presentRun(run), stops: await stopsOf(projectId, Number(run.id)), added, rejected });
    }));

    router.delete('/:id/stops/:orderId', reassign, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const orderId = Number(req.params['orderId']);
        if (!await leadMayMove(req, res, [orderId])) return;
        const projectId = req.project!.id;

        const stop = await client.execute({
            sql: 'SELECT id FROM run_stops WHERE project_id = ? AND run_id = ? AND order_id = ?',
            args: [projectId, Number(run.id), orderId],
        });
        if (!stop.rows[0]) { res.status(404).json({ error: `Order ${orderId} is not on this run` }); return; }

        const rs = await client.execute({ sql: 'SELECT * FROM orders WHERE project_id = ? AND id = ?', args: [projectId, orderId] });
        const order = Object.fromEntries(Object.entries(rs.rows[0]!)) as unknown as OrderStateRow & { status: string };

        /* THE SENTENCE THAT STOOD HERE said unassigning is refused once the
         * courier has the package. It described the lifecycle rule as it
         * was on 2 December; the rule changed on 18 December and the reason
         * is written above `unassigned` in lifecycle.ts -- in short, the
         * server has stamped `picked_up` itself since 3 November, so the
         * refusal was landing on nearly every card. lifecycle.ts decides;
         * this comment no longer pretends to.
         *
         * THE ADMIN EXEMPTION FROM THE REASON RULE IS PASSED HERE TOO. It
         * was threaded through POST /orders/:id/events the same day and
         * this is the OTHER door to the same event -- the board's button --
         * so without it an administrator was exempt on one screen and
         * asked on the other. */
        try {
            await recordOrderEvent(client, {
                projectId, order, actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                event: { type: 'unassigned', at: new Date() },
                reasonNotRequired: roleOf(req) === 'admin',
            });
        } catch (err) {
            if (err instanceof TransitionError) {
                res.status(409).json({
                    error: err.message, code: err.code, orderId, status: order.status,
                    allowed: availableEvents(order.status as OrderStatus, [roleOf(req)]),
                });
                return;
            }
            throw err;
        }

        await client.execute({ sql: 'DELETE FROM run_stops WHERE id = ?', args: [Number(stop.rows[0]['id'])] });
        await renumber(projectId, Number(run.id));

        await req.audit('run.stops.remove', 'run', String(run.id), { orderId, courier: run.courier_username });
        res.json({ ...presentRun(run), stops: await stopsOf(projectId, Number(run.id)) });
    }));

    router.put('/:id/sequence', dispatch, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const body = parse(Reorder, req.body, res);
        if (!body) return;
        const projectId = req.project!.id;

        const current = await client.execute({
            sql: 'SELECT order_id FROM run_stops WHERE project_id = ? AND run_id = ?',
            args: [projectId, Number(run.id)],
        });
        const currentIds = current.rows.map((r) => Number(r['order_id'])).sort((a, b) => a - b);
        const givenIds = [...body.orderIds].sort((a, b) => a - b);

        /* The new order must be a permutation of the old one. A partial list
         * would silently drop stops off the run, and a list with an extra id
         * would silently add one without recording the assignment. */
        const same = currentIds.length === givenIds.length && currentIds.every((id, i) => id === givenIds[i]);
        if (!same) {
            res.status(400).json({
                error: 'Invalid request',
                details: ['orderIds: must list exactly the orders already on this run, each once'],
                onRun: currentIds,
            });
            return;
        }

        let n = 1;
        for (const orderId of body.orderIds) {
            await client.execute({
                sql: 'UPDATE run_stops SET sequence = ? WHERE project_id = ? AND run_id = ? AND order_id = ?',
                args: [n, projectId, Number(run.id), orderId],
            });
            n += 1;
        }

        await req.audit('run.resequence', 'run', String(run.id), { stops: body.orderIds.length });
        res.json({ ...presentRun(run), stops: await stopsOf(projectId, Number(run.id)) });
    }));

    /**
     * Propose an order for the stops, and apply it unless asked not to.
     *
     * A proposal, not a decision: the dispatcher can reorder afterwards, and
     * the board shows the minutes-to-due badges so a nearest-neighbour route
     * that strands a tight STAT is visible rather than silent.
     */
    router.post('/:id/sequence/auto', dispatch, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const body = parse(AutoSequence, req.body ?? {}, res);
        if (!body) return;
        const projectId = req.project!.id;

        const rs = await client.execute({
            sql: `SELECT s.order_id, o.lat, o.lng, o.due_at, o.zip, o.site_id
                  FROM run_stops s JOIN orders o ON o.id = s.order_id
                  WHERE s.project_id = ? AND s.run_id = ? ORDER BY s.sequence, s.id`,
            args: [projectId, Number(run.id)],
        });
        if (rs.rows.length === 0) { res.status(409).json({ error: 'This run has no stops to sequence.' }); return; }

        const stops: SequenceStop[] = rs.rows.map((r) => ({
            orderId: Number(r['order_id']),
            lat: r['lat'] === null ? null : Number(r['lat']),
            lng: r['lng'] === null ? null : Number(r['lng']),
            dueAt: r['due_at'] === null ? null : String(r['due_at']),
            zip: String(r['zip']),
        }));

        /* Zones are measured from the pickup location (Addendum 1), and so is
         * the route: the origin is the site the stops were picked up from. */
        const siteIds = [...new Set(rs.rows.map((r) => Number(r['site_id'])))];
        let origin: { lat: number; lng: number } | null = null;
        if (siteIds.length === 1) {
            const site = await client.execute({
                sql: 'SELECT lat, lng FROM sites WHERE project_id = ? AND id = ?',
                args: [projectId, siteIds[0]!],
            });
            const row = site.rows[0];
            if (row && row['lat'] !== null && row['lng'] !== null) origin = { lat: Number(row['lat']), lng: Number(row['lng']) };
        }

        let result;
        try {
            /* ROAD ORDER IS THE ONLY ASYNC STRATEGY, because it is the only
               one that leaves the building. Branching here rather than
               making sequenceStops async keeps `nearest` and `due` exactly
               as synchronous and as testable as they were. */
            result = body.strategy === 'road'
                ? await sequenceByRoad(stops, origin, optimizer)
                : sequenceStops(stops, origin, body.strategy as SequenceStrategy);
        } catch (err) {
            if (err instanceof SequencingError) {
                res.status(409).json({
                    error: err.message, code: err.code, detail: err.detail ?? null,
                    /* Deadline order needs nothing and is available now, so
                     * say so rather than leaving the dispatcher stuck. */
                    alternative: 'due',
                });
                return;
            }
            throw err;
        }

        if (siteIds.length > 1 && body.strategy === 'nearest') {
            result.notes.push(`This run collects from ${siteIds.length} different pharmacies, so there is no single origin to measure from.`);
        }

        if (!body.preview) {
            let n = 1;
            for (const orderId of result.orderIds) {
                await client.execute({
                    sql: 'UPDATE run_stops SET sequence = ? WHERE project_id = ? AND run_id = ? AND order_id = ?',
                    args: [n, projectId, Number(run.id), orderId],
                });
                n += 1;
            }
            await req.audit('run.autosequence', 'run', String(run.id), {
                strategy: result.strategy, stops: result.orderIds.length, miles: result.estimatedMiles ?? 0,
            });
        }

        res.json({
            ...presentRun(run),
            applied: !body.preview,
            proposal: result,
            stops: await stopsOf(projectId, Number(run.id)),
        });
    }));

    /* --------------------------------------------------------------- admin */

    router.patch('/:id', dispatch, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const body = parse(PatchRun, req.body, res);
        if (!body) return;

        const sets: string[] = [];
        const args: InValue[] = [];
        if (body.label !== undefined) { sets.push('label = ?'); args.push(body.label); }
        if (body.notes !== undefined) { sets.push('notes = ?'); args.push(body.notes); }
        if (body.status !== undefined) {
            sets.push('status = ?');
            args.push(body.status);
            if (body.status === 'started') { sets.push('started_at = COALESCE(started_at, CURRENT_TIMESTAMP)'); }
            if (body.status === 'completed') { sets.push('completed_at = CURRENT_TIMESTAMP'); }
        }
        sets.push('updated_at = CURRENT_TIMESTAMP');
        args.push(req.project!.id, Number(run.id));
        await client.execute({ sql: `UPDATE runs SET ${sets.join(', ')} WHERE project_id = ? AND id = ?`, args });

        await req.audit('run.update', 'run', String(run.id), { fields: Object.keys(body) });
        const updated = (await findRun(req.project!.id, Number(run.id)))!;
        res.json({ ...presentRun(updated), stops: await stopsOf(req.project!.id, Number(run.id)) });
    }));

    /* --------------------------------------------------------------- reads */

    /* The runs as a file: who drove what, on which day, and how it ended.
       Counts of stops rather than the stops themselves, so it names no
       patient and carries no address.
       
       Scoped the same way the list is, with the courier's own-runs rule last
       so no parameter reaches past it. Declared before '/mine' and '/:id' or
       Express reads the filename as one of them. */
    router.get('/export.xlsx', readers, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const where: string[] = ['r.project_id = ?'];
        const args: InValue[] = [req.project!.id];
        if (q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])) { where.push('r.service_date = ?'); args.push(q['serviceDate']); }
        if (q['status']) { where.push('r.status = ?'); args.push(String(q['status'])); }
        if (q['courierUsername']) { where.push('r.courier_username = ?'); args.push(String(q['courierUsername'])); }
        if (isCourier(req)) { where.push('r.courier_username = ?'); args.push(actorOf(req)); }

        const rs = await client.execute({
            sql: `SELECT r.*, (SELECT COUNT(*) FROM run_stops s WHERE s.run_id = r.id) AS stop_count
                  FROM runs r WHERE ${where.join(' AND ')}
                  ORDER BY r.service_date DESC, r.id DESC LIMIT ${EXPORT_MAX_ROWS + 1}`,
            args,
        });
        if (tooManyRows(res, rs.rows.length, 'runs')) return;

        const rows = rs.rows.map((r) => {
            const run = presentRun(Object.fromEntries(Object.entries(r)) as unknown as RunRow);
            return {
                serviceDate: run.serviceDate,
                courier: run.courierUsername,
                label: run.label,
                status: run.status,
                stops: Number(r['stop_count']),
                startedAt: run.startedAt ?? '',
                completedAt: run.completedAt ?? '',
                createdBy: run.createdBy,
                notes: run.notes ?? '',
            };
        });

        await sendSpreadsheet(req, res, {
            sheetName: 'Runs',
            columns: [
                { header: 'Service date', key: 'serviceDate', width: 13 },
                { header: 'Courier', key: 'courier', width: 18 },
                { header: 'Run', key: 'label', width: 22 },
                { header: 'Status', key: 'status', width: 12 },
                { header: 'Stops', key: 'stops', width: 8 },
                { header: 'Started', key: 'startedAt', width: 22 },
                { header: 'Completed', key: 'completedAt', width: 22 },
                { header: 'Created by', key: 'createdBy', width: 18 },
                { header: 'Notes', key: 'notes', width: 34 },
            ],
            rows,
            filename: `runs-${q['serviceDate'] ?? 'all'}.xlsx`,
            about: [
                ['What this is', 'Which courier drove which run, and how it ended.'],
                ['Stops', 'A count. The stops themselves are not in this file, which is why it names no patient.'],
                ['Times', req.project!.timezone],
            ],
            containsPatientData: false,
            auditAction: 'run.export',
            auditEntity: 'report',
            auditEntityId: q['serviceDate'] ?? 'all',
        });
    }));

    /* ───────────────────────────────── ONE DRIVER'S ROUND, AS THEIR SHEET
     *
     * NOT export.xlsx ABOVE, AND THE DIFFERENCE IS THE WHOLE POINT.
     *
     * That file is the runs REGISTER: one row per run, a COUNT of stops, no
     * address and no patient. It answers "who drove what, and how did it
     * end". The Cluster dialog pointed its per-driver Excel link at it,
     * filtered to one courier and one day -- so a dispatcher who clustered
     * fifty deliveries between three drivers and opened a driver's file got
     * three lines of run metadata and not one stop. It was the wrong file,
     * correctly filtered, which is why nothing looked broken.
     *
     * This is the MANIFEST: the stops themselves, for one run, in the run's
     * own sequence. It replaces the spreadsheet dispatch used to get back
     * from an outside assistant, so it carries what that one carried -- the
     * prescription reference, the patient, the telephone number, the
     * address, and what has to happen at the door.
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE ROW ORDER IS THE DRIVING ORDER, because it is read as one.
     *
     * ORDER BY s.sequence, which /split/apply wrote 1..n from whatever the
     * clusterer handed it: nearest-neighbour from the counter where every
     * stop had a map point, by deadline where one did not. Sorting this file
     * by ZIP or by name instead would be a quiet lie, because somebody
     * drives it top to bottom.
     *
     * ─────────────────────────────────────────────────────────────────────
     * IT IS FULL OF PATIENTS, and it is named after a driver.
     *
     * containsPatientData is true and the About sheet says so. The filename
     * carries the driver's name because a dispatcher downloads one of these
     * per driver into the same folder, and "runs-2026-11-21.xlsx" three
     * times over is two files called runs-2026-11-21(2).xlsx.
     *
     * Scoped by loadOr404, the same as GET /:id: a courier gets their own
     * runs and nobody else's. A lead is NOT narrowed to their own counters
     * here, for the same reason GET /:id does not narrow them -- a run
     * belongs to a DRIVER, not to a pharmacy, and a round can legitimately
     * carry work from more than one counter. Narrowing it would hand a lead
     * half a manifest and no way to tell it was half.
     */
    router.get('/:id/manifest.xlsx', readers, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const projectId = req.project!.id;

        const rs = await client.execute({
            sql: `SELECT s.sequence, o.*, ${handlingColumns('o')}, si.name AS site_name
                    FROM run_stops s
                    JOIN orders o ON o.id = s.order_id
                    LEFT JOIN sites si ON si.id = o.site_id
                   WHERE s.project_id = ? AND s.run_id = ?
                   ORDER BY s.sequence, s.id
                   LIMIT ${EXPORT_MAX_ROWS + 1}`,
            args: [projectId, Number(run.id)],
        });
        if (tooManyRows(res, rs.rows.length, 'stops')) return;

        /* The driver's NAME, not their username. The file is handed to a
           person and filed under one. */
        const whoRs = await client.execute({
            sql: 'SELECT name FROM users WHERE username = ?',
            args: [String(run.courier_username)],
        });
        const driverName = String(whoRs.rows[0]?.['name'] ?? '').trim() || String(run.courier_username);

        let located = 0;
        const rows = rs.rows.map((o) => {
            const handling = presentHandling(o as unknown as HandlingRow);
            if (o['lat'] !== null && o['lng'] !== null) located += 1;
            return {
                sequence: Number(o['sequence']),
                reference: String(o['external_ref'] ?? ''),
                patient: String(o['recipient_name'] ?? ''),
                /* "not provided" rather than blank: an empty cell reads as a
                   number we lost, and this is one the pharmacy never sent. */
                phone: String(o['recipient_phone'] ?? '') || 'not provided',
                address: String(o['address_line'] ?? ''),
                unit: String(o['address_line2'] ?? ''),
                city: String(o['city'] ?? ''),
                zip: String(o['zip'] ?? ''),
                zone: o['zone'] === null ? 'out of area' : Number(o['zone']),
                service: String(o['service_type'] ?? ''),
                dueAt: o['due_at'] === null ? '' : String(o['due_at']),
                handling: handlingFlags(handling).join(', '),
                signing: signingInstruction(handling, String(o['recipient_name'] ?? '')),
                notes: String(o['delivery_notes'] ?? ''),
                status: String(o['status'] ?? ''),
            };
        });

        const missing = rows.length - located;

        await sendSpreadsheet(req, res, {
            sheetName: 'Stops',
            columns: [
                { header: 'Stop', key: 'sequence', width: 6 },
                { header: 'RX #', key: 'reference', width: 16 },
                { header: 'Patient', key: 'patient', width: 24 },
                { header: 'Phone', key: 'phone', width: 15 },
                { header: 'Address', key: 'address', width: 30 },
                { header: 'Apt', key: 'unit', width: 8 },
                { header: 'City', key: 'city', width: 16 },
                { header: 'ZIP', key: 'zip', width: 8 },
                { header: 'Zone', key: 'zone', width: 10 },
                { header: 'Service', key: 'service', width: 11 },
                { header: 'Due', key: 'dueAt', width: 22 },
                { header: 'Handling', key: 'handling', width: 22 },
                { header: 'Who may sign', key: 'signing', width: 42 },
                { header: 'Notes', key: 'notes', width: 30 },
                { header: 'Status', key: 'status', width: 12 },
            ],
            rows,
            filename: `${driverName} ${run.service_date} ${run.label}.xlsx`,
            about: [
                ['What this is', `Every stop on ${driverName}'s round, in the order to drive them.`],
                ['Driver', driverName],
                ['Run', String(run.label ?? '')],
                ['Service date', String(run.service_date)],
                ['Pharmacy', String(rs.rows[0]?.['site_name'] ?? '')],
                /* SAID, BECAUSE THE SHEET IS READ AS AN ORDER TO DRIVE IN.
                   Numbered rows get followed top to bottom, and whether that
                   order came out of the distances or out of the deadlines is
                   the difference between a tight round and a zig-zag. The
                   clusterer refuses to sequence by distance unless EVERY
                   stop has a map point, so the count below is exactly what
                   decided it. */
                ['Stop order', missing === 0
                    ? 'Nearest first from the pharmacy. Every stop has a map point, so this order was '
                      + 'worked out from the distance between them.'
                    : `By delivery deadline. ${missing} of ${rows.length} stops have no map point, so the `
                      + 'distances could not be measured. Look the day up on Pickup locations and cluster '
                      + 'again for a driving order.'],
                ['Times', req.project!.timezone],
            ],
            /* Patients, telephone numbers and home addresses, all of it. */
            containsPatientData: true,
            auditAction: 'run.manifest',
            auditEntity: 'run',
            auditEntityId: String(run.id),
            auditDetail: {
                courier: String(run.courier_username),
                serviceDate: String(run.service_date),
                stopsWithoutPoint: missing,
            },
        });
    }));

    /**
     * The noon wave, grouped into routes somebody can drive.
     *
     * ─────────────────────────────────────────────────────────────────────
     * IT WRITES NOTHING, AND THAT IS WHY IT IS A GET.
     *
     * Nine pharmacies release by noon and a Tuesday is 1,417 deliveries.
     * Moving those onto runs one card at a time is the afternoon this is
     * meant to give back. But the thing a dispatcher is being offered is a
     * SUGGESTION about where eighteen people spend their day, and a
     * suggestion that has already happened is not one.
     *
     * So nothing here creates a run, assigns a courier or writes a custody
     * event. The dispatcher reads the proposal, picks who drives each run,
     * and POST /runs with its orderIds does the rest through the path that
     * already exists -- with the audit trail, the lifecycle checks and the
     * rejection reporting that path already has. A second write path for
     * the same act is a second place for the two to disagree.
     *
     * The capacity numbers are query parameters rather than settings
     * because they change with the day: eighteen drivers is the fleet on
     * paper, and a dispatcher at 12:05 who has fifteen on shift needs to
     * see what fifteen looks like before they start ringing people.
     */
    router.get('/propose', dispatch, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const serviceDate = q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])
            ? q['serviceDate']
            : todayIn(req.project!.timezone);

        /* A positive integer inside a sane band, or the default. A NaN from
           a typo must not become a fleet of zero that strands the day. */
        const num = (name: string, fallback: number, max: number) => {
            const raw = q[name];
            if (raw === undefined) return fallback;
            const n = Number(raw);
            return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback;
        };

        /* ──────────────────────────────── planning for ONE pharmacy
         *
         * `?site=green` plans that counter's list with that counter's
         * drivers, which is how University Health actually works: a list
         * drops per pharmacy and the wave that answers it is staffed from
         * the people hired to drive from there. Without it the morning is
         * one plan over nine counters and a dispatcher picking names out
         * of everybody.
         *
         * By CODE, not by id. A code is in the URL a dispatcher can read
         * and does not change when a row is reinserted. Unknown codes are
         * refused rather than silently ignored, because a typo that plans
         * the whole day looks exactly like a plan that worked. */
        let site: { id: number; code: string; name: string } | null = null;
        if (q['site'] !== undefined && q['site'] !== '') {
            const found = await client.execute({
                sql: 'SELECT id, code, name FROM sites WHERE project_id = ? AND code = ?',
                args: [req.project!.id, q['site']],
            });
            if (found.rows.length === 0) {
                res.status(400).json({ error: `No pharmacy with the code ${q['site']} on this contract.` });
                return;
            }
            const r0 = found.rows[0]!;
            site = { id: Number(r0['id']), code: String(r0['code']), name: String(r0['name']) };
        }

        /* The dispatcher's way past the site's own roster, for the morning
           when the counter's drivers are all off and the work still has to
           move. Deliberately a request rather than a fallback: widening is
           an act somebody takes and can see they took. */
        const anyDriver = q['anyDriver'] === '1' || q['anyDriver'] === 'true';

        /* Unassigned only. An order already on a run belongs to a courier
           who may have collected it, and proposing it to somebody else is
           how a package ends up in two places. */
        const rs = await client.execute({
            sql: `SELECT o.id, o.site_id, o.zip, o.zone, o.due_at, o.service_type, o.lat, o.lng
                    FROM orders o
                   WHERE o.project_id = ? AND o.service_date = ?
                     AND o.status IN ('ready', 'pending')
                     ${site === null ? '' : 'AND o.site_id = ?'}
                     AND NOT EXISTS (
                           SELECT 1 FROM run_stops rs
                            JOIN runs r ON r.id = rs.run_id
                            WHERE rs.order_id = o.id AND r.status != 'cancelled')
                   ORDER BY o.id`,
            args: site === null
                ? [req.project!.id, serviceDate]
                : [req.project!.id, serviceDate, site.id],
        });

        const orders: Clusterable[] = rs.rows.map((r) => ({
            id: Number(r['id']),
            siteId: Number(r['site_id']),
            zip: String(r['zip'] ?? ''),
            zone: r['zone'] === null || r['zone'] === undefined ? null : Number(r['zone']),
            dueAt: r['due_at'] === null || r['due_at'] === undefined ? null : String(r['due_at']),
            serviceType: String(r['service_type'] ?? 'scheduled'),
            /* Read for ?clustering=road and ignored by proposeRuns. Null
               until the address lookup has run. */
            lat: r['lat'] === null || r['lat'] === undefined ? null : Number(r['lat']),
            lng: r['lng'] === null || r['lng'] === undefined ? null : Number(r['lng']),
        }));

        /* ──────────────────────────────────── who is actually out there
         *
         * THE FLEET SIZE WAS A NUMBER SOMEBODY TYPED, AND THE PLAN WAS
         * STAFFED BY HAND AFTERWARDS.
         *
         * `?drivers=N` proposed N anonymous routes; a dispatcher then chose
         * a courier for each one from a list of everybody with no run yet,
         * one at a time, with nothing on the screen saying who was on shift
         * or which counter they drive from. Three drivers made that
         * tedious. Twenty-three makes it the slowest part of the morning,
         * and it is the part happening while deadlines run.
         *
         * So the roster is read here and the plan comes back with a name
         * already on each run. `?drivers=` still overrides the count, for
         * the "what would ten look like" question a dispatcher asks before
         * ringing people -- but left alone, the default is the truth rather
         * than the contract's headcount.
         *
         * Open shifts only, and from the shifts table rather than from
         * recent app activity: a phone in a pocket is not an absence. See
         * the note in modules/uh/board.ts on why those are different
         * questions.
         *
         * BOTH ROSTERS ARE READ, and the difference between them is the
         * interesting number. `onShift` is who tapped Go on shift; `all` is
         * everybody who could be given a run. Planning from the first alone
         * would be correct and useless at 11:55, when the answer is nobody
         * and the honest plan is an empty one. So: plan from who is on
         * shift when anybody is, fall back to the full roster when nobody
         * is, and SAY WHICH -- a dispatcher reading a plan needs to know
         * whether it was built from people or from a list. */
        const rosterRows = await client.execute({
            sql: `SELECT u.username, u.name,
                         json_extract(m.settings, '$.homeSiteId') AS home_site_id,
                         CASE WHEN sh.id IS NULL THEN 0 ELSE 1 END AS on_shift
                    FROM users u
                    JOIN memberships m ON m.user_id = u.id AND m.project_id = ?
                    LEFT JOIN shifts sh ON sh.courier_username = u.username
                         AND sh.project_id = ? AND sh.ended_at IS NULL
                   WHERE u.status = 'active' AND m.role IN ('courier', 'lead')
                   ORDER BY u.name`,
            args: [req.project!.id, req.project!.id],
        });
        const everyone = rosterRows.rows.map((r) => ({
            username: String(r['username']),
            name: String(r['name']),
            homeSiteId: r['home_site_id'] === null || r['home_site_id'] === undefined
                ? null : Number(r['home_site_id']),
            onShift: Number(r['on_shift']) === 1,
        }));
        /* Stripped back to what staffProposal takes, so the two cannot drift:
           it has no business knowing who is on shift, only who it may use. */
        const strip = (d: typeof everyone[number]): RosterDriver =>
            ({ username: d.username, name: d.name, homeSiteId: d.homeSiteId });

        /* ──────────────────────────── who this plan may be staffed from
         *
         * A DRIVER WITH NO HOME PHARMACY IS NOT OFFERED ANYWHERE.
         *
         * Seven of the thirty-five have accounts and no counter yet, and
         * the decision of 30 October is to HOLD them: active, able to sign
         * in, and not proposed by the planner until somebody gives them a
         * pharmacy. Offering them everywhere would have been the other
         * reading, and it hides the thing that needs doing -- an
         * unassigned driver should show up as a gap in the roster screen,
         * not as a name quietly filling someone else's run.
         *
         * They are counted, not silently dropped: `excluded.held` is what
         * the screen says out loud. */
        const held = everyone.filter((d) => d.homeSiteId === null);
        const assignable = everyone.filter((d) => d.homeSiteId !== null);

        /* Planning one counter: its own drivers, unless the dispatcher
           asked to widen. Planning the whole day: everybody assignable. */
        const scoped = site !== null && !anyDriver
            ? assignable.filter((d) => d.homeSiteId === site.id)
            : assignable;

        const all: RosterDriver[] = scoped.map(strip);
        const onShift: RosterDriver[] = scoped.filter((d) => d.onShift).map(strip);

        /* THE FALLBACK IS FOR THE WHOLE-DAY PLAN ONLY.
         *
         * Unscoped, a plan built from the full roster when nobody is on
         * shift is the honest answer to "what does today look like" at
         * 11:55, and it says so. Scoped to a counter it would be the wrong
         * answer to a different question: a dispatcher planning Southeast
         * at one o'clock is asking who can take this work NOW, and a list
         * of people who are not on shift reads as an answer to that. So a
         * site plan with nobody on shift comes back empty, and the screen
         * offers the widening rather than performing it. */
        const planningFrom: 'onShift' | 'roster' = onShift.length > 0
            ? 'onShift'
            : (site === null ? 'roster' : 'onShift');
        const roster = planningFrom === 'onShift' ? onShift : all;

        const settings = {
            /* Who is out there, unless the caller said otherwise. Defaulting
               to the contract's eighteen proposed a wave for a fleet that
               was not there, every morning, and the dispatcher found out by
               assigning it. `?drivers=` still overrides, for the "what would
               ten look like" question asked before ringing people. */
            drivers: num('drivers', Math.max(1, roster.length), 200),
            maxStopsPerRun: num('maxStopsPerRun', DEFAULT_CLUSTER_SETTINGS.maxStopsPerRun, 200),
            maxSitesPerRun: num('maxSitesPerRun', DEFAULT_CLUSTER_SETTINGS.maxSitesPerRun, 9),
            maxStopsPerStatRun: num('maxStopsPerStatRun', DEFAULT_CLUSTER_SETTINGS.maxStopsPerStatRun, 40),
            /* The width of a round, in miles. Overridable like the rest so
               a dispatcher can ask "what would tight look like" before
               ringing anybody -- the answer comes back as driversNeeded. */
            maxSpreadMiles: num('maxSpreadMiles', DEFAULT_CLUSTER_SETTINGS.maxSpreadMiles, 200),
        };

        /* Where the ZIPs are, when we know. Empty until the points are
           loaded, and an empty map is the zone rule this planner used
           before -- see the note on ZipPoint in cluster.ts. */
        const points = await zipPointMap(client, req.project!.id, serviceDate);

        /* ─── TWO WAYS TO BUILD THE SAME SHAPE.
         *
         * `road` solves the geography per pharmacy from the real doorsteps;
         * the default packs by (pharmacy, ZIP) from ZIP centres. Opt-in
         * rather than the default, because it costs a paid request per
         * pharmacy and because a dispatcher should be able to compare the
         * two before trusting either.
         *
         * A FAILURE FALLS BACK RATHER THAN FAILING THE SCREEN. The noon
         * wave does not wait for a vendor: if Google is unconfigured, slow
         * or refusing, the dispatcher gets the plan they have always had
         * plus a sentence saying why it is not the other one. */
        const wantsRoad = q['clustering'] === 'road';
        let proposal = proposeRuns(orders, settings, points);
        let clustering: 'zip' | 'road' = 'zip';
        if (wantsRoad) {
            const siteRows = await client.execute({
                sql: 'SELECT id, lat, lng FROM sites WHERE project_id = ? AND lat IS NOT NULL AND lng IS NOT NULL',
                args: [req.project!.id],
            });
            const sitePoints = new Map<number, SitePoint>(
                siteRows.rows.map((r) => [Number(r['id']), { lat: Number(r['lat']), lng: Number(r['lng']) }]),
            );
            try {
                proposal = await clusterByRoad(orders, settings, { optimizer, sitePoints });
                clustering = 'road';
            } catch (err) {
                if (err instanceof RoadClusterError) {
                    proposal.notes.unshift(
                        `Driving-distance clustering was asked for and did not run, so this is the usual plan. ${err.message}`,
                    );
                } else {
                    req.log?.warn('cluster by road failed, fell back', { error: err instanceof Error ? err.message : String(err) });
                    proposal.notes.unshift(
                        'Driving-distance clustering was asked for and did not answer, so this is the usual plan.',
                    );
                }
            }
        }
        const staffing = staffProposal(proposal.runs, roster);

        const notes = [...proposal.notes, ...staffing.notes];
        if (planningFrom === 'roster' && all.length > 0) {
            notes.unshift(
                `Nobody is on shift, so this is planned for all ${all.length} `
                + `${all.length === 1 ? 'driver' : 'drivers'} on the roster. The names below are who `
                + 'normally drives each pharmacy, not who has turned up.',
            );
        }

        /* Said in the order a dispatcher needs them: what this plan is,
           then why the list is short, then what they can do about it. */
        if (site !== null) {
            if (anyDriver) {
                notes.unshift(
                    `${site.name}: staffed from everyone on shift, not only this pharmacy's drivers. `
                    + 'Anybody from another counter is marked cover.',
                );
            } else if (onShift.length === 0) {
                notes.unshift(
                    `Nobody from ${site.name} is on shift, so no run has a driver. `
                    + `${all.length} ${all.length === 1 ? 'driver drives' : 'drivers drive'} from here. `
                    + 'Widen to everyone on shift if the work cannot wait.',
                );
            } else {
                notes.unshift(
                    `${site.name}: ${onShift.length} of ${all.length} `
                    + `${all.length === 1 ? 'driver' : 'drivers'} on shift.`,
                );
            }
        }
        if (held.length > 0) {
            notes.push(
                `${held.length} ${held.length === 1 ? 'driver has' : 'drivers have'} no pharmacy assigned `
                + `and ${held.length === 1 ? 'is' : 'are'} not offered by the planner. `
                + 'Give them a counter on the roster screen.',
            );
        }

        res.json({
            serviceDate,
            settings,
            ...proposal,
            /** Parallel to `runs`. A suggestion for the screen to preselect,
             *  never an assignment: nothing is written until the dispatcher
             *  accepts it through POST /runs. */
            suggested: staffing.suggested,
            /** On shift and not needed by this plan. */
            spare: staffing.spare,
            /** Everyone the plan was staffed from, so the screen can say so. */
            roster,
            /** 'onShift' when it was built from people, 'roster' from a list. */
            planningFrom,
            /** The two counts, side by side. Their difference is the thing a
             *  dispatcher acts on: eighteen on the roster and five on shift
             *  at 12:05 is thirteen phone calls. */
            fleet: { onShift: onShift.length, roster: all.length },
            /** The pharmacy this plan is for, or null for the whole day. */
            site,
            /** 'site' is that counter's own drivers; 'anyDriver' is the
             *  widened list the dispatcher asked for; 'all' is the
             *  unscoped whole-day plan. */
            scope: site === null ? 'all' : (anyDriver ? 'anyDriver' : 'site'),
            /** Who was left out, so the screen can say why rather than
             *  present a short list as if it were the whole roster. */
            excluded: {
                /** Active, on this contract, and no pharmacy assigned. */
                held: held.length,
                /** Assigned somewhere else. Zero unless scoped to a site. */
                otherSite: assignable.length - scoped.length,
                /** In scope and not on shift. */
                offShift: scoped.length - scoped.filter((d) => d.onShift).length,
            },
            notes,
        });
    }));

    /* ═══════════════════ SPLITTING ONE COUNTER'S LIST BETWEEN ITS DRIVERS
     *
     * ─────────────────────────────────────────────────────────────────────
     * WHY THIS IS NOT A FLAG ON /propose.
     *
     * /propose answers "how many rounds does this day need": it packs
     * geography first and reports a shortfall when the fleet cannot carry
     * the result. That overflow behaviour is a contract the board depends
     * on and its tests encode it.
     *
     * This answers the dispatcher's other question, the one they have been
     * answering by pasting a list into an external chat assistant: "here
     * are the people on shift at this counter, split today's list between
     * them." The driver count is the number of piles rather than a ceiling,
     * and NOTHING MAY BE LEFT OVER -- the dispatcher ticked these names so
     * that every order would have a driver.
     *
     * Two algorithms behind one endpoint, chosen by a query parameter,
     * would be two sets of rules in one place and a reader unable to tell
     * which one answered them. So: its own pair of routes, its own engine
     * function (balanceAcross), and /propose untouched.
     *
     * ─────────────────────────────────────────────────────────────────────
     * WHAT IT REPLACES, AND WHY THAT MATTERS BEYOND CONVENIENCE.
     *
     * The list currently leaves the building: downloaded, pasted into a
     * third-party assistant with every patient name and address on it, and
     * the clusters pasted back. Doing it here means a day's protected
     * health information stops making that trip. That is the strongest
     * argument for this endpoint and it is worth stating where somebody
     * will read it before deciding to "just use the API again".
     */

    /** STAT is not split. See the note in the handler. */
    const SPLITTABLE = "o.status IN ('ready', 'pending')";

    router.get('/split', dispatch, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const project = req.project!;
        const serviceDate = q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])
            ? q['serviceDate']
            : todayIn(project.timezone);

        /* A SPLIT IS PER COUNTER, always. The whole point is that these
           drivers are standing at this pharmacy; a split across nine of
           them is the whole-day plan, which is what /propose is for. */
        if (!q['site']) {
            res.status(400).json({ error: 'Name the pharmacy to split, with ?site=<code>.', code: 'split.noSite' });
            return;
        }
        const siteRow = await client.execute({
            sql: 'SELECT id, code, name FROM sites WHERE project_id = ? AND code = ?',
            args: [project.id, q['site']],
        });
        const r0 = siteRow.rows[0];
        if (!r0) {
            res.status(400).json({ error: `No pharmacy with the code ${q['site']} on this contract.` });
            return;
        }
        const site = { id: Number(r0['id']), code: String(r0['code']), name: String(r0['name']) };

        /* ─── WHO COULD CARRY IT, WHICH IS THE FIRST HALF OF THE ANSWER
         *
         * Asked WITHOUT `couriers`, this returns the counter's drivers and
         * no rounds. That is not a convenience: the screen has to draw the
         * tick boxes before anybody can tick one, and the alternative was
         * reading them from /runs/propose -- which deliberately strips its
         * roster to what staffProposal takes and therefore does not say
         * who is on shift. A screen that cannot tell would tick nobody, or
         * worse, tick everybody.
         *
         * ON SHIFT, AND MAPPED TO THIS COUNTER. Both halves, and nothing
         * else. The first cut of this offered the counter's drivers plus
         * every floater, on shift or not, with the on-shift ones ticked;
         * on this contract that is thirty-five names in a scrolling box
         * to find the eleven people actually standing at Wheatley this
         * morning. Dispatch asked for the short list, and the short list
         * is the correct one: somebody who has not tapped Go on shift is
         * not carrying a round, and somebody based at another pharmacy is
         * the board's business, not this dialog's.
         *
         * MAPPED MEANS WHAT IT MEANS ON THE BOARD -- home pharmacy, or
         * this counter in `alsoCovers`. Two definitions of the same word
         * is how two screens start disagreeing about the same driver.
         *
         * THE ONE CONCESSION, and it is to an unconfigured contract
         * rather than to convenience: if nobody is mapped here at all,
         * the drivers on shift who are mapped NOWHERE are offered, and
         * `unmapped` says so, so the screen can admit what it is showing.
         * Without that, a roster loaded before anybody set home
         * pharmacies -- which is exactly where UH stands -- opens an
         * empty dialog and the day's list cannot be split at all. A
         * driver mapped to a DIFFERENT counter is never offered. */
        const rosterRows = await client.execute({
            sql: `SELECT u.username, u.name,
                         json_extract(m.settings, '$.homeSiteId') AS home_site_id,
                         json_extract(m.settings, '$.alsoCovers') AS also_covers,
                         CASE WHEN sh.id IS NULL THEN 0 ELSE 1 END AS on_shift
                    FROM users u
                    JOIN memberships m ON m.user_id = u.id AND m.project_id = ?
                    LEFT JOIN shifts sh ON sh.courier_username = u.username
                         AND sh.project_id = ? AND sh.ended_at IS NULL
                   WHERE u.status = 'active' AND m.role IN ('courier', 'lead')
                   ORDER BY u.name`,
            args: [project.id, project.id],
        });
        const everyone = rosterRows.rows.map((r) => {
            const covers = coverList(r['also_covers']);
            const homeSiteId = r['home_site_id'] === null || r['home_site_id'] === undefined
                ? null : Number(r['home_site_id']);
            return {
                username: String(r['username']),
                name: String(r['name']),
                homeSiteId,
                onShift: Number(r['on_shift']) === 1,
                mapped: homeSiteId === site.id || covers.includes(site.id),
                placed: homeSiteId !== null || covers.length > 0,
            };
        });
        const here = everyone.filter((d) => d.mapped && d.onShift);
        const loose = everyone.filter((d) => !d.placed && d.onShift);
        const offered = here.length > 0 ? here : loose;

        const picked = String(q['couriers'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (picked.length === 0) {
            res.json({
                serviceDate,
                site,
                drivers: [...offered].sort((a, b) => a.name.localeCompare(b.name))
                    .map((d) => ({
                        username: d.username, name: d.name,
                        homeSiteId: d.homeSiteId, onShift: d.onShift,
                    })),
                /** True when none of them is mapped here and the screen is
                 *  showing drivers who are mapped to no counter at all. */
                unmapped: here.length === 0 && loose.length > 0,
                /** This counter's own drivers who have not started a shift:
                 *  the number the screen needs to explain a short list. */
                restingHere: everyone.filter((d) => d.mapped && !d.onShift).length,
                rounds: [],
                urgent: [],
                notes: [],
            });
            return;
        }

        const chosen = everyone.filter((d) => picked.includes(d.username));
        const unknown = picked.filter((u) => !chosen.some((d) => d.username === u));
        if (unknown.length > 0) {
            res.status(400).json({
                error: `Not drivers on this contract: ${unknown.join(', ')}.`,
                code: 'split.notDrivers',
            });
            return;
        }
        const drivers: RosterDriver[] = chosen.map((d) => ({
            username: d.username, name: d.name, homeSiteId: d.homeSiteId,
        }));
        const offShift = chosen.filter((d) => !d.onShift).map((d) => d.name);

        /* ─────────── THE ADDRESSES ARE LOOKED UP FIRST, NOT HOPED FOR
         *
         * A ROUND IS DRIVEN IN DRIVING ORDER OR IT IS NOT CLUSTERED. That
         * is the whole point of the feature and it is not a preference:
         * dispatch's old routine sent the day's list to an outside
         * assistant precisely to get stops ordered by proximity, and a
         * replacement that hands three drivers a list sorted by deadline
         * has replaced nothing.
         *
         * Until today this depended on an administrator pressing "Look up
         * that day" on Pickup locations before anybody clustered. Nobody
         * did -- there is no reason they would, the two screens have
         * nothing to do with each other -- so every round on the contract
         * came out in deadline order while the dialog explained itself
         * politely. A step that has to be remembered is not a feature.
         *
         * SO THE CLUSTERER DOES IT. Any delivery on this day with no point
         * is looked up here, before the split is worked out, and the
         * coordinates are read back from the rows below.
         *
         * IT IS A WRITE IN A GET, AND THAT IS DELIBERATE. The sentence at
         * the top of this handler -- nothing is assigned until Assign --
         * still holds exactly: no run is created, no order moves, no
         * courier is given anything. What is written is a cached
         * coordinate for an address, which is the same write the button
         * made and is invisible to everyone except the router.
         *
         * IT COSTS ALMOST NOTHING TO REPEAT. Only rows with no point are
         * looked up, and the lookup caches by address underneath, so a
         * dispatcher who clusters four times pays for the first pass. The
         * daily ceiling still stops a runaway.
         *
         * A FAILURE HERE IS NOT A FAILURE OF THE SPLIT. If the provider is
         * down or the ceiling is reached, the stops that have points keep
         * them, the rest fall back to deadline order, and the note below
         * says which. Refusing to cluster at all because an address could
         * not be found would leave a dispatcher with no rounds and a van
         * waiting.
         */
        if (patientAddresses && lookup) {
            try {
                /* THIS COUNTER ONLY. The dispatcher is waiting on this
                   request; the other eight pharmacies' deliveries are not
                   in the split and are not theirs to wait for. */
                await locateDeliveries({
                    client, lookup, projectId: project.id, serviceDate, siteId: site.id,
                });
            } catch {
                /* Swallowed on purpose; see above. The fallback below
                   reports what is still missing, which is the thing the
                   dispatcher can act on. */
            }
        }

        /* Unassigned only, same rule and same reason as /propose: an order
           already on a run belongs to a courier who may have collected it,
           and handing it to somebody else is how a package ends up in two
           places. */
        const rs = await client.execute({
            sql: `SELECT o.id, o.site_id, o.zip, o.zone, o.due_at, o.service_type, o.lat, o.lng
                    FROM orders o
                   WHERE o.project_id = ? AND o.service_date = ? AND o.site_id = ?
                     AND ${SPLITTABLE}
                     AND NOT EXISTS (
                           SELECT 1 FROM run_stops rs
                            JOIN runs r ON r.id = rs.run_id
                            WHERE rs.order_id = o.id AND r.status != 'cancelled')
                   ORDER BY o.id`,
            args: [project.id, serviceDate, site.id],
        });
        const all: Clusterable[] = rs.rows.map((r) => ({
            id: Number(r['id']),
            siteId: Number(r['site_id']),
            zip: String(r['zip'] ?? ''),
            zone: r['zone'] === null || r['zone'] === undefined ? null : Number(r['zone']),
            dueAt: r['due_at'] === null || r['due_at'] === undefined ? null : String(r['due_at']),
            serviceType: String(r['service_type'] ?? 'scheduled'),
            /* Already selected for the sequencing step below; carried onto
               the row now because the clustering engine uses it too. */
            lat: r['lat'] === null || r['lat'] === undefined ? null : Number(r['lat']),
            lng: r['lng'] === null || r['lng'] === undefined ? null : Number(r['lng']),
        }));

        /* STAT IS HELD BACK RATHER THAN SPLIT, and this is the one place
           the split declines to carry everything.

           A STAT has one hour from pickup as well as two from the request.
           Dropped into an evenly-sized round it breaches the inner clock on
           the way to the eleventh stop, and it does so invisibly because
           the round as a whole still looks on time. That is cluster.ts's
           oldest rule and this endpoint does not get to overrule it.

           They are RETURNED, not silently dropped: the screen lists them so
           the dispatcher gives them their own short runs. */
        const urgent = all.filter((o) => o.serviceType === 'stat');
        const standard = all.filter((o) => o.serviceType !== 'stat');

        const settings = {
            drivers: drivers.length,
            maxShareAboveMean: Number.isFinite(Number(q['maxShareAboveMean']))
                && Number(q['maxShareAboveMean']) >= 0 && Number(q['maxShareAboveMean']) <= 3
                ? Number(q['maxShareAboveMean']) : 0.25,
            maxSpreadMiles: Number.isFinite(Number(q['maxSpreadMiles']))
                && Number(q['maxSpreadMiles']) > 0 && Number(q['maxSpreadMiles']) <= 200
                ? Number(q['maxSpreadMiles']) : DEFAULT_CLUSTER_SETTINGS.maxSpreadMiles,
            maxSitesPerRun: DEFAULT_CLUSTER_SETTINGS.maxSitesPerRun,
            /* ── THE FLOOR UNDER A ROUND. See balanceByRoad, which does the
               folding and explains why this is not about pay.
               ?minStopsPerRun=0 turns it off for a comparison. */
            minStopsPerRun: Number.isFinite(Number(q['minStopsPerRun']))
                && Number(q['minStopsPerRun']) >= 0 && Number(q['minStopsPerRun']) <= 100
                ? Math.floor(Number(q['minStopsPerRun'])) : DEFAULT_MIN_STOPS_PER_RUN,
        };

        /* THE PHARMACY'S OWN POINT, READ BEFORE THE SPLIT RATHER THAN
           AFTER IT. Everything is measured from where the driver collects:
           the solver needs it as the depot, and the per-round sequencing
           below needs the same value. It used to be read further down,
           when only the sequencing wanted it. */
        const originRow = await client.execute({
            sql: 'SELECT lat, lng FROM sites WHERE project_id = ? AND id = ?',
            args: [project.id, site.id],
        });
        const o0 = originRow.rows[0];
        const origin = o0 && o0['lat'] !== null && o0['lng'] !== null
            ? { lat: Number(o0['lat']), lng: Number(o0['lng']) }
            : null;

        /* ─── WHICH ENGINE DECIDES WHO CARRIES WHAT.
         *
         * Google when it can: it sees every doorstep, where balanceAcross
         * sees ZIP centres and treats all 55 of a day's 78207 deliveries as
         * one point. That is the whole reason this was asked for -- a
         * driver finishing stops that are near each other rather than stops
         * that share a postcode.
         *
         * THE ZIP ENGINE IS NOT A LEGACY PATH, it is the fallback, and it
         * has to stay because it can do something the solver cannot: carry
         * a stop whose address never resolved. Routing unconfigured, slow,
         * refusing, or one stop without a point, and the dispatcher still
         * gets a split -- with a sentence saying which engine produced it,
         * because two differently-arrived-at answers that look identical on
         * screen are worse than one.
         *
         * ?clustering=zip forces the old one, for comparing them on a real
         * list without turning anything off. */
        const points = await zipPointMap(client, project.id, serviceDate);
        let balance = balanceAcross(standard, settings, points);
        let engine: 'zip' | 'road' = 'zip';

        /* ─── WHICH ENGINE DECIDES WHO CARRIES WHAT.
         *
         * THE DOORSTEP ENGINE, FROM 15 DECEMBER 2026. Asked for in those
         * words: use the AWS geolocation we already have and not the
         * Google Maps API.
         *
         * What changed is not which function runs -- it is still
         * balanceAcross -- but what it measures. Until now it read ZIP
         * centres, so a day's fifty-five deliveries to 78207 were one
         * point and a round holding all of them measured a width of zero.
         * It now measures the doorsteps AWS Location found, falling back
         * to the ZIP centre only for an address not yet geocoded. That
         * was the entire reason the road engine was reached for: a driver
         * finishing stops near each other rather than stops that share a
         * postcode. The ZIP engine can see that now.
         *
         * WHY THIS IS THE DEFAULT AND GOOGLE IS NOT ANY MORE. Google was
         * preferred because it was the only thing that saw doorsteps.
         * That is no longer true, and the remaining differences favour
         * this one: it is free, it has no quota and no outage, it carries
         * a stop whose address never resolved, and it keeps patient
         * addresses inside an AWS account covered by the BAA confirmed on
         * 20 November. In production routing has read "off -- not
         * configured" throughout, so this is also what has actually been
         * running.
         *
         * ?clustering=road still reaches the solver, for comparing the
         * two on a real list without turning anything back on. Nothing
         * calls it by default, and nothing here calls it at all unless a
         * dispatcher asks by name. */
        if (q['clustering'] === 'road') {
            /* ── THE SILENT SKIP, WHICH WAS THE WORST OF THE THREE.
             *
             * 29 November 2026. Routing was configured, a dispatcher
             * pressed Cluster, and /health still read "nothing routed
             * yet" -- because the condition was an `if` with no `else`,
             * so the two ways of not running it produced a ZIP split and
             * no explanation anywhere. Asking for road and silently not
             * getting it is still the worst outcome, so both arms speak. */
            if (!optimizer.available) {
                balance.notes.unshift(
                    'Driving-distance clustering was asked for and is not available. '
                    + `${optimizer.reason ?? 'Routing is not configured.'} `
                    + 'Split by doorstep distance instead.',
                );
            } else if (origin === null) {
                balance.notes.unshift(
                    'Driving-distance clustering was asked for and could not run: '
                    + `${site.name} has no map point, and every distance there is measured `
                    + 'from the pharmacy the list was collected at. '
                    /* AND IT NAMES THE FIX. "Split by ZIP" is not actionable;
                       "look the pharmacy up" is a minute's work for somebody,
                       and this sentence was dropped once already while the
                       message was being reworded -- a test caught it. */
                    + 'Look the pharmacy up and the same list splits by road. '
                    + 'Split by doorstep distance instead.',
                );
            } else {
                try {
                    balance = await balanceByRoad(
                        standard,
                        {
                            drivers: settings.drivers,
                            maxSpreadMiles: settings.maxSpreadMiles,
                            minStopsPerRun: settings.minStopsPerRun,
                        },
                        { optimizer, depot: origin },
                    );
                    engine = 'road';
                } catch (err) {
                    if (err instanceof RoadClusterError) {
                        balance.notes.unshift(
                            `Split by doorstep distance instead of by driving distance. ${err.message}`,
                        );
                    } else {
                        req.log?.warn('split by road failed, fell back to zip', {
                            error: err instanceof Error ? err.message : String(err),
                        });
                        balance.notes.unshift(
                            'Split by doorstep distance instead of by driving distance, '
                            + 'because the routing service did not answer.',
                        );
                    }
                }
            }
        }

        /* ── HOW LONG EACH ROUND WILL TAKE, FROM WHAT ROUNDS ACTUALLY TAKE.
         *
         * Asked for on 29 November 2026 after a split put 35 stops on one
         * driver: a dispatcher looking at that column needs to know it is
         * a nine-hour day before they press Assign, not afterwards.
         *
         * MEASURED, NOT ASSUMED, and that distinction is the whole reason
         * this reuses eta.ts rather than inventing an average speed and a
         * minutes-per-drop. minutesPerStop is the MEDIAN GAP between one
         * completed stop and the next over the last 28 days of this
         * project's real deliveries -- so the driving between stops, the
         * parking, the walk to the door and the signature are all already
         * inside it, measured on these roads by these drivers.
         *
         * THE SAME NUMBER THE PORTAL QUOTES PATIENTS. Two different
         * answers to "how long does a stop take" in one system is how a
         * dispatcher and a pharmacist end up disagreeing about the same
         * round, so this is the identical cached median, not a second
         * calculation that happens to agree today.
         *
         * NULL RATHER THAN A GUESS when there are fewer than eight
         * completed stops to learn from. eta.ts refuses in that case and
         * so does this: a dispatcher reading "not known" is better served
         * than one reading a confident figure derived from nothing.
         *
         * ── AND IT LEARNED THE MILES ON 29 NOVEMBER 2026, SAME DAY.
         *
         * The first version was stops x median and nothing else, which is
         * blind to how spread a round is. On a ten-driver split of the
         * same 168 deliveries it read 2h 49m against a round of 13 stops
         * covering 57.7 straight-line miles -- perhaps seventy by road,
         * two and a half hours of driving before a doorstep. Wrong by
         * half, and wrong on the one round where somebody misses a
         * deadline.
         *
         * roundCost reads the same history as two numbers instead of one:
         * what a stop costs with no distance in it (the median over legs
         * under four tenths of a mile) and how fast the miles go (the
         * median speed over legs above a mile and a half). A round is then
         * its stops times the first plus its miles over the second. Both
         * straight-line, like the round being measured, so the road's
         * detours are already inside the speed rather than applied as a
         * made-up factor.
         *
         * STOPS x MEDIAN IS STILL THE FALLBACK and the response says which
         * was used. A new project has no legs to learn from, and a figure
         * nobody can source is how the last version came to be believed. */
        const now = new Date();
        const cost = await roundCost(client, project.id, now);
        const perStopMinutes = await cachedMinutesPerStop(client, project.id, now);

        /* Names onto rounds through the same function the board planner
           uses, so "whose pharmacy is this" is decided in one place. */
        const staffing = staffProposal(balance.rounds.map((r) => r.run), drivers);

        /* ─── AND THE ORDER TO DRIVE EACH ROUND IN
         *
         * Clustering answers WHO carries which stops. It does not answer
         * what order they drive them in, and until now nothing did: the
         * rounds came out of runOf() sorted by deadline, the apply wrote
         * run_stops in exactly that order, and the spreadsheet a driver
         * was handed zig-zagged across Bexar County in due-time sequence.
         * That is the half of "cluster by nearest neighbour to reduce
         * drive time" that was never built.
         *
         * NEAREST-NEIGHBOUR FROM THE PHARMACY, per round, using the
         * router that has been sitting in sequencing.ts unused because it
         * needs a point on every stop and delivery addresses had none
         * until the BAA landed on 20 November.
         *
         * IT REFUSES RATHER THAN DEGRADES. One stop without coordinates
         * and the whole round falls back to deadline order. A route that
         * is geographic for nine stops out of ten is worse than one that
         * is not: the dispatcher believes the drive is solved and it is
         * not. That rule is sequencing.ts's and this does not overrule
         * it -- it just catches the refusal and says which rounds it hit.
         *
         * NEAREST-NEIGHBOUR IGNORES DEADLINES, which is why STAT is held
         * out of this split entirely and why the note below says to check
         * the due times. A greedy route can put the tightest stop last
         * because it happens to be furthest. */
        const stopOf = new Map<number, SequenceStop>(rs.rows.map((r) => [Number(r['id']), {
            orderId: Number(r['id']),
            lat: r['lat'] === null || r['lat'] === undefined ? null : Number(r['lat']),
            lng: r['lng'] === null || r['lng'] === undefined ? null : Number(r['lng']),
            dueAt: r['due_at'] === null || r['due_at'] === undefined ? null : String(r['due_at']),
            zip: String(r['zip'] ?? ''),
        }]));

        let droveBy = 0;
        let dueBy = 0;
        let refusal: string | null = null;
        const ordered = balance.rounds.map((r) => {
            const stops = r.run.orderIds
                .map((id) => stopOf.get(id))
                .filter((x): x is SequenceStop => x !== undefined);
            try {
                /* ── GROUPED, NOT PLAIN NEAREST, SINCE 29 NOVEMBER 2026.
                 *
                 * Same greedy walk, taken over postcodes rather than over
                 * stops: clear a ZIP before leaving it, then go to the
                 * nearest ZIP from where that left you. Plain nearest
                 * crosses between interleaved postcodes repeatedly, which
                 * costs almost no mileage and a great deal of time.
                 * sequencing.ts has the full argument. */
                const out = sequenceStops(stops, origin, 'grouped');
                droveBy += 1;
                return { orderIds: out.orderIds, ordering: 'grouped' as const, driveMiles: out.estimatedMiles };
            } catch (err) {
                if (!(err instanceof SequencingError)) throw err;
                /* The first refusal, not a list of identical ones: every
                   round on a day with no coordinates refuses for the same
                   reason and the dispatcher only needs it once. */
                if (refusal === null) refusal = err.message;
                dueBy += 1;
                const out = sequenceStops(stops, origin, 'due');
                return { orderIds: out.orderIds, ordering: 'due' as const, driveMiles: null };
            }
        });

        const notes = [...balance.notes, ...staffing.notes];
        if (droveBy > 0) {
            notes.push(
                `${droveBy} ${droveBy === 1 ? 'round is' : 'rounds are'} in driving order, nearest stop first `
                + 'from the pharmacy. That ordering takes no account of deadlines, so check the due times '
                + 'before the round goes out.',
            );
        }
        if (dueBy > 0 && refusal !== null) {
            notes.push(
                `${dueBy} ${dueBy === 1 ? 'round is' : 'rounds are'} in deadline order instead of driving `
                + `order. ${refusal}`,
            );
        }
        if (offShift.length > 0) {
            notes.unshift(
                `${offShift.length} of the ticked ${offShift.length === 1 ? 'driver is' : 'drivers are'} `
                + `not on shift: ${offShift.join(', ')}. They can still be given a round, but nobody `
                + 'has told us they have started.',
            );
        }
        if (urgent.length > 0) {
            notes.unshift(
                `${urgent.length} STAT ${urgent.length === 1 ? 'delivery is' : 'deliveries are'} not in `
                + 'this split. A STAT has one hour from pickup and cannot hold that inside a full round: '
                + `give ${urgent.length === 1 ? 'it its' : 'them their'} own short run.`,
            );
        }
        if (points.size === 0) {
            notes.push(
                /* IT SAID "by zone and size", and that was not true. Zone
                   is proposeRuns's rule, on the board. This path groups
                   strictly by (pharmacy, ZIP) and places those groups by
                   distance between ZIP centres -- so with no centres
                   loaded there is no geography in it at all, only even
                   weight. Saying "zone" implied a proximity rule that was
                   not running. */
                'No ZIP centres are loaded, so this split is by ZIP and size only — nothing in it '
                + 'measures distance. Load the ZIP centres and the same list splits by proximity.',
            );
        }

        res.json({
            serviceDate,
            site,
            settings,
            /** Everyone who could have been ticked, with their shift state,
             *  so the screen does not have to ask again to redraw. */
            drivers: [...offered].sort((a, b) => a.name.localeCompare(b.name))
                .map((d) => ({
                    username: d.username, name: d.name,
                    homeSiteId: d.homeSiteId, onShift: d.onShift,
                })),
            chosen: drivers,
            /** Parallel arrays, as /propose does it: rounds[i] is offered to
             *  suggested[i]. A suggestion, never an assignment -- nothing is
             *  written until POST /runs/split/apply. */
            rounds: balance.rounds.map((r, i) => ({
                /* IN DRIVING ORDER where there was one. /split/apply writes
                   run_stops in the order it is given, so this array is the
                   sequence the driver's phone and spreadsheet will show. */
                orderIds: ordered[i]!.orderIds,
                stops: ordered[i]!.orderIds.length,
                /** 'nearest' = driving order, 'due' = by deadline. */
                ordering: ordered[i]!.ordering,
                /** Straight-line miles for the whole round, nearest only. */
                driveMiles: ordered[i]!.driveMiles,
                /** Minutes the whole round is likely to take: the stops
                 *  at this project's measured service time plus its own
                 *  miles at the measured speed, or stops x median where
                 *  there is not enough history to separate the two. Null
                 *  when there is neither. */
                estimatedMinutes: cost !== null
                    ? roundMinutes(cost, ordered[i]!.orderIds.length, ordered[i]!.driveMiles)
                    : (perStopMinutes === null
                        ? null
                        : Math.round(ordered[i]!.orderIds.length * perStopMinutes)),
                zips: r.run.zips,
                siteIds: r.run.siteIds,
                earliestDueAt: r.run.earliestDueAt,
                spreadMiles: r.spreadMiles === null ? null : Math.round(r.spreadMiles * 10) / 10,
                stretched: r.stretched,
                courier: staffing.suggested[i] ?? null,
            })),
            /** Held back on purpose. See the note in the handler. */
            urgent: urgent.map((o) => o.id),
            /** The median that the hours above are built from, so the
             *  screen can say what the estimate rests on rather than
             *  presenting it as arithmetic from nowhere. */
            minutesPerStop: perStopMinutes,
            /** What the hours were actually built from. 'measured' counts
             *  the round's own miles; 'per-stop' is the older stops x
             *  median, used where there is too little history to separate
             *  a doorstep from a drive; 'none' is no estimate at all. */
            hoursBasis: cost !== null
                ? 'measured' as const
                : (perStopMinutes === null ? 'none' as const : 'per-stop' as const),
            /** Only for the screen's explanation, never a promise. */
            stopMinutes: cost?.serviceMinutes ?? null,
            milesPerHour: cost === null ? null : Math.round(cost.milesPerHour * 10) / 10,
            /**
             * WHICH ENGINE PRODUCED THIS SPLIT: 'road' is Google, seeing
             * every doorstep; 'zip' groups by postcode and places the
             * groups by distance between ZIP centres.
             *
             * COMPUTED SINCE THE ROAD ENGINE SHIPPED AND NOT SENT UNTIL
             * NOW, which is most of why 29 November went the way it did.
             * The handler's own comment says a split should come "with a
             * sentence saying which engine produced it, because two
             * differently-arrived-at answers that look identical on screen
             * are worse than one" -- and then the value stayed in a local
             * variable and the screen showed neither.
             */
            engine,
            notes,
        });
    }));

    const ApplySplit = z.object({
        serviceDate: isoDate,
        siteId: z.number().int().positive(),
        rounds: z.array(z.object({
            courierUsername: z.string().trim().min(1).max(80),
            orderIds: z.array(z.number().int().positive()).min(1),
        })).min(1).max(60),
    });

    /* WHAT THE CLIENT SENDS IS CHECKED, NOT TRUSTED.
     *
     * The browser posts back the split it was shown, which is convenient
     * and is also a request that could name any order and any courier. So
     * every order is re-read here against the project, the pharmacy, the
     * service date and the unassigned rule, and every courier against the
     * roster. A round that fails takes nothing with it: the check runs over
     * the whole body before a single run is created.
     *
     * Re-deriving the split server-side instead was the alternative. It
     * would be safe in the same way and would quietly disagree with what
     * the dispatcher accepted whenever the data moved underneath them --
     * an order imported in the intervening minute lands in a different
     * round than the one on screen. Validating what they accepted keeps
     * the screen and the result the same thing. */
    router.post('/split/apply', dispatch, wrap(async (req, res) => {
        const body = parse(ApplySplit, req.body, res);
        if (!body) return;
        const project = req.project!;

        const seen = new Set<number>();
        for (const round of body.rounds) {
            for (const id of round.orderIds) {
                if (seen.has(id)) {
                    res.status(400).json({
                        error: `Delivery ${id} is on two rounds. One driver per stop.`,
                        code: 'split.duplicateOrder',
                    });
                    return;
                }
                seen.add(id);
            }
        }

        for (const round of body.rounds) {
            if (!(await courierIsMember(project.id, round.courierUsername))) {
                res.status(400).json({
                    error: `${round.courierUsername} is not a driver on this contract.`,
                    code: 'split.notDrivers',
                });
                return;
            }
        }

        const ids = [...seen];
        const check = await client.execute({
            sql: `SELECT o.id
                    FROM orders o
                   WHERE o.project_id = ? AND o.service_date = ? AND o.site_id = ?
                     AND ${SPLITTABLE}
                     AND NOT EXISTS (
                           SELECT 1 FROM run_stops rs
                            JOIN runs r ON r.id = rs.run_id
                            WHERE rs.order_id = o.id AND r.status != 'cancelled')
                     AND o.id IN (${ids.map(() => '?').join(',')})`,
            args: [project.id, body.serviceDate, body.siteId, ...ids],
        });
        const ok = new Set(check.rows.map((r) => Number(r['id'])));
        const stale = ids.filter((id) => !ok.has(id));
        if (stale.length > 0) {
            res.status(409).json({
                error: `${stale.length} ${stale.length === 1 ? 'delivery has' : 'deliveries have'} changed `
                    + 'since this split was worked out — assigned to somebody else, cancelled, or moved. '
                    + 'Nothing was created. Cluster again.',
                code: 'split.stale',
                orderIds: stale,
            });
            return;
        }

        const siteRow = await client.execute({
            sql: 'SELECT name FROM sites WHERE project_id = ? AND id = ?',
            args: [project.id, body.siteId],
        });
        const siteName = String(siteRow.rows[0]?.['name'] ?? '');

        const created: unknown[] = [];
        const rejected: unknown[] = [];
        for (const [n, round] of body.rounds.entries()) {
            const rs = await client.execute({
                sql: `INSERT INTO runs (project_id, courier_username, service_date, label, notes, created_by)
                      VALUES (?, ?, ?, ?, '', ?) RETURNING *`,
                args: [
                    project.id, round.courierUsername, body.serviceDate,
                    `${siteName} ${n + 1}`.slice(0, 80), actorOf(req),
                ],
            });
            const run = Object.fromEntries(Object.entries(rs.rows[0]!)) as unknown as RunRow;

            let sequence = 1;
            for (const orderId of round.orderIds) {
                /* The same path a dispatcher's own click takes: it writes
                   the custody event first and refuses a transition the
                   order does not allow, so a run cannot hold an order that
                   does not believe it is assigned. */
                const result = await addStop(req, run, orderId, sequence);
                if (result.ok) sequence += 1; else rejected.push(result.body);
            }
            created.push({ ...presentRun(run), stops: await stopsOf(project.id, Number(run.id)) });
        }

        /* ── WHAT THE PATIENTS WERE TOLD, COUNTED RATHER THAN DONE HERE.
         *
         * The texts went out one stop at a time as the loop above ran:
         * addStop records an `assigned` custody event, and that is where
         * the notice is queued now -- see the end of recordOrderEvent in
         * order-events.ts for why it belongs at the event and not here.
         * This handler queued them itself for about an hour on 22 November
         * 2026, which worked and was half a feature: a dispatcher moving
         * one stop by hand never comes through split/apply, and those
         * patients were silently skipped.
         *
         * So this only reports. Two counts rather than a running total,
         * because the number dispatch want after clustering a day is "how
         * many of these patients are being told", not "how many rows did
         * that particular call insert" -- and with the hook upstream those
         * two answers are different, the second one always being nought.
         *
         * NO PHONE IS THE OTHER HALF AND IT IS THE USEFUL ONE. A patient
         * the pharmacy sent us with no number is a person who will not be
         * told, and that is a thing somebody at the counter can fix if they
         * ever hear about it. */
        const toldRs = await client.execute({
            sql: `SELECT COUNT(*) AS n FROM patient_messages
                   WHERE project_id = ? AND kind = 'delivery_today'
                     AND order_id IN (${ids.map(() => '?').join(',')})`,
            args: [project.id, ...ids],
        });
        const noPhoneRs = await client.execute({
            sql: `SELECT COUNT(*) AS n FROM orders
                   WHERE project_id = ? AND delivery_kind = 'patient'
                     AND TRIM(COALESCE(recipient_phone, '')) = ''
                     AND id IN (${ids.map(() => '?').join(',')})`,
            args: [project.id, ...ids],
        });
        const texted = {
            queued: Number(toldRs.rows[0]?.['n'] ?? 0),
            noPhone: Number(noPhoneRs.rows[0]?.['n'] ?? 0),
        };

        /* ── THE OLD COMMENT, KEPT FOR WHY THIS MOMENT MATTERS AT ALL.
         *
         * Until 22 November 2026 a patient's text came from a sweep between
         * 7am and noon, and said "today, 9am-5pm" because at 7am that was
         * genuinely all anybody knew. Here the round exists: the delivery
         * has a driver, so the message can name them.
         *
         * AFTER the stops are written and after the audit row, deliberately.
         * A text is the one thing in this handler that cannot be taken back
         * -- the runs can be deleted and the stops reassigned, and eight
         * hundred people cannot be un-texted -- so nothing is sent until
         * the thing it describes is actually on the board.
         *
         * NEVER THROWS, and the response does not depend on it. A clustering
         * run that worked is not undone by a message that was not queued,
         * and queueRoundNotices swallows its own failures for that reason.
         * What it returns is reported below rather than logged, because
         * "how many patients did that tell" is a question dispatch will
         * have the first morning this is switched on.
         *
         * ONLY THE ORDERS THIS CALL PLACED, which is what `ids` is. */

        await req.audit('run.split', 'site', String(body.siteId), {
            serviceDate: body.serviceDate,
            rounds: body.rounds.length,
            stops: ids.length,
            couriers: body.rounds.map((r) => r.courierUsername),
            rejected: rejected.length,
            /* Counts only. A phone number is never written to the trail. */
            texted: texted.queued,
            noPhone: texted.noPhone,
        });

        res.status(201).json({ runs: created, rejected, texted });
    }));

    router.get('/', readers, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const where: string[] = ['r.project_id = ?'];
        const args: InValue[] = [req.project!.id];

        if (q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])) { where.push('r.service_date = ?'); args.push(q['serviceDate']); }
        if (q['status']) { where.push('r.status = ?'); args.push(String(q['status'])); }
        if (q['courierUsername']) { where.push('r.courier_username = ?'); args.push(String(q['courierUsername'])); }
        // A courier sees their own runs and nothing else. Last, so nothing above widens it.
        if (isCourier(req)) { where.push('r.courier_username = ?'); args.push(actorOf(req)); }

        const rs = await client.execute({
            sql: `SELECT r.*, (SELECT COUNT(*) FROM run_stops s WHERE s.run_id = r.id) AS stop_count
                  FROM runs r WHERE ${where.join(' AND ')}
                  ORDER BY r.service_date DESC, r.id DESC LIMIT 200`,
            args,
        });
        res.json(rs.rows.map((r) => ({
            ...presentRun(Object.fromEntries(Object.entries(r)) as unknown as RunRow),
            stopCount: Number(r['stop_count']),
        })));
    }));

    /* Everything the courier app needs in one request: their runs for today,
     * the stops in sequence, and the number to call if something goes wrong.
     * Declared before /:id so "mine" is not read as an id. A phone on
     * cellular should not make three round trips to show one screen. */
    router.get('/mine', readers, wrap(async (req, res) => {
        const project = req.project!;
        const q = req.query as Record<string, string | undefined>;
        const serviceDate = q['serviceDate'] && /^\d{4}-\d{2}-\d{2}$/.test(q['serviceDate'])
            ? q['serviceDate']
            : todayIn(project.timezone);
        const username = actorOf(req);

        const rs = await client.execute({
            sql: `SELECT * FROM runs WHERE project_id = ? AND service_date = ? AND courier_username = ?
                    AND status != 'cancelled' ORDER BY id`,
            args: [project.id, serviceDate, username],
        });
        const runs = [];
        for (const r of rs.rows) {
            const run = Object.fromEntries(Object.entries(r)) as unknown as RunRow;
            runs.push({ ...presentRun(run), stops: await stopsOf(project.id, Number(run.id)) });
        }

        const { dispatch } = resolveSettings(project.settings);
        if (runs.length > 0) {
            await req.audit('run.read', 'run', runs.map((r) => r.id).join(','), { stops: runs.reduce((n, r) => n + r.stops.length, 0) });
        }
        /* Whether the phone may draw a map in place, answered once for the
           whole screen rather than per stop. It is a property of this
           installation, not of an address, and asking per stop would mean a
           run of twenty stops rendering twenty buttons that cannot yet say
           whether they are buttons or links. See modules/uh/directions.ts. */
        const directions = { embed: getConfig().geo.embedMaps && Boolean(getConfig().geo.googleApiKey) };
        res.json({ serviceDate, timezone: project.timezone, courierUsername: username, runs, dispatch, directions });
    }));

    /* What this courier has already done, by day.
     *
     * DECLARED BEFORE '/:id', or Express reads "history" as a run id. Same
     * reason '/mine' sits above it.
     *
     * A courier sees their own work and nobody else's: the username comes
     * from the session, never from the query string, so there is no
     * parameter to change. An administrator asking about a particular driver
     * uses the reports screen, which is a different question with different
     * access. Getting this wrong would turn a driver's history page into a
     * way to read every patient every other driver delivered to.
     *
     * Delivered and failed only. Anything still open belongs on Today, and a
     * history that quietly included live work would double-count the day.
     */
    router.get('/history', readers, wrap(async (req, res) => {
        const project = req.project!;
        const q = req.query as Record<string, string | undefined>;
        const ymd = /^\d{4}-\d{2}-\d{2}$/;
        const today = todayIn(project.timezone);
        const to = q['to'] && ymd.test(q['to']) ? q['to'] : today;
        /* Thirty days back by default: long enough to answer "did I deliver
           that one", short enough not to hand a phone a year of addresses. */
        const from = q['from'] && ymd.test(q['from'])
            ? q['from']
            : new Date(Date.parse(to + 'T00:00:00Z') - 29 * 86400000).toISOString().slice(0, 10);
        const username = actorOf(req);

        const rs = await client.execute({
            sql: `SELECT o.id, o.service_date, o.service_type, o.status, o.recipient_name,
                         o.address_line, o.city, o.zip, o.delivered_at, o.arrived_at, o.due_at,
                         o.failure_reason, s.name AS site_name
                    FROM orders o
                    LEFT JOIN sites s ON s.id = o.site_id
                   WHERE o.project_id = ? AND o.assigned_to_username = ?
                     AND o.status IN ('delivered', 'failed')
                     AND o.service_date BETWEEN ? AND ?
                   ORDER BY o.service_date DESC, o.delivered_at DESC, o.id DESC`,
            args: [project.id, username, from, to],
        });

        const byDate = new Map<string, Array<Record<string, unknown>>>();
        for (const r of rs.rows) {
            const date = String(r['service_date']);
            const stop = {
                orderId: Number(r['id']),
                serviceType: String(r['service_type']),
                status: String(r['status']),
                recipientName: String(r['recipient_name'] ?? ''),
                address: [r['address_line'], r['city'], r['zip']].filter(Boolean).join(', '),
                siteName: r['site_name'] === null ? null : String(r['site_name']),
                deliveredAt: r['delivered_at'] === null ? null : String(r['delivered_at']),
                /* On time is measured at arrival, not at handover, the same
                   as evaluateSla: a courier at the door by the deadline was
                   on time even if the conversation ran long. */
                onTime: r['due_at'] === null || (r['arrived_at'] ?? r['delivered_at']) === null
                    ? null
                    : Date.parse(String(r['arrived_at'] ?? r['delivered_at'])) <= Date.parse(String(r['due_at'])),
                failureReason: r['failure_reason'] === null ? null : String(r['failure_reason']),
            };
            const list = byDate.get(date);
            if (list) list.push(stop); else byDate.set(date, [stop]);
        }

        const days = [...byDate.entries()].map(([date, stops]) => ({
            date,
            delivered: stops.filter((x) => x['status'] === 'delivered').length,
            failed: stops.filter((x) => x['status'] === 'failed').length,
            onTime: stops.filter((x) => x['onTime'] === true).length,
            stops,
        }));

        const all = days.flatMap((d) => d.stops);
        const measured = all.filter((x) => x['onTime'] !== null);
        res.json({
            from,
            to,
            timezone: project.timezone,
            courierUsername: username,
            days,
            totals: {
                delivered: all.filter((x) => x['status'] === 'delivered').length,
                failed: all.filter((x) => x['status'] === 'failed').length,
                daysWorked: days.length,
                onTimeRate: measured.length === 0
                    ? null
                    : Math.round((measured.filter((x) => x['onTime'] === true).length / measured.length) * 100),
            },
        });
    }));

    router.get('/:id', readers, wrap(async (req, res) => {
        const run = await loadOr404(req, res);
        if (!run) return;
        const stops = await stopsOf(req.project!.id, Number(run.id));
        // A run is a list of patients' addresses; reading it is worth recording.
        await req.audit('run.read', 'run', String(run.id), { stops: stops.length });
        res.json({ ...presentRun(run), stops });
    }));

    return router;
}
