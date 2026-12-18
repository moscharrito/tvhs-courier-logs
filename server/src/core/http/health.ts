/* GET /health. Public, no session. Runs a real query so a broken Turso
   connection shows up as 503 and the platform health check fails over.
   Reports only non-sensitive facts: status, database reachability, uptime,
   migration count, version, and whether the background timers are running.

   ─────────────────────────────────────────────────────────────────────────
   WHY THE SCHEDULER IS REPORTED HERE, ON A PUBLIC ENDPOINT.

   "Is unclaimed work actually being escalated" is an operational question
   that gets asked repeatedly and could previously only be answered by
   scrolling a host's log for one boot line. An environment variable that
   silently failed to arrive is exactly the kind of fault that stays
   undetected for weeks, and the thing it switches off is a promise made to a
   hospital: that an unclaimed STAT is never nobody's problem.

   So it is answerable with curl, by whoever is asking, in five seconds.

   WHAT MAY GO IN HERE: whether a timer is running, and how often. Facts about
   this process, of no use to anybody attacking it.

   WHAT MUST NEVER: a hostname, a bucket, a region, a from-address, a key id,
   a count of anything in the database, or any word that came from a row. This
   endpoint is unauthenticated and indexed by anyone who looks. The rule is
   not "is this secret" but "would I be content to see this in a pastebin",
   and a service name plus a region is a map for somebody.

   ─────────────────────────────────────────────────────────────────────────
   WHY `statistics` IS HERE, AND WHY IT IS ONLY ONE WORD.

   Query planner statistics decide whether the order detail page reads four
   custody rows or walks every event in the project: measured at 0.5 ms
   against 84 ms on a month of volume. PRAGMA optimize is allowed to fail on
   a hosted database and does so silently, so db/optimize.ts logs the outcome
   at boot. That left the same problem the sms field above was added to fix:
   the only place that answered "is the planner guessing?" was one line in a
   log, and everyone who is not holding the Render dashboard could not answer
   it at all.

   ONE WORD, not the detail, because of the rule above. "ok" or "missing" is
   a fact about this process. Which tables lack statistics is a count and a
   list of table names, which is a map of the schema for somebody and is
   exactly what that rule forbids. The boot log keeps the detail for whoever
   has the log; this endpoint says only whether somebody should go and read
   it. */

import { Router, type Request, type Response } from 'express';
import { shrinkStatus } from '../images/shrink';
import { gmailSenderFromEnv } from '../podEmail/gmailSender';
import { smtpSenderFromEnv } from '../podEmail/smtpSender';
import { MAX_PART_BYTES, maxPartBytesFromEnv } from '../podEmail/types';
import type { Client } from '@libsql/client';
import type { FilesHealth } from '../files/probe';
import type { MailAttempts } from '../notify/ses';

