#!/usr/bin/env node
/* The delivery docket, as a US Letter PDF.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY A SCRIPT AND NOT A PRINTED WEB PAGE.
 *
 * docs/forms/courier-docket.html is the design and stays the source of
 * truth for the layout: a form is far easier to iterate on in HTML than in
 * a PDF writer's coordinate space. But a web page has to be printed by
 * whoever opens it, through whatever margins their browser decides on, and
 * a docket that comes out at 96 per cent with the cut lines in the wrong
 * place is a pad nobody can tear straight.
 *
 * This writes the page at exactly 612 x 792 points, which is 8.5 x 11
 * inches, so what leaves the printer is the size it was drawn at.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * GREYSCALE, AND THAT IS NOT A LIMITATION HERE.
 *
 * core/pdf/writer.ts draws in grey levels, no RGB, because it was built for
 * the proof of delivery. A docket prints on a mono laser onto a carbonless
 * pad, so the three role bands are three distinguishable greys rather than
 * three colours -- which is how the HTML was designed to degrade anyway.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SCISSORS ARE DRAWN, NOT TYPED.
 *
 * Helvetica has no Dingbats block, so U+2702 cannot be set as text in this
 * document: toLatin would drop it and the cut line would lose its only
 * marker. They are two crossed blades and two rings, drawn with the same
 * polyline the signature capture uses.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TWO SHEETS, TWO HANDOVERS.
 *
 *   Collection manifest   pharmacy -> site lead, once per pickup window
 *   Delivery docket       site lead -> driver -> patient, once per delivery
 *
 * The pharmacy is not party to the second one: their record is the manifest
 * and their own list, and the docket starts where the lead takes custody.
 *
 *   npx tsx server/scripts/make-docket.mjs              # writes both to docs/forms/
 *   npx tsx server/scripts/make-docket.mjs path/to/dir
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPdf, Page, PAGE, textWidth } from '../src/core/pdf/writer.ts';

/* The wordmark green. Same Helvetica-Bold treatment as the Standard
   Carrier Packet, which sets it in near-black; only the colour differs. */
const IZY_GREEN = { r: 0.106, g: 0.369, b: 0.247 };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FORMS = process.argv[2] ?? path.resolve(HERE, '..', '..', 'docs', 'forms');
const OUT_DOCKET = path.join(FORMS, 'izy-delivery-docket.pdf');
const OUT_MANIFEST = path.join(FORMS, 'izy-collection-manifest.pdf');
const OUT_TICKET = path.join(FORMS, 'izy-delivery-ticket.pdf');

/* ───────────────────────────────────────────────────────── the page grid */

const MARGIN = 36;                       // half an inch
const LEFT = MARGIN;
const RIGHT = PAGE.width - MARGIN;
const WIDTH = RIGHT - LEFT;
const TOP = PAGE.height - 30;
const BOTTOM = 26;

/* Three parts share what is left after the two cut lines. */
/* Clearance either side of a cut line. It was 16 and the capitals of the
   next part's wordmark rose into the scissors, because a part's `top` was
   being used as the wordmark's BASELINE -- so 11pt of ascender sat above
   the number the layout was reasoning about. letterhead() now treats the
   value it is given as the top of the ink, and this is honest white space
   on top of that. */
const CUT_SPACE = 30;
const PART_H = (TOP - BOTTOM - CUT_SPACE * 2) / 3;

/* Grey levels, named so the intent survives a later tweak. */
const INK = 0;
const SOFT = 0.42;
const RULE = 0.35;        // a line somebody writes on
const FAINT = 0.72;
const BAND_PHARMACY = 0.30;   // drawn in green; the grey is its mono fallback
const BAND_DRIVER = 0.08;
const BAND_PATIENT = 0.52;
const TINT = 0.94;

const ADDRESS = '500 Navarro St, 2nd Floor, San Antonio, TX 78205';
const DISPATCH = 'Dispatch +1 (832) 715 8986  ·  sales@izyglobalservices.com';

/* ─────────────────────────────────────────────── the fillable overlay
 *
 * The same sheet is printed onto carbonless pads AND typed into at a desk
 * when dispatch takes a job by telephone, so every rule and every box
 * carries an invisible widget over it (core/pdf/writer.ts, FormField).
 *
 * COLLECTED ONLY ON THE REAL PASS. The layout is measured by rendering
 * each part once against a throwaway page, and registering fields during
 * that pass would put two widgets on every rule -- which a reader shows as
 * a field that will not take a second character.
 */
let FIELDS = [];
let collecting = false;
let prefix = '';
let seen = new Map();

/** Start a fresh document. Two sheets are built per run and a field name
 *  has to be unique within its own file, not across both. */
function resetFields() {
    FIELDS = [];
    seen = new Map();
    collecting = false;
}

