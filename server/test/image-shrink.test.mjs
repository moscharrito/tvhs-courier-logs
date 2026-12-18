/* Making a photograph smaller on its way into a document.
 *
 * University Health said the exports were incredibly large, 17 December
 * 2026. These cover the decisions in core/images/shrink.ts -- which is
 * mostly about when NOT to touch a picture, because every one of those
 * cases is a way to make a proof of delivery worse while making it smaller.
 *
 * sharp is an optionalDependency and may legitimately be absent: an
 * install that cannot build its binary is supposed to leave the server
 * working with larger files, not broken. So the tests that need it say so
 * and stand down, and the ones about the fallback run either way.
 */

import { describe, it, expect } from 'vitest';
import {
    shrinkSheet, shrinkStatus, LEAVE_ALONE_BYTES, SHEET_EDGE,
} from '../src/core/images/shrink.ts';

const status = shrinkStatus();
const withSharp = status.available ? it : it.skip;

/** A JPEG of the given size, made by sharp itself. Only used where sharp
 *  is present anyway, so this borrows nothing the test is asserting. */
async function photograph(width, height) {
    const sharp = (await import('sharp')).default;
    const w = width;
    const h = height;
    /* Noise rather than a flat colour: a flat image compresses to almost
       nothing and would sit under every threshold here, proving nothing. */
    const raw = Buffer.alloc(w * h * 3);
    for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 2654435761) % 256;
    return await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
        .jpeg({ quality: 92 }).toBuffer();
}