interface Deps {
    client: Client;
    version: string;
    /** The commit this process was built from, short, or undefined when
     *  nothing said -- a local run from a working copy, where the answer
     *  would be a guess.
     *
     *  WHY IT IS HERE. `version` is package.json's, which has read 1.0.0
     *  across every deploy this year, so nothing served said which code was
     *  running. Confirming a server-only deploy therefore meant arguing from
     *  uptime: the process restarted ninety seconds after the push, so it is
     *  probably the push. That is circumstantial, and it is the only
     *  available answer precisely when it matters -- a change with no
     *  visible effect, which is most of them.
     *
     *  IT PASSES THE RULE ABOVE. A commit id is a fact about this process,
     *  not about the data: it names no host, no bucket, no region, no
     *  address and no row. The repository is public, so the id reveals
     *  nothing a reader cannot already clone -- and on a private one it
     *  would still be a bare hash. */
    commit?: string | undefined;
    /** Seconds between sweeps, or undefined when the timer is not running. */
    sweepIntervalSeconds?: number | undefined;
    /** Whether outbound email is configured. Not where it goes.
     *
     *  A WEAK FACT, and it was read as a strong one for a day. See
     *  mailAttempts below. */
    mailConfigured?: boolean | undefined;
    /** What SES has done with this process's sends, which outranks both of
     *  the fields around it.
     *
     *  THE FAULT THIS CLOSES. Production ran for a day with SES answering
     *  403 to every send -- the credentials were refused, so no password
     *  reset code could reach anybody -- and this endpoint said
     *  "configured, nothing sent yet" throughout. Three reasons at once:
     *  mailConfigured only means the values are present, mailRecent counts
     *  notification rows that FINISHED and a refused send leaves its row
     *  pending, and a reset code is not a notification row at all.
     *
     *  So the only field anybody could check read the same as a quiet
     *  Sunday. What found it was somebody testing the reset form and the
     *  audit trail, which is exactly the "one line in a log" problem the
     *  sms, statistics and tracking fields above were added to end.
     *
     *  See core/notify/ses.ts for why it is counted in the mailer. */
    mailAttempts?: (() => MailAttempts) | undefined;
    /** What the LAST notifications the sweep finished actually did.
     *
     *  Not a test send. The reason mail is not probed the way S3 is has not
     *  changed: a health check that sends email is a health check that mails
     *  a hospital every thirty seconds. But since migration 0054 every
     *  notification records whether SES accepted it, was skipped for want of
     *  an address, or was suppressed -- so the real sends that already
     *  happened can answer the question for free. */
    mailRecent?: (() => Promise<string>) | undefined;
    /** Whether proof-of-delivery storage is usable. Not which bucket.
     *
     *  SUPERSEDED BY filesHealth where that is supplied, and kept for the
     *  callers that have not got a probe: it reports that the values are
     *  filled in, which is a weaker fact than it reads as. */
    filesConfigured?: boolean | undefined;
    /** The cached result of actually writing to the bucket and deleting it
     *  again. See core/files/probe.ts for why S3 is proved when mail and
     *  SMS are only reported. A function because it changes after boot. */
    filesHealth?: (() => FilesHealth) | undefined;
    /** Whether patient texting is configured. Not the number it sends from:
     *  a from-number is on the list above of things that never appear here. */
    smsConfigured?: boolean | undefined;
    /** What the patient-text queue has actually done, which outranks the
     *  field above it exactly as mailRecent outranks mailConfigured.
     *
     *  THE FAULT THIS CLOSES, and it is the mail fault again with the names
     *  changed. The first real test of patient texting sent nothing, and
     *  this endpoint said `sms: "configured"` throughout -- true, and
     *  meaning only that three Twilio values are present. The thing actually
     *  stopping every message was `patientSms.paused`, which DEFAULTS TO
     *  TRUE, lives in the database rather than the repository, and is moved
     *  by no deploy. Nothing on this endpoint, in the portal or in any log
     *  said so.
     *
     *  See recentSmsState in modules/uh/patient-sms.ts for what it reports
     *  and why none of it is a phone number. */
    smsRecent?: (() => Promise<string>) | undefined;
    /** Driving-distance routing: 'off' when it is not configured, and
     *  otherwise what the last requests to Google actually did. A function
     *  because it changes after boot. See the Optimizer interface for why
     *  this reports outcomes rather than whether three values are set. */
    routing?: (() => string) | undefined;
    /** The planner's statistics, as of the last optimise. A function rather
     *  than a value because it changes after boot, and because asking the
     *  database on every health check would add five queries to an endpoint
     *  a platform hits every few seconds. */
    statistics?: (() => StatisticsState) | undefined;
    /** How many days a courier's location trace is kept, or undefined when
     *  nobody has decided -- in which case tracking is refused outright
     *  rather than collected without a disposal date. */
    trackingRetentionDays?: number | undefined;
}

/** `unknown` is honest rather than optimistic: the first optimise runs at
 *  boot and a health check can arrive before it has finished. Reporting "ok"
 *  in that window would be a guess, and a guess is what this field exists to
 *  remove. */
export type StatisticsState = 'ok' | 'missing' | 'unknown';

/** How long a run of refusals stays news.
 *
 *  Ten minutes is five sweeps: long enough that a mailer genuinely failing
 *  is still reported as failing, short enough that one cleared away stops
 *  being described in the present tense. */
