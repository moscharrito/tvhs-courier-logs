import { deflateSync } from 'node:zlib';
import { decodePng, pngSize } from './png';

/* A very small PDF writer.
 *
 * Enough to lay out a proof of delivery: Helvetica text, rules, boxes, and
 * polylines for the captured signatures. No images, no embedded fonts, no
 * compression.
 *
 * WHY BY HAND RATHER THAN A LIBRARY. This document carries patient names,
 * addresses and signatures, so every dependency in its path is something that
 * has to be reviewed, kept patched and covered by the security program we owe
 * University Health. The whole feature needs text in one standard font and
 * some straight lines, which is a few hundred lines of a format designed to be
 * written by hand. A PDF library would be a larger surface than the problem.
 *
 * The same reasoning as the SigV4 signer in core/files: small, specified,
 * verifiable things are worth writing; large unspecified ones are not.
 *
 * The output is PDF 1.4, uncompressed, with a plain cross-reference table. It
 * opens in Acrobat, Preview, Chrome and Edge. Being uncompressed makes the
 * bytes readable, which is how the tests check it and how anybody debugging a
 * malformed document will thank us later.
 */

/** Points. 72 to the inch, US Letter, because this is a US contract. */
export const PAGE = { width: 612, height: 792 } as const;

export type FontName = 'Helvetica' | 'Helvetica-Bold';

/* Character widths in 1/1000 em for the two base-14 fonts used here, from the
 * standard Adobe metrics. Only the printable ASCII range: anything outside it
 * is transliterated before it reaches this file. Used for wrapping and
 * truncating; an error here costs a slightly ragged line, never a broken
 * document. */
const WIDTHS: Record<FontName, number[]> = {
    Helvetica: [
        278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
        556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
        1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
        667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
        333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
        556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
    ],
    'Helvetica-Bold': [
        278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
        556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
        975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
        667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
        333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
        611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
    ],
};

/**
 * Reduce text to what a base-14 font can show.
 *
 * Names and addresses arrive with accents, curly quotes and the occasional
 * emoji from a phone keyboard. Without an embedded font those cannot be drawn,
 * and a proof of delivery with a mangled patient name is worse than one with a
 * plain-ASCII name, so the common cases are transliterated and the rest is
 * dropped rather than emitted as nonsense.
 */
export function toLatin(text: string): string {
    return String(text ?? '')
        .normalize('NFD')
        // Strip combining marks: é becomes e, ñ becomes n.
        .replace(/[̀-ͯ]/g, '')
        .replace(/[‘’‛]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/[–—]/g, '-')
        .replace(/…/g, '...')
        /* Punctuation this application actually writes, mapped rather than
           dropped. The middle dot separates fields all over the app, and
           silently removing it printed "stat Delivered" where the document
           meant "stat - Delivered". Found by rendering a page and reading it,
           not by reading the code. */
        .replace(/[·•]/g, '-')
        .replace(/×/g, 'x')
        .replace(/ /g, ' ')
        .replace(/[^\x20-\x7e]/g, '');
}

export function textWidth(text: string, font: FontName, size: number): number {
    const widths = WIDTHS[font];
    let total = 0;
    for (const ch of toLatin(text)) {
        const code = ch.charCodeAt(0);
        total += widths[code - 32] ?? 500;
    }
    return (total * size) / 1000;
}

/** Break text to fit a width, on spaces where possible. */
export function wrap(text: string, font: FontName, size: number, maxWidth: number): string[] {
    const words = toLatin(text).split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let line = '';
    for (const word of words) {
        const candidate = line === '' ? word : `${line} ${word}`;
        if (textWidth(candidate, font, size) <= maxWidth) {
            line = candidate;
            continue;
        }
        if (line !== '') lines.push(line);
        // A single word too long for the line: cut it rather than overflow.
        let rest = word;
        while (textWidth(rest, font, size) > maxWidth && rest.length > 1) {
            let cut = rest.length;
            while (cut > 1 && textWidth(rest.slice(0, cut), font, size) > maxWidth) cut -= 1;
            lines.push(rest.slice(0, cut));
            rest = rest.slice(cut);
        }
        line = rest;
    }
    if (line !== '') lines.push(line);
    return lines.length === 0 ? [''] : lines;
}

