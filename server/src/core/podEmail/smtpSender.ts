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
    };
}
