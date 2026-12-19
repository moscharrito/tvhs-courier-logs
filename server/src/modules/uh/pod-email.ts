/* POST /api/projects/:pid/uh/pod-email -- the day's proofs, mailed to UH.
 *
 * Dispatch picks a pharmacy and a service date on the board and presses the
 * button; the whole of what that does is in core/podEmail. This file is the
 * guard, the validation and the per-site loop, and nothing else.
 *
 * THE ROLE IS `lead`, NOT `dispatcher`. The design this came from guarded on
 * ('admin', 'dispatcher'); there is no dispatcher role in this application
 * and never has been. `lead` is the dispatch chair -- see the long note
 * above `operate` in stop.ts, which lists every router that makes the same
 * substitution. `courier` is deliberately absent: a driver has no business
 * mailing a pharmacy's billing records to the client.
 *
 * NOTHING HERE LOGS A BODY. The request carries no patient data and the
 * response carries counts, but the attachment is megabytes of photographs
 * and a middleware that echoed bodies would put them in a log line. There is
 * no body logger in this application; if one is ever added, this path is the
 * one to exclude. */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { requireProjectRole } from '../../core/projects/middleware';
import { PodEmailError, sendPodEmail } from '../../core/podEmail/service';
import { FilesUnavailableError } from '../../core/files/storage';
import type { PodEmailDeps } from '../../core/podEmail/types';

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

const Send = z.object({
    siteId: z.number().int().positive().optional(),
    serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'serviceDate must be YYYY-MM-DD'),
    allSites: z.boolean().default(false),
    force: z.boolean().default(false),
}).refine((b) => b.allSites || b.siteId !== undefined, {
    message: 'siteId is required unless allSites is set',
    path: ['siteId'],
});

export interface PodEmailRouterOptions {
    deps: PodEmailDeps;
    /** The one mailbox the delegation covers. Null when Gmail is unset: the
     *  route then answers 503 rather than the process refusing to boot, so a
     *  server with no mail still serves the board. */
    sender: string | null;
    /** Sites with at least one delivered or failed order that day. */
    listSiteIds: (projectId: number, serviceDate: string) => Promise<number[]>;
}

export function createPodEmailRouter(o: PodEmailRouterOptions): Router {
    const router = Router({ mergeParams: true });
    /* ── ADMIN ONLY, FROM 18 DECEMBER 2026.
     *
     * This was admin and lead. `lead` is the dispatch role and there are
     * four dispatch chairs, each a lead on all nine counters -- so "email
     * every pharmacy to UH" was a button four people could press, and what
     * it does is send a day's proofs of delivery to the client. That is a
     * message to University Health on the company's behalf, and the
     * company decided it is not a dispatch action.
     *
     * THE STATUS READ IS NARROWED WITH IT, deliberately. It is what tells
     * the screen whether the day has already gone, and the only caller is
     * the button itself; leaving it open to a role that can no longer send
     * would be a permission nothing uses, which is the kind that is still
     * there in a year with nobody able to say why. */
    const operate = requireProjectRole('admin');

    router.post('/', operate, wrap(async (req, res) => {
        const sender = o.sender;
        if (!sender) {
            res.status(503).json({
                /* NAMES SMTP FIRST, because that is what this deployment
                   uses and a sentence that sends somebody to configure
                   Google Workspace costs an afternoon. */
                error: 'Emailing proofs is not configured on this server. Set SMTP_HOST, SMTP_USER and SMTP_PASS'
                    + ' (or, for a Google Workspace deployment, GMAIL_SA_CLIENT_EMAIL, GMAIL_SA_PRIVATE_KEY and GMAIL_SENDER).',
                code: 'podEmail.notConfigured',
            });
            return;
        }

        const parsed = Send.safeParse(req.body ?? {});
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
            return;
        }
        const { siteId, serviceDate, allSites, force } = parsed.data;
        const projectId = req.project!.id;
        const sentBy = req.session.user?.username ?? '';

        const siteIds = allSites ? await o.listSiteIds(projectId, serviceDate) : [siteId!];
        if (siteIds.length === 0) {
            res.status(404).json({ error: 'No pharmacy has a delivered or failed order on that date' });
            return;
        }

        const sites: unknown[] = [];
        for (const sid of siteIds) {
            try {
                sites.push(await sendPodEmail(o.deps, { projectId, siteId: sid, serviceDate, sentBy, sender, force }));
            } catch (e) {
                /* ── ONE PHARMACY'S FAILURE IS NOT THE DAY'S.
                 *
                 * On an all-sites send the other eight still go, and the one
                 * that did not is reported beside them with its reason. The
                 * alternative is a run that stops at the third counter and
                 * leaves dispatch to work out which of the nine went. A
                 * single-site send still throws, because there the failure
                 * IS the answer. */
                if (allSites && e instanceof PodEmailError) {
                    sites.push({ siteId: sid, error: e.message, status: e.status });
                    continue;
                }
                if (allSites) {
                    sites.push({ siteId: sid, error: String(e), status: 500 });
                    continue;
                }
                throw e;
            }
        }

        await req.audit('pod.email', 'project', String(projectId), {
            serviceDate, allSites, sites: siteIds.length, force,
        });
        res.json(allSites ? { serviceDate, sites } : sites[0]);
    }));

    /** The board header's line: who sent it last, and whether it landed. */
    router.get('/status', operate, wrap(async (req, res) => {
        const q = req.query as Record<string, string | undefined>;
        const siteId = Number(q['siteId']);
        const serviceDate = String(q['serviceDate'] ?? '');
        if (!Number.isInteger(siteId) || siteId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
            res.status(400).json({ error: 'siteId and serviceDate are required' });
            return;
        }
        const { rows } = await o.deps.db.query(
            `SELECT sent_at, sent_by, part, parts, message_id, error FROM pod_email_log
              WHERE project_id = ? AND site_id = ? AND service_date = ?
              ORDER BY sent_at DESC, part DESC LIMIT 5`,
            [req.project!.id, siteId, serviceDate],
        );
        res.json({ sends: rows });
    }));

    return router;
}