/** A stable, unique, readable field name. */
function fieldName(label) {
    const base = `${prefix}.${label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
}

function addField(kind, label, rect, extra = {}) {
    if (!collecting) return;
    FIELDS.push({ page: 0, kind, name: fieldName(label), rect, ...extra });
}

/* ────────────────────────────────────────────────────────────── drawing */

/** A row of labelled write-on rules, sized by weight. */
function fields(page, y, cols, { gap = 12, lineH = 17 } = {}) {
    const total = cols.reduce((n, c) => n + (c.w ?? 1), 0);
    const free = WIDTH - gap * (cols.length - 1);
    let x = LEFT;
    for (const c of cols) {
        const w = (free * (c.w ?? 1)) / total;
        page.text(c.label.toUpperCase(), x, y, { size: 5.4, grey: SOFT });
        page.line(x, y - lineH, x + w, y - lineH, { width: 0.7, grey: RULE });
        /* The writable zone is between the label and the rule it sits on. */
        addField('text', c.label, [x, y - lineH + 1, x + w, y - 1], { size: 8 });
        x += w + gap;
    }
    return y - lineH - 7;
}

/** An empty tick box with its wording, returning the x it ended at. */
function tick(page, x, y, label, { size = 7 } = {}) {
    const box = 8;
    page.rect(x, y - 1.5, box, box, { grey: INK });
    addField('check', label, [x, y - 1.5, x + box, y - 1.5 + box]);
    page.text(label, x + box + 3.5, y, { size, grey: INK, font: 'Helvetica-Bold' });
    return x + box + 5 + textWidth(label, 'Helvetica-Bold', size) + 12;
}

/** Two crossed blades and two rings. Helvetica cannot set U+2702. */
function scissors(page, x, y, { flip = false, s = 1 } = {}) {
    const d = flip ? -1 : 1;
    const X = (v) => x + v * d * s;
    const Y = (v) => y + v * s;
    const blade = { width: 0.8, grey: INK };
    page.polyline([{ x: X(0), y: Y(3.4) }, { x: X(9.5), y: Y(-3.2) }], blade);
    page.polyline([{ x: X(0), y: Y(-3.4) }, { x: X(9.5), y: Y(3.2) }], blade);
    /* The finger rings: small octagons read as circles at this size. */
    for (const cy of [3.8, -3.8]) {
        const pts = [];
        for (let i = 0; i <= 8; i += 1) {
            const a = (i / 8) * Math.PI * 2;
            pts.push({ x: X(-1.6 + Math.cos(a) * 1.9), y: Y(cy + Math.sin(a) * 1.9) });
        }
        page.polyline(pts, blade);
    }
}

/** The cut line: scissors, dashes, mirrored scissors. */
function cutLine(page, y) {
    const inset = 16;
    scissors(page, LEFT, y);
    scissors(page, RIGHT, y, { flip: true });
    const from = LEFT + inset;
    const to = RIGHT - inset;
    /* Drawn as segments: the writer has no dash array. */
    for (let x = from; x < to; x += 7) {
        page.line(x, y, Math.min(x + 4, to), y, { width: 0.7, grey: RULE });
    }
}

/** Letterhead plus the band saying whose part this is. */
function letterhead(page, top, { role, band, kind, part }) {
    /* `top` is the top of the ink, not a baseline. Helvetica-Bold at 11pt
       ascends about 11pt above its baseline, and treating the two as the
       same put the wordmark through the cut line above it. */
    const y = top - 11;

    page.text('IZY GLOBAL SERVICES LLC', LEFT, y, { font: 'Helvetica-Bold', size: 11, rgb: IZY_GREEN });
    page.text(ADDRESS, LEFT, y - 9.5, { size: 5.8, grey: SOFT });
    page.text(DISPATCH, LEFT, y - 18, { size: 6.4, grey: INK, font: 'Helvetica-Bold' });

    page.textRight(kind.toUpperCase(), RIGHT, y, { font: 'Helvetica-Bold', size: 8, grey: INK });

    /* The role band: knocked out white on a filled rectangle, so it survives
       a photocopy in a way grey small print does not. */
    const label = role.toUpperCase();
    const size = 7.5;
    const padX = 6;
    const w = textWidth(label, 'Helvetica-Bold', size) + padX * 2;
    const h = 12;
    const bx = RIGHT - w;
    const by = y - 11 - h + 3;
    /* Green for the pharmacy band, grey for the other two. Three tones
       either way, so the parts stay sortable when this is run off on a
       mono laser. */
    const bandRgb = band === BAND_PHARMACY ? IZY_GREEN : undefined;
    page.rect(bx, by, w, h, bandRgb
        ? { fillRgb: bandRgb, rgb: bandRgb }
        : { fill: band, grey: band });
    page.text(label, bx + padX, by + 3.6, { font: 'Helvetica-Bold', size, grey: 1 });

    page.textRight(part, RIGHT, by - 8, { size: 5.6, grey: SOFT });

    const ruleY = by - 13;
    page.line(LEFT, ruleY, RIGHT, ruleY, { width: 1.6, rgb: IZY_GREEN });
    return ruleY - 11;
}

/** A bordered block, used for handling and for the pharmacy-use footer. */
function block(page, y, h, label, { strong = true } = {}) {
    page.rect(LEFT, y - h, WIDTH, h, { grey: strong ? 0.1 : FAINT });
    page.text(label.toUpperCase(), LEFT + 6, y - 9, { size: 5.4, grey: strong ? INK : SOFT, font: 'Helvetica-Bold' });
    return y - 9;
}

/** The tinted strip naming what happens at this stage. */
function stage(page, y, what, note) {
    const h = 13;
    page.rect(LEFT, y - h, WIDTH, h, { fill: TINT, grey: TINT });
    page.rect(LEFT, y - h, 2.5, h, { fillRgb: IZY_GREEN, rgb: IZY_GREEN });
    page.text(what.toUpperCase(), LEFT + 7, y - 9.2, { font: 'Helvetica-Bold', size: 7, grey: INK });
    page.textRight(note, RIGHT - 5, y - 9, { size: 5.8, grey: SOFT });
    return y - h - 8;
}

function footer(page, y, left, right) {
    page.text(left, LEFT, y, { size: 5.6, grey: SOFT });
    page.textRight(right, RIGHT, y, { size: 5.6, grey: SOFT });
}

/** The counts block: a few big rules with captions under them.
 *
 *  Wide and short on purpose. These are the four numbers the whole sheet
 *  exists to capture, and a number written into a cramped box beside a
 *  dozen other fields is a number nobody checks. */
function counts(page, top, label, items, { accent = true } = {}) {
    const h = 44;
    page.rect(LEFT, top - h, WIDTH, h, accent ? { rgb: IZY_GREEN } : { grey: FAINT });
    page.text(label.toUpperCase(), LEFT + 6, top - 9,
        { size: 5.4, font: 'Helvetica-Bold', rgb: accent ? IZY_GREEN : undefined, grey: accent ? undefined : SOFT });

    const gap = 12;
    const inner = WIDTH - 12;
    const w = (inner - gap * (items.length - 1)) / items.length;
    let x = LEFT + 6;
    for (const item of items) {
        const ruleY = top - 33;
        /* The two figures somebody has to write and compare are ruled
           heavier, so the eye lands on them before the ones copied off the
           pharmacy's own list. */
        page.line(x, ruleY, x + w, ruleY, { width: item.key ? 1.4 : 0.9, grey: item.key ? INK : RULE });
        addField('text', item.label, [x, ruleY + 1, x + w, ruleY + 16], { size: 11 });
        page.text(item.label.toUpperCase(), x, top - 40, { size: 5.2, grey: SOFT });
        x += w + gap;
    }
    return top - h - 8;
}

/** A small ruled table inside a bordered block. */
function table(page, top, label, columns, rows, { strong = false } = {}) {
    const rowH = 15;
    const h = 9 + 9 + rows * rowH + 4;
    page.rect(LEFT, top - h, WIDTH, h, strong ? { grey: 0.1 } : { grey: FAINT });
    page.text(label.toUpperCase(), LEFT + 6, top - 9, { size: 5.4, grey: SOFT, font: 'Helvetica-Bold' });

    const gap = 8;
    const inner = WIDTH - 12;
    const total = columns.reduce((n, c) => n + c.w, 0);
    const widths = columns.map((c) => ((inner - gap * (columns.length - 1)) * c.w) / total);

    let x = LEFT + 6;
    columns.forEach((c, i) => {
        page.text(c.label.toUpperCase(), x, top - 18, { size: 5, grey: SOFT });
        x += widths[i] + gap;
    });

    for (let r = 0; r < rows; r += 1) {
        const ruleY = top - 22 - (r + 1) * rowH + 3;
        let cx = LEFT + 6;
        columns.forEach((c, i) => {
            page.line(cx, ruleY, cx + widths[i], ruleY, { width: 0.6, grey: RULE });
            addField('text', `${c.label} ${r + 1}`, [cx, ruleY + 1, cx + widths[i], ruleY + 11], { size: 8 });
            cx += widths[i] + gap;
        });
    }
    return top - h - 8;
}

/* ─────────────────────────────────────────────────────────── the parts */

/* THE DOCKET COVERS THE SECOND HANDOVER, not the first.
 *
 * Pharmacy to site lead is the collection manifest, signed once for the
 * whole pickup. This sheet is site lead -> driver -> patient, so its first
 * part belongs to the LEAD: the pharmacy's record is the manifest plus
 * their own list, and they are not party to what happens after the lead
 * walks out of the building. */
function partLead(page, top) {
    let y = letterhead(page, top, {
        role: 'For site lead', band: BAND_PHARMACY,
        kind: 'Delivery docket', part: 'Part 1 of 3',
    });

    y = fields(page, y, [
        { label: 'Pharmacy', w: 1.6 }, { label: 'Service date', w: 1 },
        { label: 'Pickup time', w: 1 }, { label: 'Zone', w: 0.7 },
    ]);
    y = fields(page, y, [
        { label: 'Patient', w: 1.6 }, { label: 'Rx reference', w: 1 },
        { label: 'Packages', w: 1 }, { label: 'ZIP', w: 0.7 },
    ]);

    const hTop = y - 2;
    const inner = block(page, hTop, 30, 'Handling — tick every one that applies before the courier leaves');
    let x = LEFT + 6;
    for (const t of ['Refrigerated', 'Controlled', 'ID required', 'Medicare', 'Multi-box']) {
        x = tick(page, x, inner - 13, t);
    }
    y = hTop - 30 - 8;

    y = stage(page, y, 'Dispatched to a driver', 'The lead keeps this part: what went out, and with whom.');

    /* NO SIGNATURE HERE, ON PURPOSE. Both handovers this part sits between
       are signed once in bulk -- the pharmacy to the lead on the collection
       manifest, the lead to the driver in that manifest's driver table.
       Signing again per delivery is 241 signatures at Robert B. Green
       inside an 11:00 window, which becomes a blur of initials or nothing.
       What this records is the join: which manifest it arrived on and which
       driver took it, which is what lets one package be traced from a
       counter to a door. */
    y = fields(page, y, [
        { label: 'Manifest no.', w: 1 },
        { label: 'Driver it was given to (print)', w: 1.8 },
        { label: 'Time', w: 0.7 },
    ]);

    footer(page, y + 1, 'SITE LEAD COPY. Keep until the round is closed.',
        'A change after collection: ring dispatch.');
    return y + 1;
}

function partDriver(page, top) {
    let y = letterhead(page, top, {
        role: 'For driver', band: BAND_DRIVER,
        kind: 'Delivery docket', part: 'Part 2 of 3',
    });

    y = fields(page, y, [
        { label: 'Patient', w: 1.4 }, { label: 'Phone', w: 1 }, { label: 'Rx reference', w: 1 },
    ]);
    y = fields(page, y, [
        { label: 'Deliver to', w: 2.4 }, { label: 'Packages to hand over', w: 1 },
    ]);

    const hTop = y - 2;
    const inner = block(page, hTop, 44, 'Who may sign — tick one');
    let x = LEFT + 6;
    for (const t of ['The patient only (Medicare)', 'Anyone 18 or over', 'Anyone at the address']) {
        x = tick(page, x, inner - 13, t);
    }
    /* The named caregiver is written in, so it gets a rule rather than a box. */
    const nx = tick(page, LEFT + 6, inner - 27, 'Also named by the pharmacy:');
    page.line(nx - 6, inner - 29.5, LEFT + WIDTH * 0.52, inner - 29.5, { width: 0.7, grey: RULE });
    addField('text', 'Named caregiver', [nx - 6, inner - 28.5, LEFT + WIDTH * 0.52, inner - 17], { size: 8 });
    let x2 = LEFT + WIDTH * 0.56;
    for (const t of ['Refrigerated', 'Controlled', 'Photograph ID']) {
        x2 = tick(page, x2, inner - 27, t);
    }
    y = hTop - 44 - 8;

    y = fields(page, y, [
        { label: 'Special instructions — gate code, which door, where to park', w: 2.4 },
        { label: 'Zone', w: 0.7 },
    ]);

    y = stage(page, y, 'Handed over at the door',
        'No signature, no handover. Take it back to the pharmacy the same day.');

    y = fields(page, y, [
        { label: 'Received by (print)', w: 1.2 }, { label: 'Signature', w: 1.5 }, { label: 'Time', w: 0.7 },
    ]);
    y = fields(page, y, [
        { label: 'ID seen — type and last 4', w: 1.2 },
        { label: 'If not the patient, why', w: 1.2 },
        { label: 'Not delivered — reason', w: 1.2 },
    ]);

    footer(page, y + 1, 'COURIER COPY. Keep until the run is closed.',
        'Returns: the pharmacy, or Robert B. Green until 20:00. Ring first.');
    return y + 1;
}

function partPatient(page, top) {
    let y = letterhead(page, top, {
        role: 'For patient', band: BAND_PATIENT,
        kind: 'Delivery receipt', part: 'Part 3 of 3',
    });

    y = fields(page, y, [
        { label: 'Delivered to', w: 1.4 }, { label: 'From (pharmacy)', w: 1.4 },
        { label: 'Rx reference', w: 1 }, { label: 'Packages', w: 0.7 },
    ]);
    y = fields(page, y, [
        { label: 'Courier', w: 1.2 }, { label: 'Received by (print)', w: 1.5 },
        { label: 'Date and time', w: 1 },
    ]);

    y = stage(page, y, 'Your copy — keep it',
        'Medication questions: the pharmacy on the label. Delivery: Izy dispatch.');

    const hTop = y - 2;
    const inner = block(page, hTop, 34, 'Pharmacy use only — if this delivery was not completed', { strong: false });
    const cols = [
        { label: 'Returned to', w: 1.2 },
        { label: 'Pharmacy staff signature', w: 1.5 },
        { label: 'Date and time', w: 1 },
    ];
    const gap = 12;
    const innerW = WIDTH - 12;
    const total = cols.reduce((n, c) => n + c.w, 0);
    let cx = LEFT + 6;
    for (const c of cols) {
        const w = ((innerW - gap * (cols.length - 1)) * c.w) / total;
        page.text(c.label.toUpperCase(), cx, inner - 13, { size: 5.4, grey: SOFT });
        page.line(cx, inner - 25, cx + w, inner - 25, { width: 0.7, grey: RULE });
        addField('text', c.label, [cx, inner - 24, cx + w, inner - 14], { size: 8 });
        cx += w + gap;
    }
    y = hTop - 34 - 8;

    footer(page, y + 1, 'PATIENT COPY. Left with the medication, or returned to the pharmacy unused.',
        'Izy Global Services LLC');
    return y + 1;
}

/* ──────────────────────────────────────────────────────────────── build */

/* ───────────────────────────────────────────── the collection manifest
 *
 * One sheet per pharmacy per pickup window, signed once by the site lead
 * who collects everything, instead of once per delivery. Robert B. Green
 * runs 241 deliveries a day inside an 11:00 window; 241 signatures at a
 * counter is a blur of initials or nothing at all.
 *
 * IT DOES NOT RE-LIST THE DELIVERIES, and that is the decision worth
 * knowing. Enumerating every Rx reference is the obvious shape and the
 * wrong one: handwriting 241 of them is worse than signing 241 times. The
 * pharmacy already produces the enumerated list -- it is the thing they
 * email by noon -- so this signs AGAINST that list, names it, and spends
 * its space on the counts and the exceptions.
 *
 * One signature over a list both parties hold is as strong as per-delivery
 * signatures. One signature over a bare number is not.
 */

const MANIFEST_COUNTS = [
    { label: 'Deliveries on the list' },
    { label: 'Packages expected' },
    /* Written by the lead rather than copied from the figure beside it.
       Two numbers that must agree, written by two people, is the control --
       the same check modules/uh/pickup.ts makes when it refuses a
       collection whose counted total does not match the list. */
    { label: 'Packages counted by the lead', key: true },
    { label: 'Of which refrigerated', key: true },
];

function manifestHeader(page, top, { role, band, part }) {
    let y = letterhead(page, top, { role, band, kind: 'Collection manifest', part });
    y = fields(page, y, [
        { label: 'Pharmacy', w: 1.6 }, { label: 'Date', w: 1 },
        { label: 'Pickup window', w: 1 }, { label: 'Manifest no.', w: 0.9 },
    ]);
    y = fields(page, y, [
        { label: 'Izy site lead collecting (print)', w: 1.4 },
        { label: 'Pharmacy list this covers - date and time sent', w: 1.5 },
        { label: 'Drivers it is split between', w: 1 },
    ]);
    return y;
}

function manifestPharmacy(page, top) {
    let y = manifestHeader(page, top, {
        role: 'For pharmacy staff', band: BAND_PHARMACY, part: 'Part 1 of 2',
    });

    y = counts(page, y - 2,
        'Counted at the counter - the pharmacy writes the first two, the lead writes the third',
        MANIFEST_COUNTS);

    y = table(page, y, 'Anything on the list not handed over, or handed over and not on it', [
        { label: 'Rx reference', w: 1.1 },
        { label: 'Patient initials', w: 0.9 },
        { label: 'Packages', w: 0.6 },
        { label: 'What happened', w: 2.4 },
    ], 3);

    y = stage(page, y, 'Handed over at the counter',
        'Pharmacy keeps this part. One signature covers the whole collection.');

    y = fields(page, y, [
        { label: 'Izy site lead signature - I collected the packages counted above', w: 1.6 },
        { label: 'Pharmacy staff signature', w: 1.4 },
        { label: 'Time', w: 0.7 },
    ]);

    footer(page, y + 1, "PHARMACY COPY. Keep with the day's list.",
        'If the counts disagree, write why above before anything leaves.');
    return y + 1;
}

function manifestLead(page, top) {
    let y = manifestHeader(page, top, {
        role: 'For site lead', band: BAND_DRIVER, part: 'Part 2 of 2',
    });

    y = counts(page, y - 2, 'Counted at the counter', MANIFEST_COUNTS);

    /* The second handover, which nothing recorded until now: one lead
       collects and several drivers take it away. The counters described
       exactly this and one of them had four drivers on the day we visited. */
    y = table(page, y, 'Handed to drivers - who took which part of the round', [
        { label: 'Driver (print)', w: 1.6 },
        { label: 'Packages', w: 0.7 },
        { label: 'ZIPs or zones', w: 1 },
        { label: 'Driver signature', w: 1.7 },
    ], 4);

    y = stage(page, y, 'Distributed to the drivers',
        'Refrigerated into a cooler before anything else leaves the building.');

    y = fields(page, y, [
        { label: 'Izy site lead signature', w: 1.4 },
        { label: 'Returned to dispatch - date and time', w: 1.6 },
        { label: 'Time left site', w: 0.8 },
    ]);

    footer(page, y + 1, 'SITE LEAD COPY. Back to dispatch at the end of the round.',
        'Izy Global Services LLC');
    return y + 1;
}

/* ═══════════════════════════════ THE INCUMBENT'S TICKET ═══════════════
 *
 * Quick Courier's delivery ticket, field for field and in the same order,
 * with Izy's letterhead on it. The goal is that nobody has to learn
 * anything: a technician who has filled one of these in for years finds
 * every box where their hand already goes.
 *
 * 8.5 x 5.5 INCHES LANDSCAPE, which is the incumbent's shape. The scan
 * shows pin-feed sprocket holes along the top and bottom edges, so their
 * stock is continuous carbonless and a ticket is one frame off that roll.
 *
 * TWO THINGS ARE NOT COPIED LITERALLY, and both are the owner's call
 * recorded rather than a silent edit:
 *
 *   The service levels are Izy's. Ticking QUICKIE or 2 HOUR on an Izy
 *   ticket names a service that does not exist and cannot be billed, so
 *   the five boxes keep their position and become scheduled, stat, after
 *   hour, re-attempt and return.
 *
 *   The charges table is marked IZY OFFICE USE ONLY. Ticket 5.12
 *   deliberately stopped couriers seeing what a delivery bills at: a
 *   driver who knows one address pays $12.50 and another $52.00 works the
 *   round by the rate, and it is commercial terms no driver signed up to
 *   carry to a patient's door.
 */

const TICKET = { width: 612, height: 396 };     // 8.5 x 5.5in
const T = {
    left: 16,
    right: TICKET.width - 16,
    top: TICKET.height - 14,
    bottom: 14,
};
const TICKET_RED = { r: 0.70, g: 0.19, b: 0.10 };

/** A labelled cell with a rule to write on, inside a boxed block.
 *
 *  `as` NAMES THE FIELD WHEN THE PRINTED WORD CANNOT. The shipper and
 *  recipient blocks both say NAME, ADDRESS and PHONE (IMPORTANT) on the
 *  paper -- the side tab is what tells them apart, and repeating "SHIPPER"
 *  inside a block already labelled SHIPPER is the kind of helpfulness a
 *  printed form does not want. Two fields cannot share a name in the PDF,
 *  though, so the field keeps the long form and only the ink is short. */
function cell(page, x, y, w, label, { h = 15, as = '' } = {}) {
    page.text(label.toUpperCase(), x + 2.5, y - 5.5, { size: 4.6, grey: SOFT });
    page.line(x + 2.5, y - h + 2, x + w - 2.5, y - h + 2, { width: 0.4, grey: 0.78 });
    addField('text', as === '' ? label : as, [x + 2.5, y - h + 3, x + w - 2.5, y - 6], { size: 7 });
}

/** A row of cells inside a bordered block, with hairlines between. */
function cellRow(page, x, y, w, cols, { h = 15, top = false } = {}) {
    const total = cols.reduce((n, c) => n + c.w, 0);
    let cx = x;
    if (top) page.line(x, y, x + w, y, { width: 0.4, grey: 0.78 });
    cols.forEach((c, i) => {
        const cw = (w * c.w) / total;
        cell(page, cx, y, cw, c.label, { h, as: c.as ?? '' });
        if (i < cols.length - 1) page.line(cx + cw, y, cx + cw, y - h, { width: 0.4, grey: 0.78 });
        cx += cw;
    });
    return y - h;
}

/* ─── ONE TICKET, THREE PLIES, AND ONLY ONE OF THEM CARRIES MONEY.
 *
 * Ticket 5.12 stopped couriers seeing what a delivery bills at: a driver
 * who knows one address pays $12.50 and another $52.00 works the round by
 * the rate, and it is commercial terms between Izy and University Health
 * that no driver signed up to carry to a patient's door.
 *
 * Marking the column "office use only" was a note, not a control. The
 * figures would still have come through the carbon onto the driver's copy
 * and been handed to a patient on theirs.
 *
 * So the charges column is PRINTED ONLY ON THE OFFICE PLY, and the three
 * plies are three artwork files. The empty area is also where the
 * carbonless coating is left off, so a written figure does not transfer:
 * blanking the print without desensitising the paper would still push the
 * handwriting through.
 *
 * The services list stays on every ply. It is the same words as the tick
 * boxes on the left and tells a driver what kind of job this is, which is
 * theirs to know. The money beside it is not. */
function ticketSheet(page, { charges = true, ply = '', paper = '' } = {}) {
    prefix = 'ticket';

    /* ── masthead ───────────────────────────────────────────────────── */
    let y = T.top;
    page.text('IZY GLOBAL SERVICES', T.left, y - 14, { font: 'Helvetica-Bold', size: 17, rgb: IZY_GREEN });
    page.text('500 Navarro St, 2nd Floor  -  San Antonio, Texas 78205', T.left, y - 23, { size: 6, grey: SOFT });

    /* THE PHONE IS THE BIGGEST THING AFTER THE NAME, and the email sits
       under it rather than under the address. That is how the printed pad
       reads and it is the right way round: the number is what somebody
       uses when a delivery is going wrong in front of them. */
    const midX = T.left + 236;
    const phoneW = textWidth('832-715-8986', 'Helvetica-Bold', 15);
    page.text('832-715-8986', midX, y - 14, { font: 'Helvetica-Bold', size: 15, grey: INK });
    page.textRight('sales@izyglobalservices.com', midX + phoneW, y - 23, { size: 6, grey: SOFT });

    /* The stub: DATE across the top, then the two times side by side. */
    const stubX = T.right - 150;
    page.rect(stubX, y - 17, T.right - stubX, 17, { grey: RULE });
    page.text('DATE', stubX + 3, y - 7, { size: 5, grey: SOFT });
    addField('text', 'Date', [stubX + 3, y - 16, T.right - 2, y - 8], { size: 8 });

    const timeW = (T.right - stubX) / 2;
    ['Pickup time', 'Delivery time'].forEach((label, i) => {
        const x = stubX + i * timeW;
        page.rect(x, y - 34, timeW, 17, { grey: RULE });
        page.text(label.toUpperCase(), x + 3, y - 24, { size: 5, grey: SOFT });
        addField('text', label, [x + 3, y - 33, x + timeW - 2, y - 25], { size: 8 });
    });

    y = y - 40;
    page.line(T.left, y, T.right, y, { width: 1.8, rgb: IZY_GREEN });
    y -= 10;

    /* ── columns ────────────────────────────────────────────────────── */
    const levelsW = 62;
    const rightW = 132;
    const midL = T.left + levelsW + 8;
    const midR = T.right - rightW - 8;
    const midW = midR - midL;

    /* ── SERVICE TICKS DOWN THE WHOLE LEFT EDGE, not clustered at the top.
     *
     * They are spread over the full height of the body on the printed pad,
     * which is not decoration: the thumb holding the ticket against a
     * steering wheel sits on that strip, and five boxes bunched under it
     * are five boxes nobody can tick without shifting their grip. */
    const levelLabels = ['Scheduled', 'Stat', 'After hour', 'Re-attempt', 'Return'];
    const levelSpan = y - (T.bottom + 30);
    const levelGap = levelSpan / levelLabels.length;
    levelLabels.forEach((label, i) => {
        const ly = y - i * levelGap - 6;
        page.rect(T.left, ly - 8, 8, 8, { grey: INK });
        addField('check', label, [T.left, ly - 8, T.left + 8, ly]);
        /* Two words go on two lines rather than shrinking: AFTER HOUR and
           RE-ATTEMPT are both too wide for the strip at a readable size. */
        const words = label.toUpperCase().split(/[\s-]/);
        if (words.length === 1) {
            page.text(words[0], T.left + 11, ly - 6.5, { font: 'Helvetica-Bold', size: 5.6, grey: INK });
        } else {
            page.text(words[0] + (label.includes('-') ? '-' : ''), T.left + 11, ly - 3.5,
                { font: 'Helvetica-Bold', size: 5.6, grey: INK });
            page.text(words[1], T.left + 11, ly - 10, { font: 'Helvetica-Bold', size: 5.6, grey: INK });
        }
    });

    /* Billing and reference. */
    let my = y;
    page.text('BILLING:', midL, my - 6.5, { font: 'Helvetica-Bold', size: 6, grey: INK });
    let bx = midL + 32;
    for (const label of ['Shipper', 'Recipient', '3rd party']) {
        page.rect(bx, my - 8, 7.5, 7.5, { grey: INK });
        addField('check', 'Billing ' + label, [bx, my - 8, bx + 7.5, my - 0.5]);
        page.text(label, bx + 10, my - 6.5, { size: 6, grey: INK });
        bx += 12 + textWidth(label, 'Helvetica', 6) + 10;
    }
    page.text('REFERENCE:', bx, my - 6.5, { font: 'Helvetica-Bold', size: 6, grey: INK });
    const refX = bx + textWidth('REFERENCE:', 'Helvetica-Bold', 6) + 4;
    page.line(refX, my - 8.5, midR, my - 8.5, { width: 0.5, grey: RULE });
    addField('text', 'Reference', [refX, my - 8, midR, my - 0.5], { size: 7 });
    my -= 14;

    /* ── SHIPPER AND RECIPIENT SIDE BY SIDE, WITH THE WORD ON ITS EDGE.
     *
     * Two blocks across rather than two bands down, which is what the pad
     * in circulation does and is why this was redrawn on 7 December 2026.
     * Stacking them was tidier on screen and wrong on paper: a technician
     * reads the two addresses against each other, and one above the other
     * makes that a scan down the sheet instead of a glance across.
     *
     * THE TAB IS ROTATED TEXT, not stacked letters. Page.text grew a
     * quarter-turn for this; letters set one above the other read as an
     * acrostic and are a third taller than the block has room for.
     *
     * NO `PHARMACY CONTACT` AND NO `WHO MAY SIGN`. Both were additions of
     * ours that never reached the printed pad, and the instruction on
     * 7 December was to match the paper exactly. Worth knowing what went
     * with them: `who may sign` was the only place on the sheet that
     * recorded who was authorised to take the package, which is what
     * Addendum 2 clause 4 is about. That control now lives only in the app
     * and in what drivers are told. */
    const TAB = 13;
    const partyH = 11 + 15 + 15 + 15;
    const gap = 8;
    const halfW = (midW - gap) / 2;
    const partyTop = my;

    const parties = [
        {
            who: 'Shipper', x: midL,
            rows: [
                [{ label: 'Name', as: 'Shipper name', w: 1 }],
                [{ label: 'Address', as: 'Shipper address', w: 1 }],
                [{ label: 'City', as: 'Shipper city', w: 1.6 },
                    { label: 'State', as: 'Shipper state', w: 1 },
                    { label: 'ZIP', as: 'Shipper ZIP', w: 1 }],
                [{ label: 'Phone (important)', as: 'Shipper phone', w: 1 }],
            ],
        },
        {
            who: 'Recipient', x: midL + halfW + gap,
            /* ONE WIDE DELIVERY ADDRESS, not address/city/state/zip. The
               pad gives the patient's address a full line because that is
               what gets written there -- a flat number, an apartment, a
               cross street -- and four small boxes make a technician
               choose which part to abbreviate. */
            rows: [
                [{ label: 'Name', as: 'Recipient name', w: 1 }],
                [{ label: 'Delivery address', as: 'Delivery address', w: 1 }],
                [{ label: 'Phone (important)', as: 'Recipient phone', w: 1 }],
            ],
        },
    ];

    for (const { who, x, rows } of parties) {
        page.rect(x, partyTop - partyH, halfW, partyH, { grey: RULE });
        page.line(x + TAB, partyTop, x + TAB, partyTop - partyH, { width: 0.5, grey: RULE });
        /* Bottom to top and centred in the block, which is how a side tab
           reads when the sheet is the right way up. Centred by measuring
           the word rather than by eye: SHIPPER and RECIPIENT differ by
           three characters and a fixed offset leaves one of them low. */
        const tabW = textWidth(who.toUpperCase(), 'Helvetica-Bold', 6.5);
        page.text(who.toUpperCase(), x + 9, partyTop - (partyH + tabW) / 2,
            { font: 'Helvetica-Bold', size: 6.5, grey: INK, rotate: 90 });

        const innerX = x + TAB;
        const innerW = halfW - TAB;
        const rowH = partyH / rows.length;
        let ry2 = partyTop;
        rows.forEach((cols, i) => {
            ry2 = cellRow(page, innerX, ry2, innerW, cols, { h: rowH, top: i > 0 });
        });
    }
    my = partyTop - partyH - 5;

    /* Pieces, description, weight. */
    page.rect(midL, my - 15, midW, 15, { grey: RULE });
    cellRow(page, midL, my, midW, [
        { label: '# of pieces', w: 0.8 }, { label: 'Description', w: 3 }, { label: 'Weight', w: 0.9 },
    ]);
    my -= 20;

    /* Special instructions, the big box. It takes whatever is left above
       the signature lines, so the ticket always ends flush. */
    const notesH = Math.max(26, my - (T.bottom + 58));
    page.rect(midL, my - notesH, midW, notesH, { grey: RULE });
    page.text('SPECIAL INSTRUCTIONS', midL + 3, my - 7, { size: 4.8, grey: SOFT });
    addField('text', 'Special instructions',
        [midL + 3, my - notesH + 3, midL + midW - 3, my - 9], { size: 7, multiline: true });
    my -= notesH + 5;

    /* Third-party billing and C.O.D., then the declared value line. */
    page.rect(midL, my - 15, midW, 15, { grey: RULE });
    cellRow(page, midL, my, midW, [
        { label: '3rd party billing', w: 1.7 }, { label: 'C.O.D.', w: 1 },
    ]);
    my -= 19;
    page.text('$50 DOLLARS DECLARED VALUE UNLESS SPECIFIED NOT TO EXCEED $500.00',
        midL, my - 4, { size: 4.8, grey: SOFT });
    my -= 11;

    /* ── TWO SIGNATURE ROWS, NOT ONE.
     *
     * The printed pad has the two print lines and then PATIENT SIGNATURE
     * and DATE beneath them, and the second row is the one that matters:
     * a printed name is not a signature, and the proof of delivery this
     * sheet stands in for is the signature. Ours stopped at the print row,
     * which is the gap this redraw closes. */
    const half = (midW - 12) / 2;
    const rows2 = [
        [['Received in good order (print)', 'Return (print)']],
        [['Patient signature', 'Date']],
    ];
    for (const [[leftLabel, rightLabel]] of rows2) {
        [[leftLabel, midL], [rightLabel, midL + half + 12]].forEach(([label, x]) => {
            page.text(String(label).toUpperCase(), x, my - 5, { size: 4.8, grey: SOFT });
            page.line(x, my - 15, x + half, my - 15, { width: 0.9, grey: RULE });
            addField('text', String(label), [x, my - 14, x + half, my - 6], { size: 8 });
        });
        my -= 20;
    }

    /* ── right column: driver, then services ────────────────────────── */
    let ry = y;
    for (const label of ['Driver name', 'Driver number']) {
        page.rect(midR + 8, ry - 20, rightW, 20, { grey: RULE });
        page.text(label.toUpperCase(), midR + 11, ry - 6, { size: 4.8, grey: SOFT });
        addField('text', label, [midR + 11, ry - 18, midR + 8 + rightW - 3, ry - 8], { size: 8 });
        ry -= 20;
    }
    ry -= 4;

    const rows = ['Scheduled', 'Stat', 'Zone 1-5', '1604 / out of area',
        'After hour', 'Re-attempt', 'Return', 'Wait time', 'Total'];
    const rowH = 13;
    const tableH = 12 + rows.length * rowH;
    const colSplit = midR + 8 + rightW * 0.58;
    /* The box stops at the column split on a ply that carries no money, so
       there is no empty ruled column inviting somebody to fill it in. */
    const tableW = charges ? rightW : colSplit - (midR + 8);
    page.rect(midR + 8, ry - tableH, tableW, tableH, { grey: RULE });
    page.text('SERVICES', midR + 11, ry - 8, { size: 5, grey: SOFT });
    page.line(midR + 8, ry - 12, midR + 8 + tableW, ry - 12, { width: 0.5, grey: RULE });
    /* NO `CHARGES` HEADER AND NO `IZY OFFICE USE ONLY` CAPTION. Neither is
       on the printed pad, and neither was ever the control -- ticket 5.12
       is enforced by the column being ABSENT from the driver and patient
       plies, which is unchanged below. A caption is a note; the three
       artwork files are the thing that works. */
    if (charges) {
        page.line(colSplit, ry, colSplit, ry - tableH, { width: 0.4, grey: 0.78 });
    }

    rows.forEach((label, i) => {
        const top = ry - 12 - i * rowH;
        const last = label === 'Total';
        if (i > 0) page.line(midR + 8, top, midR + 8 + tableW, top, { width: last ? 1 : 0.4, grey: last ? RULE : 0.82 });
        page.text(label, midR + 11, top - 9, { size: 5.6, font: last ? 'Helvetica-Bold' : 'Helvetica', grey: INK });
        if (charges) {
            addField('text', 'Charge ' + label, [colSplit + 2, top - rowH + 2, midR + 8 + rightW - 3, top - 2], { size: 7 });
        }
    });

    if (!charges) {
        /* Said on the ply, so a driver holding one knows the blank is
           deliberate rather than a misprint, and does not go looking for
           the figures on somebody else's copy. Kept where the office ply
           now says nothing, because this one is not on the pad either --
           but a driver's copy that silently lost a column is worse than a
           pad that gained a line of small print. */
        page.text('CHARGES NOT SHOWN ON THIS COPY', midR + 8, ry - tableH - 8, { size: 4.8, grey: SOFT });
    }

    /* Which ply this is, the way a multi-part form names its copies so the
       printer and a courier agree on the colours. */
    if (ply !== '') {
        page.textRight(`${paper} - ${ply}`.toUpperCase(), T.right, T.bottom - 4,
            { size: 5.2, font: 'Helvetica-Bold', grey: SOFT });
    }

    return Math.min(ry - tableH - 8, my);
}

/* ─── MEASURE, THEN PLACE. The parts are not equal thirds.
 *
 * Splitting a sheet evenly put the cut line 3pt inside the driver part's
 * footer while the patient part sat above 79pt of white space, because the
 * driver part carries roughly half as much again as the others.
 *
 * So each part is rendered once against a throwaway page to learn its
 * height, and the cut lines are then placed where the content actually
 * ends. A part takes a top and returns where it finished, so its height is
 * the same wherever it is drawn.
 *
 * The leftover is shared equally as breathing room below each part, rather
 * than given to the longest: a cut line hard against a footer is unpleasant
 * to tear even when it technically fits.
 */
function buildSheet({ file, title, subject, parts }) {
    resetFields();

    const scratch = new Page();
    const heights = parts.map((part) => -part.draw(scratch, 0));

    const available = TOP - BOTTOM - CUT_SPACE * (parts.length - 1);
    const content = heights.reduce((a, b) => a + b, 0);
    const pad = (available - content) / parts.length;

    console.log(`
  ${title}`);
    heights.forEach((h, i) => {
        console.log(`    ${parts[i].name.padEnd(9)} ${h.toFixed(1)}pt + ${pad.toFixed(1)}pt breathing room`);
    });

    if (pad < 4) {
        console.error(
            `    ${parts.length} parts need ${content.toFixed(1)}pt and the sheet has `
            + `${available.toFixed(1)}pt. Tighten the rows before printing a pad.`,
        );
        process.exitCode = 1;
        return;
    }

    const page = new Page();
    collecting = true;
    let y = TOP;
    parts.forEach((part, i) => {
        prefix = part.name;
        part.draw(page, y);
        y -= heights[i] + pad;
        if (i < parts.length - 1) {
            cutLine(page, y - CUT_SPACE / 2);
            y -= CUT_SPACE;
        }
    });

    const pdf = buildPdf([page], { title, subject }, new Date(), [], FIELDS);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pdf);

    const text = FIELDS.filter((f) => f.kind === 'text').length;
    const checks = FIELDS.length - text;
    console.log(`    ${FIELDS.length} fillable fields (${text} text, ${checks} tick boxes)`);
    console.log(`    ${pdf.length} bytes -> ${file}`);
}

buildSheet({
    file: OUT_DOCKET,
    title: 'Izy Delivery Docket',
    subject: 'Three-part delivery docket for the University Health pharmacy contract',
    parts: [
        { name: 'lead', draw: partLead },
        { name: 'driver', draw: partDriver },
        { name: 'patient', draw: partPatient },
    ],
});

buildSheet({
    file: OUT_MANIFEST,
    title: 'Izy Collection Manifest',
    subject: 'Two-part collection manifest for a pharmacy pickup window',
    parts: [
        { name: 'pharmacy', draw: manifestPharmacy },
        { name: 'lead', draw: manifestLead },
    ],
});

/* The ticket is one frame, not a sheet of tear-off parts, so it does not
   go through buildSheet: there is nothing to measure against a cut line
   and the page itself is a different size. */
/* Three artwork files, one per ply. The printer needs them separately,
   because the charges column is printed on the first and not on the
   other two; one file would put the money on all three. */
const PLIES = [
    { file: 'izy-delivery-ticket-1-office.pdf', ply: 'Izy office', paper: 'White', charges: true },
    { file: 'izy-delivery-ticket-2-driver.pdf', ply: 'Driver', paper: 'Canary', charges: false },
    { file: 'izy-delivery-ticket-3-patient.pdf', ply: 'Patient', paper: 'Pink', charges: false },
];

console.log('\n  Izy Delivery Ticket');
console.log(`    ${TICKET.width} x ${TICKET.height} points (8.5 x 5.5in landscape)`);
for (const spec of PLIES) {
    resetFields();
    collecting = true;
    const ticketPage = new Page();
    ticketSheet(ticketPage, spec);
    const ticketPdf = buildPdf([ticketPage], {
        title: `Izy Delivery Ticket - ${spec.ply}`,
        subject: "The incumbent's delivery ticket, field for field, in Izy letterhead",
        size: TICKET,
    }, new Date(), [], FIELDS);
    fs.writeFileSync(path.join(FORMS, spec.file), ticketPdf);
    console.log(`    ${spec.paper.padEnd(7)} ${spec.ply.padEnd(11)} `
        + `${(spec.charges ? 'charges' : 'no charges').padEnd(11)} `
        + `${String(FIELDS.length).padStart(2)} fields  ${ticketPdf.length} bytes  -> ${spec.file}`);
}

console.log(`\nThe docket and manifest are ${PAGE.width} x ${PAGE.height} points (US Letter).`);
