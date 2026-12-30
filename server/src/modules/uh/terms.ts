/* The Driver Terms of Service: publishing them, accepting them, and the gate
 * (30 December 2026).
 *
 *   GET    /api/projects/:pid/uh/terms/mine         what the current version is, and whether I have accepted it
 *   POST   /api/projects/:pid/uh/terms/accept       I accept: every box, my name, the hash of what I was shown
 *   POST   /api/projects/:pid/uh/terms/decline      I decline, and dispatch is told
 *   GET    /api/projects/:pid/uh/terms/acceptances  dispatch: who has accepted the current version
 *   GET    /api/projects/:pid/uh/terms              admin: every version published
 *   POST   /api/projects/:pid/uh/terms              admin: publish a version
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS. A driver disputed, after the fact, what they had agreed
 * to about pay, custody and being taken off routes. Nothing in the system
 * could say what they had been shown or when. From now on a driver accepts
 * a versioned document in the app before they can go on shift, and the
 * acceptance is a row nobody can edit: the whole text as shown, every box,
 * the typed name, the moment on the project's clock, the address and the
 * browser. A later dispute is answered by reading the row.
 *
 * THE GATE IS "IS THERE A PUBLISHED VERSION", not a setting. A project with
 * no row in driver_terms has no gate, which is TVHS today and University
 * Health until the first version is published. Publishing a NEW version
 * re-opens the gate for every driver: that is the point of a version, and
 * the script that publishes says so before it does it.
 *
 * ONLY ON SHIFT IS GATED, and only for couriers. The terms say a driver may
 * not go on shift, see a route or pick up packages without accepting; the
 * second and third follow from the first on this contract, because dispatch
 * gives work to people who are on shift. Nothing stops a courier who is
 * already carrying packages from delivering or returning them -- the build
 * sheet is explicit that a driver mid-round must never be blocked from
 * finishing -- and a lead covering a round is not a driver and is not asked.
 * The check itself is in modules/uh/shifts.ts, on both start routes: the
 * driver's own, and dispatch's switch on the roster.
 *
 * NOBODY ACCEPTS FOR ANYBODY ELSE. The username on every row comes from the
 * session, never from the body. There is no route an administrator could
 * use to accept on a driver's behalf, and the roster switch refuses rather
 * than accepting implicitly.
 *
 * THE COPY GOES BY EMAIL, best effort. Acceptance is recorded first and
 * the email is attempted afterwards; a mail failure is audited and reported
 * in the response, and never un-records the acceptance. The row is the
 * record; the email is a courtesy the terms promise.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Client, InValue } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { dispatchersOf, notifyAll } from '../../core/notify/outbox';
import { wantingKind } from '../../core/notify/prefs';
import { namesFor, noticeName } from './people';
import { acceptanceCopy } from './terms-copy';
import type { MailMessage } from '../../core/podEmail/types';

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown, res: Response): z.output<S> | null {
    const r = schema.safeParse(body);
    if (r.success) return r.data as z.output<S>;
    res.status(400).json({ error: 'Invalid request', details: r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) });
    return null;
}

export interface TermsRow {
    id: number;
    version: string;
    title: string;
    body: string;
    boxes: string[];
    textHash: string;
    publishedAt: string;
    publishedBy: string;
}

export interface Answer {
    id: number;
    outcome: 'accepted' | 'declined';
    version: string;
    fullName: string;
    at: string;
    atLocal: string;
}

/** What is hashed: the text and the boxes, so a changed box is a changed
 *  document. The screen echoes this back on acceptance. */
export function hashTerms(body: string, boxes: readonly string[]): string {
    return createHash('sha256').update(body).update('\n--boxes--\n').update(boxes.join('\n')).digest('hex');
}

const parseBoxes = (raw: unknown): string[] => {
    try {
        const v = JSON.parse(String(raw ?? '[]'));
        return Array.isArray(v) ? v.map((x) => String(x)) : [];
    } catch {
        return [];
    }
};

const termsOf = (r: Record<string, unknown>): TermsRow => ({
    id: Number(r['id']),
    version: String(r['version']),
    title: String(r['title']),
    body: String(r['body']),
    boxes: parseBoxes(r['boxes']),
    textHash: String(r['text_hash']),
    publishedAt: String(r['published_at']),
    publishedBy: String(r['published_by']),
});