/** Errors from the service carry their own status. Mounted by the caller so
 *  the loop above can throw and have it answered in one place. */
export function podEmailErrors() {
    return (err: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (err instanceof PodEmailError) {
            res.status(err.status).json({ error: err.message });
            return;
        }
        /* NOT A 500. A server with no bucket cannot fetch a photograph, and
           that is a configuration fact somebody can act on, not a fault. The
           refusal itself comes from core/files unchanged -- this only stops
           it being reported as "something went wrong". */
        if (err instanceof FilesUnavailableError) {
            res.status(503).json({ error: err.message, code: err.code });
            return;
        }
        /* ── AND AN UNRECOGNISED FAULT NAMES ITSELF, from 18 December 2026.
         *
         * Everything above answers with its own words. Anything else fell
         * through to the generic handler, which returns null for any
         * status at or above 500 (core/http/errors.ts) and adds `detail`
         * only outside production -- so on Render the reason went to the
         * log and the screen got "Internal server error".
         *
         * That is the right default for a public API and the wrong one
         * here. By the time this fires the whole day has been fetched,
         * compressed and bound; the person waiting is the ONE ADMINISTRATOR
         * who may press the button, and what they need is the name of the
         * fault, not a sentence that fits every fault equally.
         *
         * WHY IT IS SAFE TO SAY HERE. The route is admin-only, so this is
         * not a message to the public. An exception's class and message
         * carry no patient data -- the rows never reach one -- and the
         * mailbox password is scrubbed where the only text we did not
         * write gets quoted (smtpFailure in core/podEmail/smtpSender.ts).
         * NO STACK: it is the part that leaks paths and internals, it is
         * already in the log with the request id, and it does not fit in a
         * dialog box.
         *
         * The log line is unchanged and still has everything. This only
         * stops the screen being the one place the answer is missing. */
        if (err instanceof Error) {
            const e = err as Error & { code?: string };
            const code = typeof e.code === 'string' && e.code !== '' ? ` [${e.code}]` : '';
            res.status(500).json({
                error: `Sending the proofs failed: ${e.name}${code}: ${e.message}`.slice(0, 400),
                code: 'podEmail.failed',
                requestId: (_req as Request & { id?: string }).id,
            });
            return;
        }
        next(err);
    };
}
