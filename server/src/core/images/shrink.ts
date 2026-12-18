/* Making a photograph smaller on its way into a document.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS.
 *
 * University Health said the exports were incredibly large, 17 December
 * 2026, and they were right. A month of proofs is a few thousand camera
 * photographs; at the size they were stored, the bundle was measured in
 * gigabytes. A file nobody can open is not a record of anything.
 *
 * Two things fix that and this is the second of them. The first is at the
 * source: web/src/lib/downscale.ts now stores a SHEET at 1,600 px rather
 * than 2,048, which helps every photograph taken from now on and does
 * nothing at all for the ones already in the bucket. This is what deals
 * with those -- the picture is shrunk as it is put into a document, and
 * what is stored is never touched.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY sharp, HAVING SAID IT WOULD NOT BE A NATIVE LIBRARY.
 *
 * It was going to be jpeg-js, which is pure JavaScript and would have been
 * the safer thing to deploy. It was measured first, on a 2,048 x 1,536
 * sheet, and it is not usable: around 1.9 SECONDS a picture, nearly all of
 * it in the decoder. One pharmacy's day is over a minute; a month is
 * twenty-five. sharp does the same work in 82 milliseconds, which is a day
 * in three seconds and a month in one.
 *
 * So it is sharp, and the native-binary risk is answered by never
 * depending on it:
 *
 *   - it is an optionalDependency, so an install that cannot build its
 *     binary leaves the server starting normally rather than not starting;
 *   - it is loaded lazily, inside a try, on the first picture;
 *   - a failure to load, or to process one picture, returns the ORIGINAL
 *     bytes. The export is then larger than it should be, which is the
 *     problem we started with and not a worse one.
 *
 * `available()` reports which of those happened, so /health can say so
 * rather than leaving somebody to wonder why a file is four times the size
 * it was last week.
 */

/** The long edge a sheet is reduced to, and the quality it is written at.
 *
 *  1,600 px across a form is about 200 dpi on the page: a signature and a
 *  handwritten note are plainly legible, and it is close to the size the
 *  browser now stores, so a photograph taken after that change passes
 *  through here almost untouched. Quality 75 against the 82 it was stored
 *  at roughly halves the bytes; mozjpeg would take another third off and
 *  costs five times the processor time, which is the wrong trade on a box
 *  that is also serving the dispatch board. */
export const SHEET_EDGE = 1600;
export const SHEET_QUALITY = 75;

/** Below this a picture is left exactly as it is. Re-encoding a small JPEG
 *  spends detail to save kilobytes, and on a signature that is a bad
 *  trade -- the same floor web/src/lib/downscale.ts keeps for the same
 *  reason. */
export const LEAVE_ALONE_BYTES = 250 * 1024;

/** What this can open. Everything else is handed back untouched: a PDF
 *  sheet is not a picture and a HEIC is one this cannot read. */
const SHRINKABLE = ['image/jpeg', 'image/png', 'image/webp'];

/* The CALLABLE, not the namespace: `require('sharp')` hands back the
   factory with its statics attached, and `typeof import('sharp')` types
   the module object, which has no call signature. */
type SharpModule = typeof import('sharp').default;

let loaded: SharpModule | null | undefined;
let loadError = '';

/** The library, or null if it is not installed or will not load. */
function sharpModule(): SharpModule | null {
    if (loaded !== undefined) return loaded;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require('sharp') as SharpModule;
        /* One worker. This process is also answering the board, and an
           export is not worth both cores. */
        mod.concurrency(1);
        loaded = mod;
    } catch (e) {
        loadError = String(e instanceof Error ? e.message : e).split('\n')[0] ?? '';
        loaded = null;
    }
    return loaded;
}

export interface Shrinker {
    /** Whether pictures will actually be made smaller. */
    available: boolean;
    /** Why not, when they will not. Empty when they will. */
    reason: string;
}

/** For /health and for the export summaries. Does not load the library. */
export function shrinkStatus(): Shrinker {
    const mod = sharpModule();
    if (mod) return { available: true, reason: '' };
    return {
        available: false,
        reason: loadError === ''
            ? 'sharp is not installed; photographs are sent at their stored size'
            : `sharp did not load (${loadError}); photographs are sent at their stored size`,
    };
}

export interface Shrunk {
    bytes: Buffer;
    /** image/jpeg when it was re-encoded, otherwise what came in. */
    contentType: string;
    /** False when the original was handed back, whatever the reason. */
    changed: boolean;
}

/**
 * A smaller copy of this photograph, or the original.
 *
 * NEVER THROWS, for the reason pod-photos.ts gives about the photographs
 * themselves: a document with a large picture in it is worth sending and
 * an exception in place of the document is not.
 */
