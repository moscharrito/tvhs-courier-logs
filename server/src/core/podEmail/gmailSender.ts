/* Sending as contracts@izyglobalservices.com through the Gmail API.
 *
 * A Google Workspace service account with domain-wide delegation, scoped to
 * gmail.send and nothing else, impersonating that one mailbox and no other.
 * There is no googleapis package and no nodemailer: the whole of it is a
 * signed JWT, a token exchange and one POST, which node:crypto and the
 * global fetch already do.
 *
 *   GMAIL_SA_CLIENT_EMAIL   the service account's address
 *   GMAIL_SA_PRIVATE_KEY    its PEM, newlines escaped as \n
 *   GMAIL_SENDER            contracts@izyglobalservices.com
 *
 * THE KEY IS A CREDENTIAL AND NEVER GOES IN THE REPOSITORY. It belongs in
 * Render's environment. A private key committed to a public repository is
 * compromised the moment it is pushed, whatever is done afterwards. */

import { createSign } from 'node:crypto';
import type { MailMessage } from './types';

export interface GmailSenderConfig { clientEmail: string; privateKey: string; sender: string }

export class GmailNotConfiguredError extends Error {
    readonly code = 'podEmail.notConfigured';
    constructor() {
        super('Gmail is not configured. Set GMAIL_SA_CLIENT_EMAIL, GMAIL_SA_PRIVATE_KEY and GMAIL_SENDER.');
        this.name = 'GmailNotConfiguredError';
    }
}

/** Null rather than a throw, so a server with no Gmail still boots and the
 *  route answers 503 with a sentence instead of the process dying. */
export function gmailSenderFromEnv(env: NodeJS.ProcessEnv = process.env): GmailSenderConfig | null {
    const clientEmail = env['GMAIL_SA_CLIENT_EMAIL'];
    const privateKey = env['GMAIL_SA_PRIVATE_KEY']?.replace(/\\n/g, '\n');
    const sender = env['GMAIL_SENDER'];
    if (!clientEmail || !privateKey || !sender) return null;
    return { clientEmail, privateKey, sender };
}

export function createGmailSender(cfg: GmailSenderConfig) {
    let cached: { token: string; exp: number } | null = null;

    async function accessToken(): Promise<string> {
        const now = Math.floor(Date.now() / 1000);
        if (cached && cached.exp - 60 > now) return cached.token;
        const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
            iss: cfg.clientEmail, sub: cfg.sender, scope: 'https://www.googleapis.com/auth/gmail.send',
            aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
        })}`;
        const sig = createSign('RSA-SHA256').update(unsigned).sign(cfg.privateKey).toString('base64url');
        const res = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion: `${unsigned}.${sig}`,
            }),
        });
        /* The body of a token failure names the fault and nothing else --
           invalid_grant when the delegation is missing, unauthorized_client
           when the scope is not on the allow-list. It carries no key
           material, so it is safe to put in the message a person reads. */
        if (!res.ok) throw new Error(`Gmail token error ${res.status}: ${await res.text()}`);
        const j = (await res.json()) as { access_token: string; expires_in: number };
        cached = { token: j.access_token, exp: now + j.expires_in };
        return j.access_token;
    }

    return async function sendMail(msg: MailMessage): Promise<{ messageId: string }> {
        /* The delegation is for ONE mailbox. A caller asking to send as
           anything else is a bug, and this is the cheaper place to find it
           than Google's 403. */
        if (msg.from !== cfg.sender) throw new Error('sender not permitted');
        const res = await fetch('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media', {
            method: 'POST',
            headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'message/rfc822' },
            body: buildMime(msg),
        });
        if (!res.ok) throw new Error(`Gmail send error ${res.status}: ${await res.text()}`);
        const j = (await res.json()) as { id: string };
        return { messageId: j.id };
    };
}

/* ── THE MESSAGE ITSELF.
 *
 * Exported for the tests: the headers and the boundary structure are the
 * part most likely to break silently, because Gmail accepts a message whose
 * body a mail client then renders as the raw base64 of a zip.
 *
 * THE BODY IS BASE64, NOT 7bit. The design this came from declared 7bit over
 * a UTF-8 body, which is a lie the moment a pharmacy name or a driver's name
 * carries an accent -- and two of ours do. 7bit promises every octet is
 * under 128; base64 promises nothing and is always true. */
export function buildMime(m: MailMessage): string {
    const boundary = `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    const wrap = (b64: string) => b64.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
    const lines = [
        `From: ${m.from}`,
        `To: ${m.to.join(', ')}`,
        `Subject: ${m.subject}`,
        'MIME-Version: 1.0',
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrap(Buffer.from(m.text, 'utf8').toString('base64')),
        '',
    ];
    for (const a of m.attachments) {
        lines.push(
            `--${boundary}`,
            `Content-Type: ${a.contentType}; name="${a.filename}"`,
            'Content-Transfer-Encoding: base64',
            `Content-Disposition: attachment; filename="${a.filename}"`,
            '',
            wrap(a.content.toString('base64')),
            '',
        );
    }
    lines.push(`--${boundary}--`, '');
    return lines.join('\r\n');
}