export const STALE_AFTER_MINUTES = 10;

export function createHealthRouter({
    client, version, commit, sweepIntervalSeconds, mailConfigured, mailRecent, mailAttempts, filesConfigured,
    smsConfigured, smsRecent, statistics, filesHealth, trackingRetentionDays, routing,
}: Deps): Router {
    const router = Router();
    const started = Date.now();

    router.get('/health', async (_req: Request, res: Response) => {
        let db: 'ok' | 'error' = 'ok';
        let migrations: number | null = null;
        try {
            await client.execute('SELECT 1');
            const rs = await client.execute('SELECT COUNT(*) AS n FROM __drizzle_migrations');
            migrations = Number(rs.rows[0]?.['n'] ?? 0);
        } catch {
            db = 'error';
        }
        /* Never throws and never blocks the endpoint: a health check that
           500s because one extra query was slow is worse than one that says
           less. */
        const mailState = async (): Promise<string> => {
            /* THE REFUSALS FIRST, and that order is the whole point of the
               field. A mailer SES is rejecting is rejecting it for every
               address, so no row-counting below can say anything more
               useful -- and while it was said second, it was not said at
               all. See the note on mailAttempts in Deps.
            
               The status and AWS error type are kept because they name the
               job: 403 UnrecognizedClientException is a wrong key id, 403
               SignatureDoesNotMatch is a wrong secret, and 403
               AccessDeniedException is a missing ses:SendEmail. The
               precedent is the files field, which already reports S3's own
               error code for the same reason. Neither carries a hostname,
               an address or a key.
            
               AND THE SENTENCE AFTER IT, WHICH THE TYPE DOES NOT REPLACE.
               400 MessageRejected was in that list as "the sandbox refusing
               an unverified recipient". It is at least three faults -- an
               unverified SENDER, the sandbox refusing a RECIPIENT, and a
               custom MAIL FROM domain missing its MX record while the
               account rejects on MX failure -- and they are fixed in three
               different places. Production sat on that one string for days
               while the sentence naming which was discarded nine and a half
               thousand times.
            
               lastDetail is SES's own words with every address taken out
               and the one that mattered reported as `the sender` or `a
               recipient`, which is the half that decides the fix. See
               redact() in notify/ses.ts for what it removes and why what is
               left is safe here. */
            const tried = mailAttempts?.();
            if (tried && tried.failing > 0) {
                /* HOW LONG AGO MATTERS, AND LEAVING IT OUT MISLED SOMEBODY.
                
                   `failing` only returns to zero when a send succeeds. Clear
                   away the queue that was failing and nothing is attempted
                   at all, so the count freezes and this line goes on
                   announcing "REFUSING EVERY SEND: 25 in a row" over a
                   mailer nobody is asking to send anything. That is exactly
                   what happened after a queue of doomed notifications was
                   closed: the figure did not move, and the obvious reading
                   was that the clearing had not worked.
                
                   A refusal minutes old is a fault happening now. The same
                   refusal an hour old with nothing tried since is history,
                   and a field that says them identically stops being
                   believed -- which is worse than saying nothing. */
                const since = tried.lastAttemptAt === null
                    ? null
                    : Math.round((Date.now() - Date.parse(tried.lastAttemptAt)) / 60000);
                /* Appended rather than replacing the type: the type is
                   the stable handle somebody greps for and the sentence is
                   the thing they act on. */
                /* typeof rather than a null check. mailAttempts is a
                   function supplied by the caller, so a mailer that predates
                   this field -- or a test fixture written as a literal --
                   hands back undefined, and `!== null` would publish the
                   word "undefined" on an unauthenticated endpoint. */
                const said = typeof tried.lastDetail === 'string' && tried.lastDetail !== ''
                    ? ` -- ${tried.lastDetail}`
                    : '';
                if (since !== null && since >= STALE_AFTER_MINUTES) {
                    return `last send refused ${since} minutes ago: ${tried.lastError ?? 'reason not recorded'}`
                        + ` (${tried.failing} in a row, nothing tried since)${said}`;
                }
                return `REFUSING EVERY SEND: ${tried.lastError ?? 'reason not recorded'}`
                    + ` (${tried.failing} in a row)${said}`;
            }
            if (!mailRecent) return 'configured';
            try {
                const recent = await mailRecent();
                /* "nothing sent yet" is true of a server that has never had
                   a notification to send AND of one whose every send was
                   refused, which is how a dead mailer looked like a quiet
                   Sunday for a day. Where this process has actually put
                   something to SES and it worked, say so. */
                if (tried && tried.attempted > 0 && recent === 'configured, nothing sent yet') {
                    return `configured, ${tried.attempted} sent this boot`;
                }
                return recent;
            } catch {
                return 'configured';
            }
        };

        /* Same contract as mailState: never throws, and says less rather
           than failing the endpoint. */
        const smsState = async (): Promise<string> => {
            if (!smsRecent) return 'configured';
            try { return await smsRecent(); } catch { return 'configured'; }
        };

        const ok = db === 'ok';
        res.status(ok ? 200 : 503).json({
            status: ok ? 'ok' : 'degraded',
            db,
            migrations,
            uptimeSeconds: Math.round((Date.now() - started) / 1000),
            version,
            /* 'unknown' rather than the field being absent, so a deploy that
               lost the variable is visible instead of looking like an older
               build of this endpoint. */
            commit: commit === undefined || commit === '' ? 'unknown' : commit,
            scheduler: {
                /* The sweep that escalates unclaimed work to dispatch 45
                   minutes before its deadline, and drains queued email. */
                sweep: sweepIntervalSeconds === undefined ? 'off' : `every ${sweepIntervalSeconds}s`,
                /* NOT A TEST SEND, and for the unchanged reason: proving SES
                   answers by sending something is a health check that mails a
                   hospital every thirty seconds.

                   But "configured" was the same sentence /health printed for
                   weeks about a bucket that refused every upload, and it was
                   read the same way. Since migration 0054 each notification
                   records what the sweep did with it, so the sends that have
                   ALREADY happened answer this without a new one: "sending"
                   once SES has accepted something recently, and if the last
                   batch went nowhere it says which way. */
                mail: mailConfigured ? await mailState() : 'off',
                /* Same rule as mail, for the same reason: proving Twilio
                   answers would mean sending a text, and a health check that
                   texts somebody is a health check that texts a patient.

                   Here at all because it was not, and the only place that
                   said whether texting was on was a line in the boot log.
                   Anybody without access to that log -- which includes
                   everyone who is not holding the Render dashboard -- had no
                   way to answer "are the messages going out?" at all. */
                sms: smsConfigured ? await smsState() : 'off',
            },
            /* NOT UNDER `scheduler`, because nothing here is scheduled: a
               routing request happens when a dispatcher presses Cluster or
               Sequence. It sits with files and tracking, which are the
               other things that either work or do not when somebody tries
               them. */
            routing: routing ? routing() : 'off',
            /* Off means a doorstep delivery is refused outright rather than
               recorded without its photograph, so this is an operational
               fact somebody needs, not a configuration detail.
            
               "configured" USED TO BE THE WHOLE ANSWER AND IT WAS NOT ONE.
               It meant the five S3 values were present; nothing had ever
               contacted AWS. The field read green for weeks against a
               bucket that refused every upload, and what found that was a
               production dry run three weeks before go-live rather than
               this endpoint. Where a probe is supplied this now says
               whether the bucket actually took a write -- ok, checking, or
               unreachable with S3's own error code. See files/probe.ts. */
            files: filesHealth ? filesHealth() : (filesConfigured ? 'configured' : 'off'),
            /* WHETHER EXPORTS ARE BEING COMPRESSED. sharp is an optional
               dependency on purpose -- an install that cannot build its
               binary leaves the server running with larger files rather
               than not running at all -- and the only way anybody would
               otherwise find out it was missing is by noticing that a
               bundle is four times the size it was last week. */
            images: shrinkStatus().available ? 'compressing' : shrinkStatus().reason,
            /* ── WHICH TRANSPORT CARRIES THE PROOFS, AND WHETHER THERE IS
               ONE AT ALL.
               
               Here because its absence cost weeks. The POD email was built
               against the Gmail API, which needs Google Workspace
               domain-wide delegation; this company's mail is on Hostinger,
               so it could never have authenticated. Nothing said so. The
               `mail` line above is SES, which carries password resets and
               was reporting "configured" the whole time, and the only way
               to discover the proofs had no transport was to press the
               button and read a 503.
               
               It names the transport and not the mailbox: a sender address
               is a real address, and /health is the one page nobody thinks
               of as sensitive. */
            podEmail: podEmailTransport(),
            /* ── AND HOW BIG A PART IS ALLOWED TO GET, 18 December 2026.
               
               MAIL_MAX_MESSAGE_MB had no way of being confirmed from
               outside. A mistyped KEY is not an error -- it is an absent
               variable, and an absent variable is the default -- so
               setting it in the dashboard and setting it correctly looked
               identical from here. The same is true of a value out of
               range, which maxPartBytesFromEnv deliberately falls back on
               rather than refusing to boot over.
               
               This says which of the two actually happened, in the
               megabytes a person typed rather than the bytes the splitter
               works in. It reports configuration, not health: the field
               above still refuses to say whether mail WORKS, because
               proving that means sending a pharmacy an email. */
            podEmailPartMb: podEmailPartMb(),
            /* "missing" means a table that needs planner statistics has none,
               and somebody should read the boot log for which. See the note
               at the top for why this is one word and not the list. */
            statistics: statistics === undefined ? 'unknown' : statistics(),
            /* Whether a courier's phone can record their position at all.
               Off is the SAFE direction and that is exactly why it needs
               saying out loud: modules/uh/tracking.ts refuses every batch
               with 503 tracking.retentionUndecided while no retention period
               is set, and lib/trace.ts treats that refusal as a permanent
               stop. So the feature does not degrade, it silently does not
               exist -- the driver's banner reads "no retention period has
               been agreed yet" and nothing reaches the board.

               Here because RETENTION_LOCATION_TRACE_DAYS is an environment
               variable, render.yaml declaring it is not proof the running
               process got it, and the only thing that said otherwise was one
               line in the boot log. That is the same gap the sms and
               statistics fields above were added to close.

               A number of days, not the variable and not a date: a retention
               period is a policy somebody already has to be told, and it is
               no use to anybody attacking this. */
            tracking: trackingRetentionDays === undefined
                ? 'off: no retention period decided'
                : `on: tracks kept ${trackingRetentionDays} days`,
        });
    });

    return router;
}