/** Escape for a PDF literal string. */
const pdfString = (text: string): string =>
    `(${toLatin(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;

const round = (n: number): string => (Math.round(n * 100) / 100).toString();

/* ─────────────────────────────────────────────────────────────── colour
 *
 * This writer was greyscale because the proof of delivery is: a document
 * that goes to University Health as evidence has no business carrying
 * brand colour. The delivery docket does -- it is letterhead, and the
 * wordmark is green on every other thing Izy sends out.
 *
 * `rgb` is therefore opt-in and `grey` stays the default everywhere, so no
 * existing document changes by accident. Values are 0..1, as PDF wants.
 */
export interface Rgb { r: number; g: number; b: number }

/** The fill operator for whichever was asked for. Grey unless told. */
const fillColour = (grey: number, rgb?: Rgb): string => (rgb
    ? `${round(rgb.r)} ${round(rgb.g)} ${round(rgb.b)} rg`
    : `${round(grey)} g`);
const strokeColour = (grey: number, rgb?: Rgb): string => (rgb
    ? `${round(rgb.r)} ${round(rgb.g)} ${round(rgb.b)} RG`
    : `${round(grey)} G`);

export interface Point { x: number; y: number }

/**
 * One page being drawn on.
 *
 * Coordinates are PDF coordinates: the origin is the BOTTOM left and y grows
 * upward. The document code above works in the same space rather than flipping
 * it, because a flipped wrapper is one more thing to be wrong about when a
 * signature comes out upside down.
 */
export class Page {
    private readonly ops: string[] = [];
    private readonly names = new Set<string>();

    /**
     * `rotate` turns the text about (x, y), anticlockwise, in degrees.
     *
     * ─────────────────────────────────────────────────────────────────
     * ONLY THE FOUR RIGHT ANGLES, and that is the whole feature.
     *
     * A general angle needs sin and cos in the text matrix and a caller
     * who thinks about where the baseline ends up. Every rotated label in
     * this system is a side tab on a form -- SHIPPER and RECIPIENT, read
     * bottom to top -- so the four quarter turns are exact integers in
     * the matrix and there is nothing to round wrong.
     *
     * 0 is the default and emits exactly what it emitted before this
     * parameter existed, so no existing page moves by a point.
     */
    text(
        value: string, x: number, y: number,
        opts: { font?: FontName; size?: number; grey?: number; rgb?: Rgb; rotate?: 0 | 90 | 180 | 270 } = {},
    ): void {
        const { font = 'Helvetica', size = 10, grey = 0, rgb, rotate = 0 } = opts;
        const content = toLatin(value);
        if (content === '') return;
        /* a b c d of the text matrix, which for a quarter turn is only
           ever 0, 1 or -1 -- no trigonometry and no floating point. */
        const turn: Record<number, readonly [number, number, number, number]> = {
            0: [1, 0, 0, 1],
            90: [0, 1, -1, 0],
            180: [-1, 0, 0, -1],
            270: [0, -1, 1, 0],
        };
        const [a, b, c, d] = turn[rotate] ?? turn[0]!;
        this.ops.push(
            'BT',
            fillColour(grey, rgb),
            `/${font === 'Helvetica-Bold' ? 'F2' : 'F1'} ${round(size)} Tf`,
            `${a} ${b} ${c} ${d} ${round(x)} ${round(y)} Tm`,
            `${pdfString(content)} Tj`,
            'ET',
            '0 g',
        );
    }

    /** Right-aligned at x. */
    textRight(value: string, x: number, y: number, opts: { font?: FontName; size?: number; grey?: number; rgb?: Rgb } = {}): void {
        const width = textWidth(value, opts.font ?? 'Helvetica', opts.size ?? 10);
        this.text(value, x - width, y, opts);
    }

    line(x1: number, y1: number, x2: number, y2: number, opts: { width?: number; grey?: number; rgb?: Rgb } = {}): void {
        this.ops.push(
            strokeColour(opts.grey ?? 0.7, opts.rgb),
            `${round(opts.width ?? 0.5)} w`,
            `${round(x1)} ${round(y1)} m ${round(x2)} ${round(y2)} l S`,
            '0 G',
        );
    }

    rect(
        x: number, y: number, width: number, height: number,
        opts: { grey?: number; fill?: number; rgb?: Rgb; fillRgb?: Rgb } = {},
    ): void {
        if (opts.fill !== undefined || opts.fillRgb !== undefined) {
            this.ops.push(
                fillColour(opts.fill ?? 0, opts.fillRgb),
                `${round(x)} ${round(y)} ${round(width)} ${round(height)} re f`,
                '0 g',
            );
        }
        this.ops.push(
            strokeColour(opts.grey ?? 0.7, opts.rgb),
            '0.5 w',
            `${round(x)} ${round(y)} ${round(width)} ${round(height)} re S`,
            '0 G',
        );
    }

    /** One captured stroke, already in page coordinates. */
    polyline(points: Point[], opts: { width?: number; grey?: number } = {}): void {
        const usable = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
        if (usable.length === 0) return;
        const [first, ...rest] = usable;
        this.ops.push(
            `${round(opts.grey ?? 0.1)} G`,
            `${round(opts.width ?? 1.2)} w`,
            '1 J 1 j',
            `${round(first!.x)} ${round(first!.y)} m`,
            // A single point is a dot, not an invisible zero-length line.
            ...(rest.length === 0
                ? [`${round(first!.x + 0.2)} ${round(first!.y)} l`]
                : rest.map((p) => `${round(p.x)} ${round(p.y)} l`)),
            'S',
            '0 G',
        );
    }

    /**
     * Draw a JPEG that buildPdf will embed under this name.
     *
     * The transform is the whole trick: PDF draws an image into the unit
     * square, so putting it at x, y at w by h is a matrix rather than any
     * resampling of the picture. `q` and `Q` save and restore, so the matrix
     * cannot leak into whatever is drawn after it.
     */
    image(name: string, x: number, y: number, width: number, height: number): void {
        this.names.add(name);
        this.ops.push(
            'q',
            `${round(width)} 0 0 ${round(height)} ${round(x)} ${round(y)} cm`,
            `/${name} Do`,
            'Q',
        );
    }

    /** Which images this page referenced, so its Resources can name them. */
    imageNames(): string[] {
        return [...this.names];
    }

    toContent(): string {
        return this.ops.join('\n');
    }
}

/**
 * A photograph to embed. JPEG or PNG.
 *
 * A JPEG GOES IN UNTOUCHED. PDF understands it natively through DCTDecode,
 * so the file is copied in as it came off the camera: no decoding, no
 * re-encoding, no second copy of a patient's doorstep passing through a
 * transform on the way.
 *
 * A PNG CANNOT BE, and for eighteen months that meant it was not carried at
 * all. On 8 November a real collection form turned out to be a PNG: stored,
 * bound to its order, shown on every screen, and missing from the document
 * that goes to University Health. core/pdf/png.ts now decodes it here --
 * still no image library, still a contained change, and the only picture
 * that passes through a transform is one that could not otherwise be in the
 * record at all.
 *
 * WebP, HEIC and PDF are accepted by the upload path and are still not
 * embeddable. The caller is expected to say so on the page rather than drop
 * the photograph silently; see photoPage in modules/uh/pod.ts.
 */
export interface EmbeddedImage {
    /** The name the page refers to, without the slash. */
    name: string;
    /** The file exactly as stored. */
    bytes: Buffer;
}

export interface JpegSize { width: number; height: number }

/**
 * The pixel size of anything this writer can embed.
 *
 * One call, because every caller asking "how big is it" is really asking
 * "can you print it, and in what proportions". Asking jpegSize alone was
 * how a PNG came to be reported as a storage fault: the only code that knew
 * the difference between "not a picture" and "not a JPEG" was the code that
 * could not say so.
 */
export function imageSize(bytes: Buffer): JpegSize | null {
    return jpegSize(bytes) ?? pngSize(bytes);
}

/**
 * The pixel size of a JPEG, read from its start-of-frame marker.
 *
 * Needed because PDF has to be told the dimensions, and because the drawn
 * box has to keep the picture's proportions: a doorstep squashed into a
 * square is a photograph somebody will say looks wrong.
 *
 * Returns null for anything it does not understand, and the caller then
 * leaves the photograph out and says so, rather than embedding something a
 * reader will refuse to open.
 */
export function jpegSize(bytes: Buffer): JpegSize | null {
    const info = jpegInfo(bytes);
    return info === null ? null : { width: info.width, height: info.height };
}

/**
 * What the frame header says, not only how big it is.
 *
 * ── WHY THE COMPONENT COUNT HAD TO COME OUT OF HERE. On 17 December 2026
 * the photograph shrinker gained greyscale rungs, so that a heavy day could
 * be compressed to fit rather than refused. Those rungs write a ONE-channel
 * JPEG. The embed path below had always declared `/ColorSpace /DeviceRGB`,
 * because every photograph before them came off a phone with three.
 *
 * A reader handed a one-channel stream it was told has three does not
 * approximate: it gives up and the page comes out blank. In the first real
 * export after that change, 82 of 118 proofs were blank. The data was all
 * there -- every page had its image, the right size, the right length -- and
 * the one number that says how to read it was wrong.
 *
 * `progressive` is reported for the same family of reason. DCTDecode is
 * specified for baseline JPEG; progressive is a thing some readers do anyway
 * and others refuse, which makes it a blank page on somebody else's desk
 * rather than on ours. One such photograph was in that same export.
 */
export interface JpegInfo extends JpegSize {
    /** 1 greyscale, 3 YCbCr/RGB, 4 CMYK. */
    components: number;
    progressive: boolean;
}

export function jpegInfo(bytes: Buffer): JpegInfo | null {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i += 1; continue; }
        const marker = bytes[i + 1]!;
        /* Padding, and markers that carry no length. */
        if (marker === 0xff) { i += 1; continue; }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const length = bytes.readUInt16BE(i + 2);
        /* Every start-of-frame except the arithmetic-coded and hierarchical
           ones, which nothing on a phone produces. */
        const isFrame = (marker >= 0xc0 && marker <= 0xcf)
            && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isFrame) {
            return {
                height: bytes.readUInt16BE(i + 5),
                width: bytes.readUInt16BE(i + 7),
                components: bytes[i + 9]!,
                /* SOF2 and its companions. */
                progressive: marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce,
            };
        }
        if (length < 2) return null;
        i += 2 + length;
    }
    return null;
}

/** What a PDF must be told to make sense of that many channels. */
function colourSpaceFor(components: number): string | null {
    if (components === 1) return '/DeviceGray';
    if (components === 3) return '/DeviceRGB';
    /* FOUR IS NOT ACCEPTED, deliberately. A CMYK JPEG written by Adobe
       carries an APP14 marker saying its values are inverted, and a PDF
       that embeds one without a /Decode array prints a photographic
       NEGATIVE -- visible, which is worse than absent, because a reader
       scrolls past it believing they have seen the proof. The picture is
       converted to three channels upstream instead; see ensureEmbeddable
       in core/images/shrink.ts. If it ever arrives here as four, the page
       says the format could not be shown, which is honest.

       Anything else is left out for the same reason. Guessing is what
       produced the blank ones. */
    return null;
}

/* ─────────────────────────────────────────── fillable fields (AcroForm)
 *
 * Added for the delivery docket, which is printed onto carbonless pads AND
 * typed into at a desk when dispatch takes a job by telephone. The same
 * layout has to serve both, so the rules and boxes are drawn in the content
 * stream as usual and the widgets sit invisibly on top of them.
 *
 * BORDERLESS BY DESIGN. The line a person writes on and the box a person
 * ticks are already drawn; a widget that drew its own border would double
 * every rule on the printed pad. /BS << /W 0 >> and no /MK border.
 *
 * Checkbox appearances are two tiny form XObjects -- an empty one and a
 * filled square -- rather than the usual ZapfDingbats tick, so the file
 * needs no extra font and renders the same in every reader. Readers differ
 * on how much they will synthesise from /NeedAppearances, and a tick that
 * shows in Acrobat and not in a browser is the kind of difference somebody
 * discovers after sending a form to a pharmacy.
 */
export interface FormField {
    /** Which page, 0-based. */
    page: number;
    /** Unique within the document. Becomes the field name a filled PDF carries. */
    name: string;
    kind: 'text' | 'check';
    /** [x1, y1, x2, y2] in page points, bottom-left origin like everything else. */
    rect: [number, number, number, number];
    /** Point size for text. 0 means the reader fits it to the box. */
    size?: number;
    multiline?: boolean;
}

export interface DocumentInfo {
    title: string;
    /** Shown in a reader's document properties. No patient data. */
    subject?: string;
    /** Page size in points. Defaults to PAGE, which is US Letter portrait.
     *
     *  Added for the delivery ticket, which is 8.5 x 5.5in landscape --
     *  the incumbent's shape, because their carbonless stock is continuous
     *  pin-feed and a ticket is one frame off that roll. Everything else
     *  this writer produces is Letter and says nothing. */
    size?: { width: number; height: number };
}

/**
 * Build the file.
 *
 * Objects are written in order and their byte offsets recorded, then the
 * cross-reference table points at them. That table is the part a reader
 * actually needs to be right; everything else is content.
 */
export function buildPdf(
    pages: Page[],
    info: DocumentInfo,
    now: Date = new Date(),
    images: EmbeddedImage[] = [],
    fields: FormField[] = [],
): Buffer {
    if (pages.length === 0) throw new Error('A PDF needs at least one page');

    const objects: string[] = [];
    const add = (body: string): number => {
        objects.push(body);
        return objects.length; // 1-based object numbers
    };

    const catalogId = 1;
    const pagesId = 2;
    const fontRegularId = 3;
    const fontBoldId = 4;
    const infoId = 5;
    objects.push('', '', '', '', ''); // reserved, filled in below

    /* Photographs first, so a page can point at one.
     *
     * The bytes are carried as a latin1 string because that is what every
     * other object here is and what the whole file is written as, and latin1
     * maps 0..255 straight through in both directions. A JPEG survives that
     * exactly; utf8 would not, and the damage would only show up as a picture
     * that will not open. */
    const imageIds = new Map<string, number>();
    for (const image of images) {
        const jpeg = jpegInfo(image.bytes);
        if (jpeg) {
            /* THE STREAM SAYS HOW MANY CHANNELS IT HAS; believe it. This read
               /DeviceRGB unconditionally until 18 December 2026, which was
               true of every photograph until the shrinker started writing
               greyscale ones, and then silently false for most of them. */
            const space = colourSpaceFor(jpeg.components);
            if (space !== null) {
                imageIds.set(image.name, add(
                    `<< /Type /XObject /Subtype /Image /Width ${jpeg.width} /Height ${jpeg.height} `
                    + `/ColorSpace ${space} /BitsPerComponent 8 /Filter /DCTDecode `
                    + `/Length ${image.bytes.length} >>\nstream\n${image.bytes.toString('latin1')}\nendstream`,
                ));
            }
            continue;
        }

        /* DECODED AND RE-COMPRESSED, which the JPEG above is deliberately
           not. PDF has no PNG filter: FlateDecode carries the pixels and
           the palette, alpha and interlacing PNG allows have to be resolved
           before they get here. See core/pdf/png.ts. */
        const png = decodePng(image.bytes);
        /* Unreadable means left out. A photograph a reader refuses to open
           is worse than a document saying there is one -- and the caller
           prints that sentence, naming the format, on the page where the
           picture should have been. */
        if (!png) continue;
        const flate = deflateSync(png.data);
        imageIds.set(image.name, add(
            `<< /Type /XObject /Subtype /Image /Width ${png.width} /Height ${png.height} `
            + `/ColorSpace ${png.components === 1 ? '/DeviceGray' : '/DeviceRGB'} /BitsPerComponent 8 `
            + `/Filter /FlateDecode /Length ${flate.length} >>\nstream\n${flate.toString('latin1')}\nendstream`,
        ));
    }

    const pageIds: number[] = [];
    for (const page of pages) {
        const content = page.toContent();
        const contentId = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
        /* Only the images this page actually drew, and only those that were
           embedded. A reader may assume a named resource exists, so naming
           one that was dropped would break the file rather than the picture. */
        const used = page.imageNames().filter((n) => imageIds.has(n));
        const xobjects = used.length === 0 ? ''
            : `/XObject << ${used.map((n) => `/${n} ${imageIds.get(n)} 0 R`).join(' ')} >> `;
        const media = info.size ?? PAGE;
        pageIds.push(add(
            `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${round(media.width)} ${round(media.height)}] `
            + `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> ${xobjects}>> `
            + `/Contents ${contentId} 0 R >>`,
        ));
    }

    /* ─── form fields, if any ───────────────────────────────────────────
     *
     * After the pages, because a widget has to name the page it sits on;
     * the page dictionaries are then rewritten to carry /Annots. Writing
     * them in one pass would mean knowing the field object numbers before
     * the fields exist. */
    const annotsByPage = new Map<number, number[]>();
    const fieldIds: number[] = [];

    if (fields.length > 0) {
        /* Shared by every checkbox: off is empty, on is a filled square
           inset from the drawn box so the printed outline stays visible. */
        const offAp = add('<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << >> '
            + '/Length 0 >>\nstream\n\nendstream');
        const onContent = '0 g 2 2 6 6 re f';
        const onAp = add('<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << >> '
            + `/Length ${onContent.length} >>
