/* Sending as contracts@izyglobalservices.com through ordinary SMTP.
 *
 * THIS EXISTS BECAUSE THE GMAIL SENDER COULD NEVER HAVE WORKED HERE, and
 * the reason is worth writing down so nobody tries to "finish" that one.
 * gmailSender.ts signs a JWT with `sub: <the mailbox>` and exchanges it for
 * a gmail.send token -- which is domain-wide delegation, and delegation
 * requires the mailbox to live in a Google Workspace tenant. The domain's
 * mail is on Hostinger. There is no tenant to delegate from, so no value of
 * GMAIL_SA_CLIENT_EMAIL or GMAIL_SA_PRIVATE_KEY would ever have
 * authenticated. The task that sat open for weeks as "create the Google
 * delegation" was not unfinished; it was impossible.
 *
 *   SMTP_HOST      smtp.hostinger.com
 *   SMTP_PORT      465 implicit TLS, or 587 STARTTLS
 *   SMTP_USER      the mailbox, which Hostinger expects to be the sender
 *   SMTP_PASS      its password
 *   SMTP_SENDER    optional; defaults to SMTP_USER
 *
 * THE PASSWORD IS A CREDENTIAL AND IS READ HERE RATHER THAN IN config.ts,
 * for the same reason the Gmail key was: the Config object is passed around,
 * is held by /health and is the obvious thing to dump when something is
 * wrong. A secret that is never in it cannot be dumped out of it.
 *
 * nodemailer, where the Gmail sender was hand-rolled. That was the right
 * trade there -- a JWT and one POST are node:crypto and fetch. It is the
 * wrong trade here: SMTP over TLS with AUTH and multi-megabyte MIME
 * attachments is a protocol, not a request. */

import { createTransport, type Transporter } from 'nodemailer';
import type { MailMessage } from './types';
import { PodEmailError } from './service';

export interface SmtpSenderConfig {
    host: string;
    port: number;
    /** Implicit TLS from the first byte. True for 465, false for 587, which
     *  opens in the clear and upgrades with STARTTLS. */
    secure: boolean;
    user: string;
    pass: string;
    sender: string;
}

export class SmtpNotConfiguredError extends Error {
    readonly code = 'podEmail.notConfigured';
    constructor() {
        super('SMTP is not configured. Set SMTP_HOST, SMTP_USER and SMTP_PASS.');
        this.name = 'SmtpNotConfiguredError';
    }
}

/**
 * Null rather than a throw, so a server with no mail still boots and the
 * route answers 503 with a sentence instead of the process dying. The same
 * bargain core/files makes when there is no bucket.
 *
 * Takes its environment as an argument so this stays testable without one.
 */
export function smtpSenderFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpSenderConfig | null {
    const host = env['SMTP_HOST']?.trim();
    const user = env['SMTP_USER']?.trim();
    const pass = env['SMTP_PASS'];
    if (!host || !user || !pass) return null;

    /* 465 BY DEFAULT, and the port decides the TLS mode rather than a
       separate flag. Two settings that can disagree is a way to end up
       talking TLS to a port that is not expecting it, which fails as a
       timeout rather than as an error that says what is wrong. 587 is the
       one widely used port that starts in the clear. */
    const port = Number(env['SMTP_PORT'] ?? 465);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

    return {
        host,
        port,
        secure: port !== 587,
        user,
        pass,
        /* Hostinger, like most hosts, refuses a From that is not the
           authenticated mailbox, so defaulting to the user is both the
           common case and the one that does not get silently rewritten. */
        sender: env['SMTP_SENDER']?.trim() || user,
    };
}

/* ═════════════════════════════════════════════ reading an SMTP refusal
 *
 * nodemailer reports a failure three ways and they mean different things:
 * `code` is its own classification (EAUTH, ETIMEDOUT), `responseCode` is
 * the number the mail server actually said, and `response` is the server's
 * own sentence. The last is often the most useful and is the one nobody
 * reads, because it is buried in an Error nothing unwraps.
 *
 * WHAT IS DELIBERATELY NOT INCLUDED: the config. An error carrying the
 * mailbox password into a log, a browser console, or a screenshot pasted
 * into a conversation is a worse outcome than the failure it describes.
 * Only the host, the port, the server's own words and the two codes are
 * read -- never `auth`, and never the whole error object.
 */
interface SmtpishError {
    code?: string;
    responseCode?: number;
    response?: string;
    message?: string;
}