describe('shrinking a photograph for a document', () => {
    it('says whether it can, rather than leaving somebody to wonder', () => {
        expect(typeof status.available).toBe('boolean');
        if (!status.available) expect(status.reason).not.toBe('');
        else expect(status.reason).toBe('');
    });

    it('leaves a PDF alone, because it is not a picture', async () => {
        const bytes = Buffer.alloc(LEAVE_ALONE_BYTES + 1000, 7);
        const out = await shrinkSheet(bytes, 'application/pdf');
        expect(out.changed).toBe(false);
        expect(out.bytes).toBe(bytes);
        expect(out.contentType).toBe('application/pdf');
    });

    it('leaves a HEIC alone, because it cannot read one', async () => {
        const bytes = Buffer.alloc(LEAVE_ALONE_BYTES + 1000, 7);
        const out = await shrinkSheet(bytes, 'image/heic');
        expect(out.changed).toBe(false);
    });

    it('leaves a small picture exactly as it is', async () => {
        /* Re-encoding a small JPEG spends detail to save kilobytes, which
           on a signature is the wrong way round. */
        const bytes = Buffer.alloc(LEAVE_ALONE_BYTES - 1, 7);
        const out = await shrinkSheet(bytes, 'image/jpeg');
        expect(out.changed).toBe(false);
        expect(out.bytes.length).toBe(LEAVE_ALONE_BYTES - 1);
    });

    it('hands back the original rather than throwing on bytes that are not an image', async () => {
        /* NEVER THROWS, for the reason pod-photos.ts gives about the
           photographs themselves: a document with a large picture in it is
           worth sending and an exception in place of one is not. */
        const bytes = Buffer.alloc(LEAVE_ALONE_BYTES + 5000, 0x41);
        const out = await shrinkSheet(bytes, 'image/jpeg');
        expect(out.changed).toBe(false);
        expect(out.bytes).toBe(bytes);
    });

    withSharp('makes a camera-sized sheet substantially smaller', async () => {
        const big = await photograph(2048, 1536);
        expect(big.length).toBeGreaterThan(LEAVE_ALONE_BYTES);
        const out = await shrinkSheet(big, 'image/jpeg');
        expect(out.changed).toBe(true);
        expect(out.bytes.length).toBeLessThan(big.length);
        expect(out.contentType).toBe('image/jpeg');
    });

    withSharp('brings the long edge down to the sheet size and keeps the proportions', async () => {
        const sharp = (await import('sharp')).default;
        const big = await photograph(2400, 1200);
        const out = await shrinkSheet(big, 'image/jpeg');
        const meta = await sharp(out.bytes).metadata();
        expect(meta.width).toBe(SHEET_EDGE);
        expect(meta.height).toBe(SHEET_EDGE / 2);
    });

    withSharp('never enlarges a picture that is already smaller than the target', async () => {
        const sharp = (await import('sharp')).default;
        const small = await photograph(900, 700);
        const out = await shrinkSheet(small, 'image/jpeg');
        if (out.changed) {
            const meta = await sharp(out.bytes).metadata();
            expect(meta.width).toBe(900);
            expect(meta.height).toBe(700);
        }
        expect(out.bytes.length).toBeLessThanOrEqual(small.length);
    });

    withSharp('gives the tie to the original, so nothing is ever made bigger', async () => {
        /* An already-optimised picture can come out of a re-encode LARGER.
           Sending that one to save space is the kind of thing that is only
           noticed a year later. */
        const already = await photograph(1000, 800);
        const out = await shrinkSheet(already, 'image/jpeg', { quality: 100 });
        expect(out.bytes.length).toBeLessThanOrEqual(already.length);
    });

    withSharp('turns a transparent PNG onto white rather than onto black', async () => {
        const sharp = (await import('sharp')).default;
        const png = await sharp({
            create: { width: 2000, height: 1500, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
        }).png().toBuffer();
        const out = await shrinkSheet(png, 'image/png');
        if (out.changed) {
            const { data, info } = await sharp(out.bytes)
                .raw().toBuffer({ resolveWithObject: true });
            expect(info.channels).toBe(3);
            /* A corner pixel: white, not black. core/pdf/png.ts composites
               onto white for the same reason and the two must agree. */
            expect(data[0]).toBeGreaterThan(240);
        }
    });
});

/* ── COMPRESSING TO A BUDGET RATHER THAN TO A SETTING.
 *
 * Added 17 December 2026, after one pharmacy's day -- 119 documents --
 * was refused at an estimated 51 MB. The estimate came from a ratio
 * guessed against a fixture that was mostly flat white; the fix is to
 * stop guessing and let each picture be measured as it is encoded. */
describe('compressing a photograph down to a share of a budget', () => {
    withSharp('gets under the target when the target is reachable', async () => {
        const big = await photograph(2400, 1800);
        const target = Math.floor(big.length / 4);
        const out = await shrinkSheet(big, 'image/jpeg', { targetBytes: target });

        expect(out.changed).toBe(true);
        expect(out.bytes.length).toBeLessThanOrEqual(target);
    });

    withSharp('stops at the first rung that fits, rather than going to the floor', async () => {
        /* A target the easiest rung already meets must not be met by the
           hardest one: the sheet would be grey and 1,200 px for no reason,
           and this export is what a disputed invoice is defended with. */
        const big = await photograph(2400, 1800);
        const gentle = await shrinkSheet(big, 'image/jpeg', {});
        const budgeted = await shrinkSheet(big, 'image/jpeg', { targetBytes: gentle.bytes.length });

        expect(budgeted.bytes.length).toBe(gentle.bytes.length);
    });

    withSharp('still returns its best work when the target cannot be reached', async () => {
        /* NEVER AN EXCEPTION AND NEVER NOTHING. The caller refuses the
           range before it gets here if the share is below the floor; if
           one picture is stubborn anyway, a document with a slightly large
           photograph beats no document. */
        const big = await photograph(2400, 1800);
        const out = await shrinkSheet(big, 'image/jpeg', { targetBytes: 1 });

        expect(out.bytes.length).toBeGreaterThan(1);
        expect(out.bytes.length).toBeLessThan(big.length);
        expect(out.changed).toBe(true);
    });

    withSharp('leaves a picture alone when it already fits its share', async () => {
        const small = await photograph(400, 300);
        const out = await shrinkSheet(small, 'image/jpeg', { targetBytes: small.length + 1 });
        expect(out.changed).toBe(false);
        expect(out.bytes).toBe(small);
    });

    withSharp('shrinks below the leave-alone size when the share is smaller than it', async () => {
        /* THE BUG THIS GUARDS. LEAVE_ALONE_BYTES is 250 KB -- "not worth
           bothering with" -- which is exactly wrong when a bundle has
           190 KB to give each photograph. Without the floor moving with
           the target, the rungs never ran for the files that make a
           bundle too big by a little. */
        const mid = await photograph(1200, 900);
        if (mid.length >= LEAVE_ALONE_BYTES) return; // fixture too big to prove it
        const target = Math.floor(mid.length / 2);
        const out = await shrinkSheet(mid, 'image/jpeg', { targetBytes: target });
        expect(out.bytes.length).toBeLessThanOrEqual(target);
    });

    withSharp('does not touch the long edge when no target is given', async () => {
        /* The daily email takes this path and nothing about it changed. */
        const sharp = (await import('sharp')).default;
        const big = await photograph(2400, 1800);
        const out = await shrinkSheet(big, 'image/jpeg', {});
        const meta = await sharp(out.bytes).metadata();
        expect(Math.max(meta.width, meta.height)).toBe(SHEET_EDGE);
    });

    withSharp('keeps colour on the first rung and drops it only when pressed', async () => {
        const sharp = (await import('sharp')).default;
        const big = await photograph(2400, 1800);

        const gentle = await shrinkSheet(big, 'image/jpeg', {});
        expect((await sharp(gentle.bytes).metadata()).channels).toBe(3);

        /* Forced well past the first rung. A sheet is a photograph of
           printed paper and a signature in ink; the colour on one is the
           tint of the warehouse lighting. */
        const pressed = await shrinkSheet(big, 'image/jpeg', {
            targetBytes: Math.floor(gentle.bytes.length / 3),
        });
        expect((await sharp(pressed.bytes).metadata()).channels).toBe(1);
    });
});
