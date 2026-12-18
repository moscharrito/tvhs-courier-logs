import { describe, it, expect } from 'vitest';
import {
    smtpSenderFromEnv, createSmtpSender, SmtpNotConfiguredError,
} from '../src/core/podEmail/smtpSender';
import { maxPartBytesFromEnv, MAX_PART_BYTES } from '../src/core/podEmail/types';

const FULL = {
    SMTP_HOST: 'smtp.example.net',
    SMTP_USER: 'robot@example.net',
    SMTP_PASS: 'not-a-real-password',
};

describe('reading the SMTP settings', () => {
    it('is null when nothing is set, so a server with no mail still boots', () => {
        /* The route answers 503 with a sentence. A throw here would be a
           process that dies over mail it may never be asked to send. */
        expect(smtpSenderFromEnv({})).toBeNull();
    });

    it('is null when the password alone is missing, rather than half-configured', () => {
        const { SMTP_PASS: _omitted, ...rest } = FULL;
        expect(smtpSenderFromEnv(rest)).toBeNull();
    });

    it('defaults to 465 and implicit TLS', () => {
        const cfg = smtpSenderFromEnv({ ...FULL });
        expect(cfg).not.toBeNull();
        expect(cfg?.port).toBe(465);
        expect(cfg?.secure).toBe(true);
    });

    it('opens in the clear on 587, which is the one port that expects it', () => {
        /* THE PORT DECIDES, and there is deliberately no separate flag.
           Two settings that can disagree is how you end up speaking TLS at
           a server waiting for EHLO, which fails as a timeout rather than
           as anything that says what is wrong. */
        const cfg = smtpSenderFromEnv({ ...FULL, SMTP_PORT: '587' });
        expect(cfg?.secure).toBe(false);
    });

    it('still uses implicit TLS on an unusual port, rather than guessing clear', () => {
        const cfg = smtpSenderFromEnv({ ...FULL, SMTP_PORT: '2465' });
        expect(cfg?.secure).toBe(true);
    });

    it('refuses a port that is not a port instead of dialling NaN', () => {
        expect(smtpSenderFromEnv({ ...FULL, SMTP_PORT: 'eight' })).toBeNull();
        expect(smtpSenderFromEnv({ ...FULL, SMTP_PORT: '70000' })).toBeNull();
    });

    it('sends from the authenticated mailbox when no sender is named', () => {
        /* Hostinger, like most hosts, refuses a From that is not the
           mailbox that authenticated. Defaulting to it is the case that
           does not get silently rewritten by the server. */
        expect(smtpSenderFromEnv({ ...FULL })?.sender).toBe('robot@example.net');
    });

    it('takes a different sender when one is named', () => {
        const cfg = smtpSenderFromEnv({ ...FULL, SMTP_SENDER: 'contracts@example.net' });
        expect(cfg?.sender).toBe('contracts@example.net');
    });
});