const answerOf = (r: Record<string, unknown>): Answer => ({
    id: Number(r['id']),
    outcome: String(r['outcome']) === 'accepted' ? 'accepted' : 'declined',
    version: String(r['version']),
    fullName: String(r['full_name'] ?? ''),
    at: String(r['at']),
    atLocal: String(r['at_local']),
});

/** The newest version published for this project, or null: no gate. */
export async function currentTerms(client: Client, projectId: number): Promise<TermsRow | null> {
    const rs = await client.execute({
        sql: 'SELECT * FROM driver_terms WHERE project_id = ? ORDER BY id DESC LIMIT 1',
        args: [projectId],
    });
    const r = rs.rows[0];
    return r ? termsOf(r as unknown as Record<string, unknown>) : null;
}

/** This person's latest answer to this version, or null: never answered. */
export async function latestAnswer(client: Client, projectId: number, username: string, termsId: number): Promise<Answer | null> {
    const rs = await client.execute({
        sql: `SELECT id, outcome, version, full_name, at, at_local FROM driver_acceptances
               WHERE project_id = ? AND username = ? AND terms_id = ?
               ORDER BY id DESC LIMIT 1`,
        args: [projectId, username, termsId],
    });
    const r = rs.rows[0];
    return r ? answerOf(r as unknown as Record<string, unknown>) : null;
}

/**
 * The gate. Null when there is nothing outstanding: no version published,
 * or the current one accepted. Otherwise the version that is waiting.
 */
export async function termsOutstanding(client: Client, projectId: number, username: string): Promise<{ version: string } | null> {
    const current = await currentTerms(client, projectId);
    if (current === null) return null;
    const answer = await latestAnswer(client, projectId, username, current.id);
    return answer?.outcome === 'accepted' ? null : { version: current.version };
}

