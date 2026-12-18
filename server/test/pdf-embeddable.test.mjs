/* Every way a photograph used to arrive at the PDF and not be drawn.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * On 17 December 2026 the shrinker gained greyscale rungs so that a heavy
 * day could be compressed to fit rather than refused. The next day's export
 * had 82 of its 118 proofs BLANK: the writer declared /DeviceRGB over a
 * one-channel stream, and a strict reader given one channel after being
 * told there are three gives up rather than approximating.
 *
 * Fixing that declaration would have fixed that day. These tests exist
 * because it would not have fixed the others -- a webp too small to be
 * shrunk, an iPhone's HEIC, a progressive JPEG, a scanner's CMYK, a
 * sideways photograph whose EXIF flag PDF has never heard of. Each was
 * silent: the document said a photograph was there and showed white.
 *
 * So the assertion is not "the greyscale case works". It is that whatever
 * goes in, what comes out of ensureEmbeddable is something buildPdf draws,
 * declared as what it actually is.
 */

import { describe, it, expect } from 'vitest';
import { ensureEmbeddable } from '../src/core/images/shrink.ts';
import { buildPdf, jpegInfo, Page } from '../src/core/pdf/writer.ts';

let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* optional, as in production */ }

const base = () => sharp({
    create: { width: 40, height: 24, channels: 3, background: { r: 30, g: 120, b: 200 } },
});

/** Put it through the real writer and report what the page says about it. */
function embed(bytes) {
    const page = new Page();
    page.image('Ph0', 54, 300, 200, 150);
    const pdf = buildPdf([page], { title: 'Proof' }, new Date('2026-12-18T12:00:00Z'),
        [{ name: 'Ph0', bytes }]).toString('latin1');
    return {
        drawn: pdf.includes('/Subtype /Image') && pdf.includes('/Ph0 Do'),
        gray: pdf.includes('/ColorSpace /DeviceGray'),
        rgb: pdf.includes('/ColorSpace /DeviceRGB'),
    };
}

describe.runIf(sharp)('whatever a courier uploaded, the page draws it', () => {
    it('greyscale JPEG: the fault that was reported', async () => {
        /* 82 of 118. The bytes were always fine; the declaration was not. */
        const grey = await base().greyscale().toColourspace('b-w').jpeg().toBuffer();
        expect(jpegInfo(grey).components).toBe(1);

        const out = await ensureEmbeddable(grey, 'image/jpeg');
        expect(out.embeddable).toBe(true);
        const page = embed(out.bytes);
        expect(page.drawn).toBe(true);
        expect(page.gray, 'declared as the one channel it actually has').toBe(true);
    });

    it('webp: accepted on upload, and PDF has no filter for it', async () => {
        /* The shrinker converts a big one. A SMALL one skipped the shrinker
           entirely and reached the writer still webp, which dropped it. */
        const webp = await base().webp().toBuffer();
        const out = await ensureEmbeddable(webp, 'image/webp');
        expect(out.embeddable).toBe(true);
        expect(out.contentType).toBe('image/jpeg');
        expect(embed(out.bytes).drawn).toBe(true);
    });

    it('progressive JPEG: drawn by some readers and refused by others', async () => {
        /* Which makes it a blank page on the client's desk rather than on
           ours -- the worst kind to ship. */
        const prog = await base().jpeg({ progressive: true }).toBuffer();
        expect(jpegInfo(prog).progressive).toBe(true);

        const out = await ensureEmbeddable(prog, 'image/jpeg');
        expect(jpegInfo(out.bytes).progressive, 'rewritten as baseline').toBe(false);
        expect(embed(out.bytes).drawn).toBe(true);
    });

    it('CMYK JPEG: four channels, and a negative if guessed at', async () => {
        const cmyk = await base().toColourspace('cmyk').jpeg().toBuffer();
        const out = await ensureEmbeddable(cmyk, 'image/jpeg');
        expect(out.embeddable).toBe(true);
        expect(jpegInfo(out.bytes).components, 'converted, not declared CMYK').toBe(3);
        expect(embed(out.bytes).rgb).toBe(true);
    });

    it('a sideways photograph is turned upright, not merely drawn', async () => {
        /* `.rotate()` runs when a picture is re-encoded, and a picture
           under the size floor is never re-encoded. PDF has no idea EXIF
           exists, so the sheet printed on its side: visible, and not
           readable, which was the entire point of sending it. */
        const tall = await sharp({
            create: { width: 40, height: 24, channels: 3, background: { r: 10, g: 10, b: 10 } },
        }).withMetadata({ orientation: 6 }).jpeg().toBuffer();

        const out = await ensureEmbeddable(tall, 'image/jpeg');
        const info = jpegInfo(out.bytes);
        /* 6 means "rotate 90": the stored 40x24 must come out 24x40. */
        expect([info.width, info.height], 'the rotation is baked into the pixels').toEqual([24, 40]);
        expect(embed(out.bytes).drawn).toBe(true);
    });

    it('leaves an ordinary phone photograph completely alone', async () => {
        /* The common case must not pay for any of the above: no decode, no
           re-encode, no second copy of a patient's doorstep. */
        const plain = await base().jpeg().toBuffer();
        const out = await ensureEmbeddable(plain, 'image/jpeg');
        expect(out.bytes).toBe(plain);
        expect(out.contentType).toBe('image/jpeg');
    });

    it('says so rather than showing white when nothing can be done', async () => {
        /* A truncated upload, or a HEIC with no codec compiled in. The
           document prints the format sentence; it does not print a frame
           with nothing in it, which is what a reader believes. */
        const junk = Buffer.from('not a picture at all, just bytes', 'utf8');
        const out = await ensureEmbeddable(junk, 'image/heic');
        expect(out.embeddable).toBe(false);
        expect(embed(out.bytes).drawn, 'the writer refuses it too').toBe(false);
    });
});
