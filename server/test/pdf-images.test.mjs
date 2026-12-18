/* Photographs inside the proof of delivery.
 *
 * University Health asked for "proof-of-delivery documentation, including
 * recipient name, signature, delivery date and time, location, photographs".
 * The document could carry every one of those except the last: the writer
 * drew vectors and said so in its first comment, so a courier could
 * photograph a signed form and the PDF would only mention that one existed.
 *
 * PDF understands JPEG natively through DCTDecode, so the bytes go in exactly
 * as they came off the camera. These tests are mostly about what happens when
 * they are not what we expected. */

import { describe, it, expect } from 'vitest';
import { buildPdf, jpegSize, jpegInfo, Page } from '../src/core/pdf/writer.ts';

/* A one-pixel JPEG. Enough to have a real start-of-frame marker to read. */
const JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a'
    + 'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA'
    + 'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');

const asText = (pdf) => pdf.toString('latin1');

/* Optional, exactly as it is in production: the shrinker is skipped when it
   will not load, and so are the tests that need a real encoder's output. */
let sharp = null;
try { sharp = (await import('sharp')).default; } catch { /* not installed */ }

describe('reading a JPEG', () => {
    it('finds the size in the start-of-frame marker', () => {
        expect(jpegSize(JPEG)).toEqual({ width: 1, height: 1 });
    });

    it('returns null for anything that is not one', () => {
        /* The caller leaves the photograph out on null. A picture a reader
           refuses to open is worse than a document saying there is one. */
        for (const junk of [
            Buffer.alloc(0),
            Buffer.from('not a jpeg at all'),
            Buffer.from([0xff, 0xd8]),                    // truncated
            Buffer.from([0x89, 0x50, 0x4e, 0x47]),        // a PNG
        ]) {
            expect(jpegSize(junk)).toBeNull();
        }
    });

    it('does not loop forever on a malformed segment length', () => {
        /* A zero length would step nowhere and spin. */
        const bad = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        expect(jpegSize(bad)).toBeNull();
    });
});

describe('the colourspace it is declared with', () => {
    /* ── THE BUG THIS EXISTS FOR, 18 December 2026.
     *
     * The embed path declared `/ColorSpace /DeviceRGB` for every JPEG. That
     * was true of every photograph for eighteen months, because they all
     * came off a phone with three channels.
     *
     * On 17 December the shrinker gained greyscale rungs so a heavy day
     * could be compressed to fit rather than refused, and those write ONE
     * channel. A reader handed one channel after being told there are three
     * does not approximate -- it gives up, and the page comes out blank.
     * 82 of the 118 proofs in the first real export after that change were
     * blank. Every byte was present and correct; the one number saying how
     * to read them was wrong.
     *
     * Built with sharp rather than pasted as base64 so the fixture is a real
     * encoder's output, which is what the live path will hand it. */
    const pixels = () => ({
        create: { width: 8, height: 8, channels: 3, background: { r: 120, g: 90, b: 40 } },
    });

    it.runIf(sharp)('says DeviceGray for a one-channel JPEG', async () => {
        const grey = await sharp(pixels()).greyscale().toColourspace('b-w').jpeg().toBuffer();
        expect(jpegInfo(grey).components, 'the fixture really is one channel').toBe(1);

        const page = new Page();
        page.image('Ph0', 54, 400, 200, 150);
        const pdf = buildPdf([page], { title: 'Proof' }, new Date(), [{ name: 'Ph0', bytes: grey }])
            .toString('latin1');
        expect(pdf).toContain('/ColorSpace /DeviceGray');
        expect(pdf).not.toContain('/ColorSpace /DeviceRGB');
    });

    it.runIf(sharp)('still says DeviceRGB for a three-channel one', async () => {
        const colour = await sharp(pixels()).jpeg().toBuffer();
        expect(jpegInfo(colour).components).toBe(3);

        const page = new Page();
        page.image('Ph0', 54, 400, 200, 150);
        const pdf = buildPdf([page], { title: 'Proof' }, new Date(), [{ name: 'Ph0', bytes: colour }])
            .toString('latin1');
        expect(pdf).toContain('/ColorSpace /DeviceRGB');
    });

    it.runIf(sharp)('reads progressive off the frame marker', async () => {
        /* Not embedded differently -- DCTDecode is specified for baseline,
           so the shrinker re-encodes these instead. This asserts only that
           the reader can tell, which is what that decision rests on. */
        const prog = await sharp(pixels()).jpeg({ progressive: true }).toBuffer();
        const base = await sharp(pixels()).jpeg({ progressive: false }).toBuffer();
        expect(jpegInfo(prog).progressive).toBe(true);
        expect(jpegInfo(base).progressive).toBe(false);
    });
});