stream
${onContent}
endstream`);

        for (const field of fields) {
            const pageId = pageIds[field.page];
            if (pageId === undefined) continue;
            const [x1, y1, x2, y2] = field.rect;
            const rect = `[${round(x1)} ${round(y1)} ${round(x2)} ${round(y2)}]`;
            /* /F 4 is the Print flag: a widget without it fills on screen and
               vanishes from the paper, which on this form would be silent. */
            const common = `/Type /Annot /Subtype /Widget /T ${pdfString(field.name)} `
                + `/Rect ${rect} /F 4 /P ${pageId} 0 R /BS << /W 0 >> `;

            const id = field.kind === 'check'
                ? add(`<< ${common}/FT /Btn /V /Off /AS /Off `
                    + `/AP << /N << /Off ${offAp} 0 R /Yes ${onAp} 0 R >> >> >>`)
                : add(`<< ${common}/FT /Tx /DA (/F1 ${round(field.size ?? 9)} Tf 0 g) `
                    + `${field.multiline ? '/Ff 4096 ' : ''}>>`);

            fieldIds.push(id);
            const list = annotsByPage.get(field.page) ?? [];
            list.push(id);
            annotsByPage.set(field.page, list);
        }

        for (const [pageIndex, ids] of annotsByPage) {
            const pageId = pageIds[pageIndex];
            if (pageId === undefined) continue;
            const dict = objects[pageId - 1]!;
            objects[pageId - 1] = `${dict.slice(0, -2)}/Annots [${ids.map((i) => `${i} 0 R`).join(' ')}] >>`;
        }
    }

    const acroForm = fieldIds.length === 0 ? '' :
        `/AcroForm << /Fields [${fieldIds.map((i) => `${i} 0 R`).join(' ')}] `
        + `/DA (/F1 9 Tf 0 g) /DR << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> `
        + '/NeedAppearances true >> ';

    objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R ${acroForm}>>`;
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
    objects[fontRegularId - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objects[fontBoldId - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';

    const stamp = `D:${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`
        + `${String(now.getUTCDate()).padStart(2, '0')}${String(now.getUTCHours()).padStart(2, '0')}`
        + `${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}Z`;
    objects[infoId - 1] = `<< /Title ${pdfString(info.title)} `
        + (info.subject ? `/Subject ${pdfString(info.subject)} ` : '')
        + `/Producer (Izy Global Services) /CreationDate (${stamp}) >>`;

    const chunks: Buffer[] = [];
    let offset = 0;
    const push = (text: string) => {
        const buf = Buffer.from(text, 'latin1');
        chunks.push(buf);
        offset += buf.length;
    };

    /* The %âãÏÓ comment is conventional: it tells anything reading the file
     * that it contains binary, so a transfer does not mangle line endings. */
    push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');

    const offsets: number[] = [];
    for (const [index, body] of objects.entries()) {
        offsets.push(offset);
        push(`${index + 1} 0 obj\n${body}\nendobj\n`);
    }

    const xrefOffset = offset;
    const lines = [`xref`, `0 ${objects.length + 1}`, '0000000000 65535 f '];
    for (const at of offsets) lines.push(`${String(at).padStart(10, '0')} 00000 n `);
    push(`${lines.join('\n')}\n`);
    push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\n`);
    push(`startxref\n${xrefOffset}\n%%EOF\n`);

    return Buffer.concat(chunks);
}