/** The moment on the project's own clock: "2026-12-30 14:05:09 CST". */
export function localStamp(at: Date, timezone: string): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
    }).formatToParts(at);
    const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} ${get('timeZoneName')}`;
}

const Accept = z.object({
    version: z.string().trim().min(1).max(40),
    fullName: z.string().trim().min(3).max(120),
    boxes: z.array(z.boolean()).max(40),
    textHash: z.string().trim().length(64),
});

const Decline = z.object({
    version: z.string().trim().min(1).max(40),
});

const Publish = z.object({
    version: z.string().trim().min(1).max(40),
    title: z.string().trim().min(3).max(200),
    body: z.string().min(20).max(400_000),
    boxes: z.array(z.string().trim().min(3).max(600)).min(1).max(40),
});

export interface TermsRouterOptions {
    client: Client;
    /** Null when no mail is configured: the acceptance is still recorded
     *  and the response says the copy was not sent. */
    sendMail: ((msg: MailMessage) => Promise<{ messageId: string }>) | null;
    sender: string | null;
    /** The name on the document and the email. */
    company?: string;
}

export function createTermsRouter(o: TermsRouterOptions): Router {
    const { client } = o;
    const company = o.company ?? 'Izy Global Services LLC';
    const router = Router({ mergeParams: true });
    const run = (sql: string, args: InValue[] = []) => client.execute({ sql, args });
    const staff = requireProjectRole('admin');
    const dispatch = requireProjectRole('admin', 'lead');
    /* The same set as the shift routes: anybody who can go on shift can
       be asked to accept. Only couriers are GATED (see the header); a lead
       who reads this route gets `required: false`. */
    const couriers = requireProjectRole('admin', 'lead', 'courier');
    const me = (req: Request) => req.session.user?.username ?? '';

    const present = (t: TermsRow) => ({
        id: t.id, version: t.version, title: t.title, body: t.body, boxes: t.boxes,
        textHash: t.textHash, publishedAt: t.publishedAt,
    });

    router.get('/mine', couriers, wrap(async (req, res) => {
        const project = req.project!;
        const current = await currentTerms(client, project.id);
        if (current === null) {
            res.json({ terms: null, status: 'none', acceptance: null, required: false });
            return;
        }
        const answer = await latestAnswer(client, project.id, me(req), current.id);
        const status = answer?.outcome ?? 'none';
        res.json({
            terms: present(current),
            status,
            acceptance: answer,
            required: req.membership?.role === 'courier' && status !== 'accepted',
        });
    }));

    router.post('/accept', couriers, wrap(async (req, res) => {
        const project = req.project!;
        const body = parse(Accept, req.body ?? {}, res);
        if (!body) return;
        const current = await currentTerms(client, project.id);
        if (current === null) {
            res.status(409).json({ error: 'There are no terms to accept on this project.', code: 'terms.none' });
            return;
        }
        /* WHAT WAS SHOWN IS WHAT IS ACCEPTED. A phone that loaded the
           screen before a new version was published, and sent its answer
           after, would otherwise record acceptance of a text the driver
           never saw. The version and the hash both have to match. */
        if (body.version !== current.version || body.textHash !== current.textHash) {
            res.status(409).json({
                error: 'The terms were updated while this screen was open. Reload and read the new version.',
                code: 'terms.stale', version: current.version,
            });
            return;
        }
        if (body.boxes.length !== current.boxes.length || body.boxes.some((b) => b !== true)) {
            res.status(400).json({ error: 'Every box must be ticked before accepting.', code: 'terms.boxes' });
            return;
        }

        const username = me(req);
        const at = new Date();
        const boxes = current.boxes.map((label, i) => ({ label, ticked: body.boxes[i] === true }));
        const ins = await run(
            `INSERT INTO driver_acceptances
                (project_id, username, terms_id, version, outcome, full_name, boxes, body, text_hash, at, at_local, timezone, ip, user_agent)
             VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            [
                project.id, username, current.id, current.version, body.fullName,
                JSON.stringify(boxes), current.body, current.textHash,
                at.toISOString(), localStamp(at, project.timezone), project.timezone,
                String(req.ip ?? ''), String(req.get('user-agent') ?? '').slice(0, 400),
            ],
        );
        const id = Number(ins.rows[0]!['id']);
        await req.audit('terms.accepted', 'driver_acceptance', id, { version: current.version, termsId: current.id });

        /* THE COPY, after the record and never instead of it. */
        let emailed: 'sent' | 'no-email' | 'no-mailer' | 'failed' = 'no-mailer';
        if (o.sendMail !== null) {
            const who = await run('SELECT email FROM users WHERE username = ?', [username]);
            const to = String(who.rows[0]?.['email'] ?? '').trim();
            if (to === '') {
                emailed = 'no-email';
                await req.audit('terms.copyNotSent', 'driver_acceptance', id, { reason: 'no email on the account' });
            } else {
                try {
                    const sent = await o.sendMail(acceptanceCopy({
                        company, title: current.title, version: current.version, body: current.body, boxes,
                        fullName: body.fullName, username, at: at.toISOString(),
                        atLocal: localStamp(at, project.timezone),
                        to, from: o.sender ?? '',
                    }));
                    emailed = 'sent';
                    await req.audit('terms.copySent', 'driver_acceptance', id, { messageId: sent.messageId });
                } catch (e) {
                    emailed = 'failed';
                    const why = e instanceof Error ? e.message : String(e);
                    req.log?.warn('driver terms copy not sent', { acceptance: id, error: why.slice(0, 300) });
                    await req.audit('terms.copyFailed', 'driver_acceptance', id, { error: why.slice(0, 200) });
                }
            }
        }

        res.status(201).json({
            id, outcome: 'accepted', version: current.version, fullName: body.fullName,
            at: at.toISOString(), atLocal: localStamp(at, project.timezone), emailed,
        });
    }));

    router.post('/decline', couriers, wrap(async (req, res) => {
        const project = req.project!;
        const body = parse(Decline, req.body ?? {}, res);
        if (!body) return;
        const current = await currentTerms(client, project.id);
        if (current === null || current.version !== body.version) {
            res.status(409).json({ error: 'That is not the current version. Reload.', code: 'terms.stale' });
            return;
        }
        const username = me(req);
        const at = new Date();
        const boxes = current.boxes.map((label) => ({ label, ticked: false }));
        const ins = await run(
            `INSERT INTO driver_acceptances
                (project_id, username, terms_id, version, outcome, full_name, boxes, body, text_hash, at, at_local, timezone, ip, user_agent)
             VALUES (?, ?, ?, ?, 'declined', '', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
            [
                project.id, username, current.id, current.version,
                JSON.stringify(boxes), current.body, current.textHash,
                at.toISOString(), localStamp(at, project.timezone), project.timezone,
                String(req.ip ?? ''), String(req.get('user-agent') ?? '').slice(0, 400),
            ],
        );
        const id = Number(ins.rows[0]!['id']);
        await req.audit('terms.declined', 'driver_acceptance', id, { version: current.version, termsId: current.id });

        /* TELL THE BOARD. The consequence of a decline lands on whoever
           tries to put this driver on shift, so they hear about it now
           rather than from a refused switch. Their name, not their
           username, for the reason people.ts gives: usernames here are
           email addresses and this is read on a lock screen. */
        const names = await namesFor(client, [username]);
        const chairs = await wantingKind(client, project.id, await dispatchersOf(client, project.id), 'terms.declined');
        await notifyAll(client, chairs, {
            projectId: project.id,
            kind: 'terms.declined',
            body: `${noticeName(username, names)} declined the Driver Terms of Service (version ${current.version}) `
                + 'and cannot be put on shift until they accept.',
        });

        res.status(201).json({ id, outcome: 'declined', version: current.version, at: at.toISOString() });
    }));

    /* Who stands where against the current version: every active courier
       on the project and their latest answer. For the roster, so that a
       refused switch is not the first anybody hears of it. */
    router.get('/acceptances', dispatch, wrap(async (req, res) => {
        const project = req.project!;
        const current = await currentTerms(client, project.id);
        if (current === null) {
            res.json({ version: null, drivers: [] });
            return;
        }
        const rs = await run(
            `SELECT u.username, u.name, a.outcome, a.at, a.at_local
               FROM memberships m
               JOIN users u ON u.id = m.user_id
               LEFT JOIN driver_acceptances a ON a.id = (
                    SELECT id FROM driver_acceptances
                     WHERE project_id = m.project_id AND username = u.username AND terms_id = ?
                     ORDER BY id DESC LIMIT 1)
              WHERE m.project_id = ? AND m.role = 'courier' AND u.status = 'active'
              ORDER BY u.name, u.username`,
            [current.id, project.id],
        );
        res.json({
            version: current.version,
            publishedAt: current.publishedAt,
            drivers: rs.rows.map((r) => ({
                username: String(r['username']),
                name: String(r['name'] ?? ''),
                status: r['outcome'] === null || r['outcome'] === undefined ? 'none' : String(r['outcome']),
                at: r['at'] === null || r['at'] === undefined ? null : String(r['at']),
                atLocal: r['at_local'] === null || r['at_local'] === undefined ? null : String(r['at_local']),
            })),
        });
    }));

    router.get('/', staff, wrap(async (req, res) => {
        const project = req.project!;
        const rs = await run(
            `SELECT t.id, t.version, t.title, t.published_at, t.published_by, t.text_hash,
                    (SELECT COUNT(DISTINCT username) FROM driver_acceptances a
                      WHERE a.terms_id = t.id AND a.outcome = 'accepted') AS accepted
               FROM driver_terms t WHERE t.project_id = ? ORDER BY t.id DESC`,
            [project.id],
        );
        res.json({
            versions: rs.rows.map((r) => ({
                id: Number(r['id']), version: String(r['version']), title: String(r['title']),
                publishedAt: String(r['published_at']), publishedBy: String(r['published_by']),
                textHash: String(r['text_hash']), accepted: Number(r['accepted'] ?? 0),
            })),
        });
    }));

    router.post('/', staff, wrap(async (req, res) => {
        const project = req.project!;
        const body = parse(Publish, req.body ?? {}, res);
        if (!body) return;
        const dup = await run('SELECT id FROM driver_terms WHERE project_id = ? AND version = ?', [project.id, body.version]);
        if (dup.rows.length > 0) {
            res.status(409).json({ error: `Version ${body.version} is already published. A changed text is a new version.`, code: 'terms.duplicate' });
            return;
        }
        const textHash = hashTerms(body.body, body.boxes);
        const ins = await run(
            `INSERT INTO driver_terms (project_id, version, title, body, boxes, text_hash, published_at, published_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
            [project.id, body.version, body.title, body.body, JSON.stringify(body.boxes), textHash, new Date().toISOString(), me(req)],
        );
        const row = termsOf(ins.rows[0] as unknown as Record<string, unknown>);
        await req.audit('terms.published', 'driver_terms', row.id, { version: row.version, boxes: row.boxes.length, textHash });
        res.status(201).json(present(row));
    }));

    return router;
}