export async function shrinkSheet(
    bytes: Buffer,
    contentType: string,
    opts: { edge?: number; quality?: number; targetBytes?: number } = {},
): Promise<Shrunk> {
    const unchanged: Shrunk = { bytes, contentType, changed: false };
    if (!SHRINKABLE.includes(contentType)) return unchanged;

    const target = opts.targetBytes;
    /* THE FLOOR MOVES WITH THE TARGET. 250 KB is "small enough not to
       bother", which it is not when a bundle of 119 documents has 190 KB
       to give each of them. Without this the rungs below never run for
       exactly the files that make a bundle too big by a little. */
    const floor = target === undefined ? LEAVE_ALONE_BYTES : Math.min(LEAVE_ALONE_BYTES, target);
    if (bytes.length <= floor) return unchanged;

    const mod = sharpModule();
    if (!mod) return unchanged;

    /* ── ONE RUNG, OR AS MANY AS IT TAKES.
     *
     * With no target this encodes once at the stated settings and behaves
     * exactly as it did -- which is what the daily email wants, and why
     * that path is untouched by any of this.
     *
     * With a target it walks down until the picture fits. That is here
     * because PREDICTING the ratio has been wrong twice: the first
     * measurement used a synthetic fixture that was mostly flat white and
     * compressed five times better than a real photograph of a sheet, and
     * the browser now downscales on upload, so how much is left to take
     * off depends on whether a given photograph was taken before or after
     * that shipped. Measuring each picture costs an encode and needs no
     * prediction at all.
     *
     * GREY FROM THE SECOND RUNG, because a sheet is a photograph of
     * printed paper and a signature in ink. Colour on one is the tint of
     * the warehouse lighting. It is not dropped on the first rung so that
     * nothing changes for a document that was already fitting.
     *
     * The last rung is the floor and it is deliberate: 1,200 px across a
     * letter sheet is about 140 dpi, which is more than a fax and more
     * than most document scanners are set to. Going below it to make a
     * bundle fit would be making the evidence unreadable to save bytes,
     * and the endpoint refuses instead -- see the caller. */
    const rungs = target === undefined
        ? [{ edge: opts.edge ?? SHEET_EDGE, quality: opts.quality ?? SHEET_QUALITY, grey: false }]
        : HARDER;

    try {
        let best: Buffer | null = null;
        for (const rung of rungs) {
            const out = await encode(mod, bytes, rung);
            if (best === null || out.length < best.length) best = out;
            if (target !== undefined && out.length <= target) break;
        }
        /* A TIE GOES TO THE ORIGINAL. Re-encoding can make a picture
           bigger -- an already-optimised JPEG, or a small PNG of a mostly
           white page -- and sending the larger one to save space is the
           kind of thing that is only noticed a year later. */
        if (best === null || best.length >= bytes.length) return unchanged;
        return { bytes: best, contentType: 'image/jpeg', changed: true };
    } catch {
        return unchanged;
    }
}

/** The smallest a sheet is ever reduced to. See the note in shrinkSheet. */
export const SHEET_FLOOR_EDGE = 1200;

/** The ladder walked when a target is given, easiest first. */
const HARDER: ReadonlyArray<{ edge: number; quality: number; grey: boolean }> = [
    { edge: SHEET_EDGE, quality: SHEET_QUALITY, grey: false },
    { edge: SHEET_EDGE, quality: 62, grey: true },
    { edge: 1400, quality: 58, grey: true },
    { edge: SHEET_FLOOR_EDGE, quality: 50, grey: true },
];

async function encode(
    mod: NonNullable<ReturnType<typeof sharpModule>>,
    bytes: Buffer,
    rung: { edge: number; quality: number; grey: boolean },
): Promise<Buffer> {
    {
        const pipeline = mod(bytes, { failOn: 'none' })
            /* The EXIF rotation applied and then dropped. A phone stores
               the sensor's landscape frame plus a flag; a reader that
               ignores the flag prints the sheet on its side, and this is
               the last point at which the flag still exists. */
            .rotate()
            .resize({
                width: rung.edge,
                height: rung.edge,
                fit: 'inside',
                withoutEnlargement: true,
            })
            /* White underneath, because PNG and WebP can carry transparency
               and JPEG cannot. Without it a form scanned with a transparent
               border arrives on a black one -- core/pdf/png.ts composites
               onto white for the same reason and the two must agree. */
            .flatten({ background: '#ffffff' });
        /* greyscale() DESATURATES; toColourspace WRITES ONE CHANNEL. On
           its own the first leaves a three-channel JPEG whose two chroma
           planes are flat -- which is most of the saving, but not all of
           it, and it makes "is this grey?" unanswerable from the file. */
        return await (rung.grey ? pipeline.greyscale().toColourspace('b-w') : pipeline)
            .jpeg({ quality: rung.quality, mozjpeg: false })
            .toBuffer();
    }
}