describe('sending one', () => {
    /** A transport that records instead of connecting. */
    const spy = () => {
        const sent = [];
        const make = () => ({
            sendMail: async (m) => { sent.push(m); return { messageId: '<abc@example.net>' }; },
        });
        return { sent, make };
    };

    const msg = {
        from: 'ignored@example.net',
        to: ['billing@example.org'],
        subject: 'Proofs of delivery',
        text: 'Attached.',
        attachments: [{ filename: 'a.zip', content: Buffer.from('zip'), contentType: 'application/zip' }],
    };

    it('sends from the configured mailbox and not from the message', async () => {
        /* THE MESSAGE'S OWN `from` IS DELIBERATELY IGNORED. The server will
           refuse anything but the authenticated mailbox, so taking it from
           the message turns a configuration mistake into a send that dies
           partway through a day's run instead of one that never starts. */
        const { sent, make } = spy();
        const cfg = smtpSenderFromEnv({ ...FULL, SMTP_SENDER: 'contracts@example.net' });
        await createSmtpSender(cfg, make)(msg);

        expect(sent).toHaveLength(1);
        expect(sent[0].from).toBe('contracts@example.net');
        expect(sent[0].from).not.toBe(msg.from);
    });

    it('carries the recipients, the subject and the attachment through', async () => {
        const { sent, make } = spy();
        await createSmtpSender(smtpSenderFromEnv({ ...FULL }), make)(msg);

        expect(sent[0].to).toEqual(['billing@example.org']);
        expect(sent[0].subject).toBe('Proofs of delivery');
        expect(sent[0].attachments).toHaveLength(1);
        expect(sent[0].attachments[0].filename).toBe('a.zip');
        expect(sent[0].attachments[0].content.toString()).toBe('zip');
    });

    it('returns the message id, which is what the audit row keeps', async () => {
        const { make } = spy();
        const out = await createSmtpSender(smtpSenderFromEnv({ ...FULL }), make)(msg);
        expect(out.messageId).toBe('<abc@example.net>');
    });

    it('opens one connection for a day of parts, not one per message', async () => {
        /* A fresh TLS handshake and AUTH per part is slow enough to matter
           across nine pharmacies, and from the far end it looks like
           somebody trying passwords. */
        let made = 0;
        const make = () => {
            made += 1;
            return { sendMail: async () => ({ messageId: '<x@example.net>' }) };
        };
        const send = createSmtpSender(smtpSenderFromEnv({ ...FULL }), make);
        await send(msg);
        await send(msg);
        await send(msg);
        expect(made).toBe(1);
    });

    it('does not put the password in the error when the server rejects it', async () => {
        /* A failed send is logged, and a log line carrying the mailbox
           password is a credential in a file somebody will paste into a
           chat window to ask what is wrong. */
        const make = () => ({
            sendMail: async () => { throw new Error('535 Authentication failed'); },
        });
        const send = createSmtpSender(smtpSenderFromEnv({ ...FULL }), make);
        await expect(send(msg)).rejects.toThrow(/535/);
        await expect(send(msg)).rejects.not.toThrow(/not-a-real-password/);
    });
});

describe('the size a message may reach', () => {
    it('is Gmail\u2019s when nothing says otherwise', () => {
        expect(maxPartBytesFromEnv({})).toBe(MAX_PART_BYTES);
    });

    it('takes the host\u2019s documented cap in whole megabytes', () => {
        /* 35 MB is a common Hostinger figure. The payload has to come out
           under it once base64 has added a third. */
        const bytes = maxPartBytesFromEnv({ MAIL_MAX_MESSAGE_MB: '35' });
        expect(bytes).toBeGreaterThan(MAX_PART_BYTES);
        expect(bytes * (4 / 3)).toBeLessThan(35 * 1024 * 1024);
    });

    it('leaves room for base64 rather than taking the number at face value', () => {
        /* THE BUG THIS CONSTANT WAS BORN FROM: a previous design set the
           payload to the message cap and every part near it was refused at
           send time, after the photographs had been fetched and zipped. */
        expect(maxPartBytesFromEnv({ MAIL_MAX_MESSAGE_MB: '25' })).toBeLessThan(25 * 1024 * 1024 * 0.75);
    });

    it('falls back rather than booting a server with a mistyped size', () => {
        for (const bad of ['', 'thirty', '0', '-5', '99999']) {
            expect(maxPartBytesFromEnv({ MAIL_MAX_MESSAGE_MB: bad })).toBe(MAX_PART_BYTES);
        }
    });
});

describe('the error that says mail is off', () => {
    it('names SMTP, not Google Workspace', () => {
        /* The Gmail sender needs domain-wide delegation, which needs a
           Workspace tenant. This company's mail is on Hostinger, so that
           sentence sent somebody to configure something that could not
           exist -- see the note at the top of smtpSender.ts. */
        const e = new SmtpNotConfiguredError();
        expect(e.message).toMatch(/SMTP_HOST/);
        expect(e.message).not.toMatch(/GMAIL/);
        expect(e.code).toBe('podEmail.notConfigured');
    });
});
