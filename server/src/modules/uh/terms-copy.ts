/* The driver's own copy of what they accepted: a PDF, and the email it rides
 * in (30 December 2026).
 *
 * PURE. Nothing here reads the database or sends anything; it turns an
 * acceptance row into bytes and a message, and modules/uh/terms.ts decides
 * whether and where to send it. That is what makes it testable without a
 * mail server, and it is also why it is a separate file: the router is
 * about who may do what, and this is about what the document looks like.
 *
 * WHY NOT THE NOTIFICATION MAILER. core/notify/ses.ts refuses any text that
 * looks like a street address or carries a five-digit number -- the guard
 * that keeps patient data out of email -- and the terms carry the company's
 * telephone numbers, a date and a county. They are not patient data, but the
 * guard cannot know that. The SMTP sender behind the proof-of-delivery email
 * has no such guard, carries attachments, and is the one that already sends
 * documents on the company's behalf, so this goes the same way.
 *
 * WHAT THE DOCUMENT CARRIES: the full text as published, every box with
 * whether it was ticked, the name the driver typed, and the moment on the
 * project's own clock. It does not carry the IP address or the browser
 * string -- those are on the row for a dispute and are nobody's business in
 * an inbox.
 */

import { Page, PAGE, buildPdf, wrap } from '../../core/pdf/writer';
import type { MailMessage } from '../../core/podEmail/types';

export interface TermsCopyInput {
    company: string;
    title: string;
    version: string;
    body: string;
    boxes: { label: string; ticked: boolean }[];
    fullName: string;
    username: string;
    /** The moment on the project's clock, e.g. "2026-12-30 14:05:09 CST". */
    atLocal: string;
    /** The same instant, ISO 8601 UTC. */
    at: string;
}

const MARGIN = 54;
const WIDTH = PAGE.width - MARGIN * 2;
const TOP = PAGE.height - 60;
const BOTTOM = 60;

/* What a line of the published text is. The convention is deliberately
 * tiny so a person can write the terms in a text editor: a blank line ends
 * a paragraph, a line that starts with a number and a full stop is a
 * heading, a line that starts with a dash or a bullet is a bullet. The
 * web dialog reads the same convention (web/src/app/TermsGate.tsx). */
export type TermsLine =
    | { kind: 'blank' }
    | { kind: 'heading'; text: string }
    | { kind: 'bullet'; text: string }
    | { kind: 'text'; text: string };

export function classifyLine(raw: string): TermsLine {
    const line = raw.replace(/\s+$/, '');
    if (line.trim() === '') return { kind: 'blank' };
    if (/^\d+\.\s+\S/.test(line)) return { kind: 'heading', text: line.trim() };
    const bullet = /^\s*[-•*]\s+(.*)$/.exec(line);
    if (bullet) return { kind: 'bullet', text: bullet[1]!.trim() };
    return { kind: 'text', text: line.trim() };
}

/** Consecutive text lines are one paragraph, the way a text editor wraps. */
export function termsBlocks(body: string): TermsLine[] {
    const out: TermsLine[] = [];
    let paragraph: string[] = [];
    const flush = () => {
        if (paragraph.length > 0) out.push({ kind: 'text', text: paragraph.join(' ') });
        paragraph = [];
    };
    for (const raw of body.split(/\r?\n/)) {
        const line = classifyLine(raw);
        if (line.kind === 'text') { paragraph.push(line.text); continue; }
        flush();
        out.push(line);
    }
    flush();
    return out;
}