/**
 * Which transport the proofs-of-delivery email would use, by name.
 *
 * Deliberately not whether it WORKS: proving that means sending a message,
 * and a health check that sends mail is a health check that mails a
 * pharmacy. The same rule the SES and Twilio lines above follow.
 */
/** The cap in force, and whether it was asked for or fallen back to. */
function podEmailPartMb(): string {
    const bytes = maxPartBytesFromEnv();
    /* The payload budget back to the figure a host documents, which is what
       MAIL_MAX_MESSAGE_MB holds and the only form worth showing somebody
       comparing it against a support page. */
    const mb = Math.round(bytes / 0.72 / 1024 / 1024);
    const asked = process.env['MAIL_MAX_MESSAGE_MB'];
    if (bytes === MAX_PART_BYTES && (asked ?? '').trim() === '') {
        return `${mb} (default; set MAIL_MAX_MESSAGE_MB to your host's limit)`;
    }
    if (bytes === MAX_PART_BYTES) {
        /* Set, and ignored. Worth saying loudly: it is the case that looks
           exactly like success in a dashboard. */
        return `${mb} (default; MAIL_MAX_MESSAGE_MB=${asked} was not usable)`;
    }
    return String(mb);
}

function podEmailTransport(): string {
    if (smtpSenderFromEnv() !== null) return 'smtp';
    if (gmailSenderFromEnv() !== null) return 'gmail';
    return 'off: set SMTP_HOST, SMTP_USER and SMTP_PASS';
}