describe('embedding it', () => {
    const withPhoto = () => {
        const page = new Page();
        page.text('Proof of delivery', 54, 700);
        page.image('Ph0', 54, 400, 200, 150);
        return buildPdf([page], { title: 'Proof' }, new Date('2026-09-30T12:00:00Z'),
            [{ name: 'Ph0', bytes: JPEG }]);
    };

    it('writes an image object and names it on the page', () => {
        const pdf = asText(withPhoto());
        expect(pdf).toContain('/Subtype /Image');
        expect(pdf).toContain('/Filter /DCTDecode');
        expect(pdf).toContain('/XObject << /Ph0');
        expect(pdf).toContain('/Ph0 Do');
    });

    it('keeps the JPEG bytes intact', () => {
        /* Everything here is written as latin1, which maps 0..255 straight
           through. utf8 would corrupt the photograph and the only symptom
           would be a picture that will not open. */
        const pdf = withPhoto();
        expect(pdf.includes(JPEG)).toBe(true);
    });

    it('declares the pixel size it read, not the box it was drawn in', () => {
        const pdf = asText(withPhoto());
        expect(pdf).toContain('/Width 1 /Height 1');
    });

    it('positions with a matrix rather than resampling', () => {
        const pdf = asText(withPhoto());
        expect(pdf).toContain('200 0 0 150 54 400 cm');
        /* Saved and restored, so the transform cannot leak into later marks. */
        expect(pdf).toContain('q\n200 0 0 150 54 400 cm');
        expect(pdf).toContain('/Ph0 Do\nQ');
    });

    it('leaves out an unreadable photograph and does not name it', () => {
        /* The failure that matters: naming a resource that was dropped makes
           the whole file invalid, so a bad photo would take the document with
           it rather than just being absent. */
        const page = new Page();
        page.image('Ph0', 54, 400, 200, 150);
        const pdf = asText(buildPdf([page], { title: 'Proof' }, new Date(),
            [{ name: 'Ph0', bytes: Buffer.from('not a jpeg') }]));

        expect(pdf).not.toContain('/XObject');
        expect(pdf).not.toContain('/Subtype /Image');
    });

    it('still produces a document with no photographs at all', () => {
        const page = new Page();
        page.text('Proof of delivery', 54, 700);
        const pdf = asText(buildPdf([page], { title: 'Proof' }));
        expect(pdf.startsWith('%PDF-1.4')).toBe(true);
        expect(pdf).not.toContain('/XObject');
        expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    });

    it('keeps the cross-reference table honest once images are in it', () => {
        /* Byte offsets are what a reader seeks on. Adding binary objects is
           exactly where an off-by-one would appear, and a reader would report
           only "damaged file". */
        const pdf = asText(withPhoto());
        const xrefAt = Number(pdf.slice(pdf.lastIndexOf('startxref') + 9).trim().split('\n')[0]);
        expect(pdf.slice(xrefAt, xrefAt + 4)).toBe('xref');

        const declared = Number(/\/Size (\d+)/.exec(pdf)[1]);
        const rows = pdf.slice(xrefAt).split('\n').filter((l) => / 00000 n $/.test(l) || / 65535 f $/.test(l));
        expect(rows.length).toBe(declared);
    });

    it('points every offset at the object it claims', () => {
        const pdf = asText(withPhoto());
        const xrefAt = Number(pdf.slice(pdf.lastIndexOf('startxref') + 9).trim().split('\n')[0]);
        const rows = pdf.slice(xrefAt).split('\n').filter((l) => / 00000 n $/.test(l));
        rows.forEach((row, i) => {
            const at = Number(row.slice(0, 10));
            expect(pdf.slice(at, at + String(i + 1).length + 6)).toBe(`${i + 1} 0 obj`);
        });
    });
});