/** A filename-safe version label: "1.2" stays, "1.2 (draft)" does not. */
const safeVersion = (v: string) => v.replace(/[^A-Za-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

export function termsPdf(input: TermsCopyInput): Buffer {
    const pages: Page[] = [];
    let page = new Page();
    let y = TOP;
    pages.push(page);

    const footer = (p: Page, n: number) => {
        p.text(`${input.title} | Version ${input.version}`, MARGIN, 32, { size: 8, grey: 0.45 });
        p.textRight(`Page ${n}`, PAGE.width - MARGIN, 32, { size: 8, grey: 0.45 });
    };
    const need = (height: number) => {
        if (y - height >= BOTTOM) return;
        page = new Page();
        pages.push(page);
        y = TOP;
    };
    const paragraph = (text: string, opts: { size?: number; bold?: boolean; indent?: number; grey?: number } = {}) => {
        const size = opts.size ?? 10;
        const lead = size * 1.3;
        const indent = opts.indent ?? 0;
        const lines = wrap(text, opts.bold ? 'Helvetica-Bold' : 'Helvetica', size, WIDTH - indent);
        for (const line of lines) {
            need(lead);
            page.text(line, MARGIN + indent, y, { size, font: opts.bold ? 'Helvetica-Bold' : 'Helvetica', grey: opts.grey ?? 0 });
            y -= lead;
        }
    };

    /* The head of the first page. */
    page.text(input.company, MARGIN, y, { size: 9, font: 'Helvetica-Bold', grey: 0.3 });
    y -= 22;
    paragraph(input.title, { size: 16, bold: true });
    y -= 2;
    paragraph(`Version ${input.version}`, { size: 10, grey: 0.4 });
    y -= 8;

    for (const block of termsBlocks(input.body)) {
        if (block.kind === 'blank') { y -= 5; continue; }
        if (block.kind === 'heading') {
            y -= 6;
            need(30);
            paragraph(block.text, { size: 11.5, bold: true });
            y -= 2;
            continue;
        }
        if (block.kind === 'bullet') {
            need(13);
            page.text('-', MARGIN + 4, y, { size: 10 });
            paragraph(block.text, { indent: 16 });
            y -= 2;
            continue;
        }
        paragraph(block.text);
        y -= 4;
    }

    /* The acceptance itself, on its own page so it reads as a record and
       not as the last paragraph of the terms. */
    page = new Page();
    pages.push(page);
    y = TOP;
    paragraph('ACCEPTANCE', { size: 14, bold: true });
    y -= 8;
    paragraph('The driver ticked each box below and typed their name in the TAG driver app.', { grey: 0.3 });
    y -= 8;
    for (const box of input.boxes) {
        need(16);
        page.text(box.ticked ? '[X]' : '[ ]', MARGIN, y, { size: 10, font: 'Helvetica-Bold' });
        paragraph(box.label, { indent: 24 });
        y -= 4;
    }
    y -= 10;
    paragraph(`Accepted by: ${input.fullName}`, { bold: true });
    paragraph(`Signed in as: ${input.username}`);
    paragraph(`When: ${input.atLocal} (${input.at} UTC)`);
    y -= 10;
    paragraph(
        'This electronic acceptance was recorded by the TAG platform, which keeps a permanent copy of this '
        + 'document, the boxes ticked, the name typed and the time. It has the same effect as a handwritten signature.',
        { size: 9, grey: 0.35 },
    );

    pages.forEach((p, i) => footer(p, i + 1));
    return buildPdf(pages, { title: `${input.title} v${input.version}`, subject: 'Driver acceptance' });
}

/**
 * The message. `from` is what the sender was configured with; the SMTP
 * sender overrides it with the authenticated mailbox anyway.
 */
export function acceptanceCopy(input: TermsCopyInput & { to: string; from: string }): MailMessage {
    const date = input.at.slice(0, 10);
    const filename = `Driver-Terms-v${safeVersion(input.version)}-${date}.pdf`;
    const text = [
        `Hello ${input.fullName},`,
        '',
        `This is your copy of the ${input.title}, version ${input.version}, which you accepted in the TAG driver app on ${input.atLocal}.`,
        '',
        'The full text and every box you ticked are in the attached PDF. Keep it for your records. You can also read it at any time on the You tab of the app.',
        '',
        `If you did not do this, reply to this email or call dispatch straight away.`,
        '',
        input.company,
    ].join('\n');
    return {
        from: input.from,
        to: [input.to],
        subject: `Your accepted ${input.title} (version ${input.version})`,
        text,
        attachments: [{ filename, content: termsPdf(input), contentType: 'application/pdf' }],
    };
}
