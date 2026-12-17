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
    opts: { edge?: number; quality?: number } = {},
): Promise<Shrunk> {
    const unchanged: Shrunk = { bytes, contentType, changed: false };
    if (!SHRINKABLE.includes(contentType)) return unchanged;
    if (bytes.length <= LEAVE_ALONE_BYTES) return unchanged;

    const mod = sharpModule();
    if (!mod) return unchanged;

    try {
        const out = await mod(bytes, { failOn: 'none' })
            /* The EXIF rotation applied and then dropped. A phone stores
               the sensor's landscape frame plus a flag; a reader that
               ignores the flag prints the sheet on its side, and this is
               the last point at which the flag still exists. */
            .rotate()
            .resize({
                width: opts.edge ?? SHEET_EDGE,
                height: opts.edge ?? SHEET_EDGE,
                fit: 'inside',
                withoutEnlargement: true,
            })
            /* White underneath, because PNG and WebP can carry transparency
               and JPEG cannot. Without it a form scanned with a transparent
               border arrives on a black one -- core/pdf/png.ts composites
               onto white for the same reason and the two must agree. */
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: opts.quality ?? SHEET_QUALITY, mozjpeg: false })
            .toBuffer();

        /* A TIE GOES TO THE ORIGINAL. Re-encoding can make a picture
           bigger -- an already-optimised JPEG, or a small PNG of a mostly
           white page -- and sending the larger one to save space is the
           kind of thing that is only noticed a year later. */
        if (out.length >= bytes.length) return unchanged;
        return { bytes: out, contentType: 'image/jpeg', changed: true };
    } catch {
        return unchanged;
    }
}