/** 502: the request was fine and the thing we depend on refused it. */
export function smtpFailure(e: unknown, cfg: SmtpSenderConfig): PodEmailError {
    const err = (e ?? {}) as SmtpishError;
    const code = String(err.code ?? '');
    const status = Number(err.responseCode ?? 0);
    /* ── AND THE SERVER'S OWN WORDS ARE SCRUBBED BEFORE THEY ARE QUOTED.
     *
     * This is not hypothetical politeness. A test put the password into a
     * `response` and watched it come out the other side: the quoted
     * sentence is the one branch that forwards text we did not write, so
     * it is the one that has to assume the text is hostile. Some servers
     * do echo the credential they rejected.
     *
     * Empty password cannot be redacted meaningfully and would replace
     * every empty string in the sentence, so it is skipped -- it also
     * cannot be leaked. */
    const scrub = (text: string): string =>
        (cfg.pass === '' ? text : text.split(cfg.pass).join('<redacted>'));
    const said = scrub(String(err.response ?? '').trim()).slice(0, 200);
    const where = `${cfg.host}:${cfg.port}`;
    const tail = said === '' ? '' : ` The server said: ${said}`;

    /* 535 is the one a person can fix in a minute, and the one most likely
       the first time this is ever run. */
    if (code === 'EAUTH' || status === 535 || status === 534) {
        return new PodEmailError(502,
            `${where} rejected the username or password (${status || 535}).`
            + ' Check SMTP_USER and SMTP_PASS.'
            + tail);
    }

    /* A PORT MISMATCH DOES NOT SAY "wrong port", it hangs: 465 expects TLS
       from the first byte and 587 starts in the clear, so pointing one at
       the other waits for a greeting that never comes. Naming both the
       port and the mode it implies is the whole value of this branch. */
    if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ESOCKET' || code === 'ECONNREFUSED') {
        return new PodEmailError(502,
            `Could not complete a conversation with ${where} (${code || 'no connection'}).`
            + ` Port ${cfg.port} is being used ${cfg.secure ? 'with TLS from the start' : 'starting in the clear (STARTTLS)'};`
            + ' 465 is the former and 587 the latter, and pointing one at the other hangs rather than failing.'
            + tail);
    }

    /* Too big. The number to change is in megabytes of finished message,
       which is what the host documents -- say the variable's name, because
       the person reading this is the person who can set it. */
    if (status === 552 || status === 523 || /too\s*(large|big)|size limit|exceeds/i.test(said)) {
        return new PodEmailError(502,
            `${where} refused the message as too large (${status || 552}).`
            + ' Lower MAIL_MAX_MESSAGE_MB to the limit the host documents; /health reports the value in force.'
            + tail);
    }

    /* The address, not the message. Worth separating because the fix is in
       POD_EMAIL_RECIPIENTS or the pod_email_recipients table, not here. */
    if (code === 'EENVELOPE' || status === 550 || status === 553) {
        return new PodEmailError(502,
            `${where} refused a recipient or the sender address (${status || 'EENVELOPE'}).`
            + ` Mail is sent as ${cfg.sender}, which must be the authenticated mailbox;`
            + ' recipients come from POD_EMAIL_RECIPIENTS or the pod_email_recipients table.'
            + tail);
    }

    /* Anything else still says WHERE and WHAT, which beats "internal
       server error" even when nothing here recognised it. */
    const why = said !== '' ? said : scrub(String(err.message ?? 'no reason given')).slice(0, 200);
    return new PodEmailError(502, `Sending through ${where} failed${code === '' ? '' : ` (${code})`}: ${why}`);
}

export function createSmtpSender(cfg: SmtpSenderConfig, make = createTransport) {
    /* ONE TRANSPORT, NOT ONE A MESSAGE. A day's send is up to nine
       pharmacies and a split day is more, and nodemailer pools the
       connection -- a fresh TLS handshake and AUTH per part is slow enough
       to matter and looks like a login attack from the other end. */
    let transport: Transporter | null = null;
    const connection = (): Transporter => (transport ??= make({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: { user: cfg.user, pass: cfg.pass },
        pool: true,
        maxConnections: 1,
    }));

    return async function sendMail(msg: MailMessage): Promise<{ messageId: string }> {
        try {
            return await deliver(msg);
        } catch (e) {
            /* ── WHAT WENT WRONG, IN WORDS, from 18 December 2026.
             *
             * A failure here used to arrive at the screen as "Internal
             * server error". The route's handler knows PodEmailError and
             * FilesUnavailableError and passes everything else to the
             * generic 500, and nodemailer throws a plain Error -- so a
             * mistyped password and a crashed process looked identical to
             * the one administrator who can press the button.
             *
             * That matters more here than for most failures because of
             * WHEN it happens: every photograph of the day has already
             * been fetched from the bucket, compressed, bound and
             * attached. Somebody who is told only "internal server error"
             * after a minute of waiting has no way to know whether to
             * press it again, change a password, or call for help. */
            throw smtpFailure(e, cfg);
        }
    };

    async function deliver(msg: MailMessage): Promise<{ messageId: string }> {
        const info = await connection().sendMail({
            /* cfg.sender, NOT msg.from. The caller names the sender it was
               built with, and the server will refuse anything else; taking
               it from the message would turn a configuration mistake into a
               rejected send halfway through a day's run. */
            from: cfg.sender,
            to: msg.to,
            subject: msg.subject,
            text: msg.text,
            attachments: msg.attachments.map((a) => ({
                filename: a.filename,
                content: a.content,
                contentType: a.contentType,
            })),
        });
        /* A message id is what the audit row records, and every SMTP server
           that accepts a message returns one. An empty string rather than a
           throw if one somehow does not: the mail went, and failing the send
           after the fact would have the day re-sent. */
        return { messageId: String(info.messageId ?? '') };
    }
}
