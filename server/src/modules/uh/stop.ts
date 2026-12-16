/* What happens at the door.
 *
 *   POST /api/projects/:pid/uh/orders/:id/arrive     reached the address
 *   POST /api/projects/:pid/uh/orders/:id/deliver    handed over and signed
 *   POST /api/projects/:pid/uh/orders/:id/doorstep   left, with a photo
 *   POST /api/projects/:pid/uh/orders/:id/attempt    a dry run
 *   POST /api/projects/:pid/uh/orders/:id/evidence   the photo was no good
 *
 * ─────────────────────────────────────────────────────────────────────────
 * A PHOTOGRAPH CAN BE REPLACED. AN OUTCOME CANNOT.
 *
 * The commonest thing a driver gets wrong is not the delivery, it is the
 * picture of it: the form came out blurred, a thumb covered the signature,
 * the identification was shot at an angle nobody can read. The handover
 * happened and the record of it is correct. Before 4 November there was
 * nothing to do about the picture -- a delivered stop was disabled in the
 * app -- so the proof of delivery kept whatever had been taken first.
 *
 * `evidence` fixes that and touches nothing else. The status does not move,
 * the signature is not re-taken, the delivery time is not rewritten. A new
 * photograph is bound to the order and a `note` event records who added it
 * and when, which is a thing the lifecycle already allows from any status
 * and for a courier. Nothing in custody_events is edited, because nothing
 * in custody_events can be edited.
 *
 * THE OLD PICTURE IS DELETED. Since 7 December 2026, and it was not before.
 *
 * pod-photos.ts takes the newest stored photograph of each kind -- "a
 * courier who photographed twice did so because the first one was no good"
 * -- so every DOCUMENT corrected itself. What did not correct itself was the
 * delivery: the replaced row stayed bound to it, so the order held two
 * signed forms and the file listing showed both. Reported from production --
 * "when a user tries to reupload a signed form, the system does not remove
 * the initial upload, rather it lists the new one and the initial upload".
 *
 * So binding a replacement now destroys the one it replaces: the object in
 * the bucket and then the row, in that order, which is the order
 * retention/sweep.ts purges in and for its reason -- losing the key first
 * loses any way to find the object again. One delivery, one photograph of
 * each kind, and it is the one the courier took last.
 *
 * ON EVERY SCREEN THAT OFFERS IT. The amendment is one route for a courier
 * on a phone, a lead covering a round and a dispatcher at a desk --
 * `operate` below is all three -- so this is one rule rather than a driver
 * rule with an administrator's exception beside it.
 *
 * AND ON EVERY ROUTE THAT BINDS ONE, from 11 December 2026. The rule above
 * was first written onto /evidence alone, which is the route for adding a
 * photograph to a stop that is already finished. Drivers do not use it to
 * fix a mistake: they finish the stop again. /deliver, /doorstep and
 * /attempt each bound a photograph and collapsed nothing, so a stop that
 * failed with an exception sheet and was handed over with a signed form
 * still held both -- the defect, unchanged, on the path everybody walks.
 * All four routes now call collapseAfterBind.
 *
 * AND FOR EVERY KIND IT ACCEPTS. The screen says "Replace the signed form",
 * "Replace the ID photo", "Add or replace the stamped receipt", "Add or
 * replace the photo", and all four now mean it: where there is nothing, a
 * photograph is added, and where there is one, it is replaced -- which is
 * what those labels have always said. The two kinds with no button of their
 * own follow the same rule rather than a second one.
 *
 * WHAT IS NOT DESTROYED. The custody chain, which is append-only and still
 * records that a new photograph was added, naming a file that has gone: an
 * event describing what happened is worth keeping whether or not the picture
 * it mentions survived, and every reader here already copes with a custody
 * event pointing at nothing. And a BATCH sheet -- the collection or return
 * form, stored with order_id NULL because one photograph covers a whole
 * trolley -- is nobody's replacement for one delivery's own, and is scoped
 * past. See removeReplaced.
 *
 * ARRIVAL IS THE THING THAT IS MEASURED. Addendum 1 counts an on-time
 * arrival as a success even when the recipient is unavailable, so
 * `arrived_at` decides whether the delivery met its window and is therefore
 * worth real money. A courier who taps Deliver without having tapped Arrive
 * would otherwise lose it, so delivering records the arrival too, at the same
 * instant, and says in the custody record that it was inferred. That is
 * accurate (they did arrive, at or before that moment) and it is the
 * conservative direction: it can only make our own performance look worse,
 * never better.
 *
 * A DOORSTEP DELIVERY IS NOT A DEFAULT. Scope 1.2.3 allows it "depending on
 * the medication type", which is the signature_required flag on the package.
 * If any package on the order needs a signature, doorstep is refused outright
 * rather than being offered with a warning. It also requires a photo, and
 * without the file service there is nowhere to put one, so it is refused
 * rather than recorded without evidence.
 *
 * A DRY RUN IS PER ITEM. Addendum 1 bills "a predetermined flat fee ... for
 * each item", so the reason is recorded per package, in the contract's own
 * vocabulary, and a partly delivered order is a normal case rather than an
 * error.
 */

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { Client } from '@libsql/client';
import { requireProjectRole } from '../../core/projects/middleware';
import { resolveSettings } from '../../core/projects/settings';
import { recordOrderEvent, insertCustodyEvent, type OrderStateRow } from './order-events';
import { TransitionError } from './lifecycle';
import { DRY_RUN_REASONS } from '../../db/schema/uh';
import type { FileStorage } from '../../core/files/storage';
import { presentHandling, isNamedSigner, matchesName } from './handling';
/* Where the retention purge and the order deletion already get it. It wants
   a FileStorage and nothing else out of that module; order-delete.ts and
   imports.ts reach for it the same way. */
import { deleteFromBucket } from '../../core/retention/routes';

const Point = z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    t: z.number().int().min(0).optional(),
});
const Strokes = z.array(z.array(Point).min(1).max(2000)).min(1).max(200);

const Where = {
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    at: z.string().datetime({ offset: true }).optional(),
    /* ───────── HOW LONG AGO THE COURIER DID IT, NOT WHEN ─────────────
     *
     * An AGE rather than an instant, and that is the whole design. A
     * phone's clock can be hours out -- which is why this route stamps
     * the server's own time and always has -- but the gap between two
     * readings of a wrong clock is still right. The server subtracts
     * this from its own now, and the drift cancels.
     *
     * Capped at seven days: a bogus age would stamp a delivery into a
     * period that has already been reported on, and the queue has no
     * business holding work older than that anyway.
     */
    recordedAgoMs: z.number().int().min(0).max(7 * 24 * 60 * 60 * 1000).optional(),
};

const Arrive = z.object({ ...Where, note: z.string().trim().max(300).default('') });

/* A better photograph of something already recorded.
 *
 * ONLY THE KINDS A COURIER TOOK IN THE FIRST PLACE. 'signature' and 'pod'
 * are the system's own objects and are not a courier's to replace from a
 * phone; 'patient_id' is, because the angle it was shot at is exactly the
 * thing that goes wrong.
 *
 * 'exception' joined the list on 8 November, when "Could not deliver"
 * gained the photograph slot that "Handed over" always had. It is here for
 * the same reason stamped_receipt is: the ordinary slot is gone by the time
 * a driver realises the picture was no good, and without this route a dry
 * run photographed badly is a dry run that cannot be defended. */
const EvidenceKinds = ['courier_form', 'patient_id', 'stamped_receipt', 'doorstep', 'return_form', 'exception'] as const;

/**
 * THE PHOTOGRAPHS THAT REPLACE EACH OTHER, asked for on 11 December 2026.
 *
 * All three are a picture of the paperwork at the door, and a courier who
 * photographs it again has photographed the same thing again. Until now
 * replacement was per kind, so the sheet from a trip that failed and the
 * signed form from the trip that succeeded sat side by side -- two pictures
 * of one piece of paper, in different states, on one delivery.
 *
 * WHAT THIS GIVES UP, stated because it is not recoverable. The attempt
 * sheet is the evidence that the first trip failed. Once the second trip's
 * form replaces it, a document for a delivery that took two visits shows
 * only the visit that worked, and a dry run billed on the strength of that
 * sheet no longer has it. The custody chain still records both trips and
 * their times; the photograph of the first does not survive.
 *
 * `patient_id` is NOT here. Identification is a different artefact, not a
 * second attempt at this one -- it has its own page in the proof document,
 * and a signed form is no substitute for it. Same for stamped_receipt and
 * return_form, which record the pharmacy's end rather than the door.
 */
const DOOR_PAPERWORK = ['courier_form', 'doorstep', 'exception'] as const;

/** The kinds a new photograph of `kind` supersedes, itself included. */
function replacementGroup(kind: string): readonly string[] {
    return (DOOR_PAPERWORK as readonly string[]).includes(kind) ? DOOR_PAPERWORK : [kind];
}
const Evidence = z.object({
    ...Where,
    fileId: z.number().int().positive(),
    kind: z.enum(EvidenceKinds),
    /* WHO TOOK IT, when this upload is the delivery.
     *
     * A courier who wrote a stop off, went back and handed the medication
     * over photographs the signed form. Sending the name with it turns the
     * upload into the handover (see below); leaving it out keeps the old
     * behaviour, a photograph filed against a stop that stays failed.
     *
     * Scope 1.2.8 wants the receiving personnel's printed name on a
     * delivery, so there is no version of this that invents one. */
    signedName: z.string().trim().min(1).max(160).optional(),
    /** Why it is being replaced, in the driver's words. Optional: see the
     *  same argument on Redeliver in reattempt.ts. */
    note: z.string().trim().max(300).default(''),
});

const Deliver = z.object({
    ...Where,
    /* OPTIONAL SINCE 16 DECEMBER. Printed name of the receiving personnel
     * (Scope 1.2.8), and it is still wanted -- it is no longer waited for.
     *
     * The driver taps "Handed over" and the stop is delivered; the name
     * arrives afterwards through POST /:id/proof, which is also where the
     * Medicare signer check below now runs for it. The comment under
     * `strokes` said "note what is NOT relaxed: signedName is still
     * required", and that sentence outlived its rule by a day. What it was
     * defending is unchanged and undefended: a delivery with nobody's name
     * against it is an anonymous handover of a prescription, and the screen
     * chases the name rather than the record refusing to exist without it.
     *
     * `.min(1)` is kept INSIDE the optional, deliberately: absent is a
     * delivery whose name has not been given yet, and an explicit empty
     * string is a client with a bug. They are different and only one of
     * them is allowed. */
    signedName: z.string().trim().min(1).max(160).optional(),
    /* THE SAME THREE CHOICES AS A COLLECTION, for the same reasons.
     *
     * Pickup gained these first, because a courier at a pharmacy counter
     * found that persuading somebody to scrawl on a phone stops the round.
     * A doorstep is worse, not better: the person receiving may have their
     * hands full, may be elderly, may be behind a screen door.
     *
     * So: draw it, or type a name and let the app derive their initials, or
     * record that nobody signed and say why. Which one happened is stored
     * on the row (migration 0035) rather than left to be guessed from an
     * empty stroke list, because "the patient signed" has to mean one thing.
     *
     * Note what is NOT relaxed: `signedName` is still required. A delivery
     * with nobody's name against it is an anonymous handover of a
     * prescription. */
    strokes: Strokes.or(z.array(z.never()).length(0)).default([]),
    captureMethod: z.enum(['drawn', 'initials']).default('drawn'),
    /** Required when strokes are empty. Checked in the handler. */
    noSignatureReason: z.string().trim().max(300).default(''),
    /* THE COURIER'S OWN SIGNATURE, on a controlled-substance handover.
     *
     * §6 of the offer letter promises every driver "a documented
     * two-signature handoff" for controlled items. Everything above is the
     * person RECEIVING custody; this is the person giving it up.
     *
     * ONLY THE MARK IS SENT. The printed name is taken from the session,
     * not from the request: a countersignature is by whoever is signed in,
     * and asking an app to say who that is invites it to say somebody else.
     * It also saves the one person who cannot usefully be asked -- the
     * courier -- from typing their own name at a door in the rain.
     *
     * Note what is NOT offered: the no-signature escape above. That exists
     * because persuading somebody ELSE to scrawl on a phone stops the
     * round. The courier is the person holding the phone. */
    countersignStrokes: Strokes.or(z.array(z.never()).length(0)).default([]),
    note: z.string().trim().max(300).default(''),

    /* Required when a patient-only delivery was signed for by somebody the
     * pharmacy did not name. Checked in the handler; see the refusal there
     * for why this is a reason rather than a refusal. */
    signerNotPatientReason: z.string().trim().max(300).default(''),

    /* ───────────────────────── University Health, 29 September 2026 ───────
     *
     * THE SIGNATURE MOVED ONTO PAPER. Their couriers sign the pharmacy's own
     * form and we photograph it, so `courierFormFileId` is what proves the
     * handover now and the strokes above are optional history. That is a
     * downgrade in evidence quality and the owner made it knowingly with the
     * client's request in front of him: a photograph of a form is a
     * photograph, where the strokes were the movement of the pen. What it
     * buys is that the pharmacy's own document is the record.
     *
     * The printed name is untouched. Scope 1.2.8 wants the name of the
     * receiving personnel and a photograph does not reliably yield one. */
    courierFormFileId: z.number().int().positive().optional(),

    /** Photograph of identification. Required only where the order is
     *  stamped ID Required; the handler, not this schema, knows which. */
    patientIdFileId: z.number().int().positive().optional(),
    /* THE STAMPED RECEIPT, AND IT IS OPTIONAL ON PURPOSE.
     *
     * Offered on a controlled delivery because that is where the paperwork
     * travels, and never required, which is the instruction: a delivery is
     * recorded on the signed form alone. A courier who cannot photograph a
     * third document -- a dark porch, a dying battery, a receipt the
     * pharmacy did not stamp -- must still be able to record what they did,
     * because the alternative is an unrecorded handover, which is worse
     * evidence than a missing photograph of a receipt.
     *
     * Note what this does NOT loosen: where the form is stamped ID Required
     * the identification photograph stays compulsory below. That one is the
     * contract's, not ours to make optional. */
    stampedReceiptFileId: z.number().int().positive().optional(),

    /* The three identifiers, confirmed at the door: patient name, address,
     * phone. Sent as the subset the courier could actually confirm, because
     * a phone the pharmacy never sent cannot be checked and recording "all
     * three" when one was blank is a lie a form forced on somebody. */
    identifiersChecked: z.array(z.enum(['name', 'address', 'phone'])).default([]),
});

const Doorstep = z.object({
    ...Where,
    /* ── BOTH STILL COMPULSORY, AND THAT IS NOT AN OVERSIGHT.
     *
     * `deliver` and `attempt` stopped waiting for their paperwork on 15 and
     * 16 December: the outcome is recorded on the tap and the name, the
     * reason and the photographs follow through /:id/proof. This route was
     * deliberately left out of that, and the reason is worth stating so the
     * next person does not read the inconsistency as a gap.
     *
     * On a handover there is a person, a name and a signature on paper, so
     * the photograph is corroboration and the stop is still evidenced
     * without it. Here there is nobody. The picture of the porch IS the
     * delivery -- it is the only thing between the record and an
     * unsupported claim that medication was left somewhere -- and the
     * reason is the only account of why it was left at all. A doorstep drop
     * recorded bare evidences nothing whatever.
     *
     * AND IT COSTS NOTHING TO KEEP, which is what settles it: Addendum 2
     * clause 4 forbids leaving a package unattended, the route is refused
     * outright for University Health, and the button is not shown there.
     * There is no driver standing at a door being held up by this rule.
     */
    /** The photo, uploaded through the file service first. */
    fileId: z.number().int().positive(),
    /** Why nobody signed. Not optional: a blank here is an unexplained gap
     *  in a proof of delivery. */
    noSignatureReason: z.string().trim().min(3).max(300),
});

/* What a courier can have tried before giving up, in the terms Addendum 2
 * clause 5 uses: "recipient contact efforts". Recorded whether or not the
 * contract currently obliges it, so the evidence accumulates before the rule
 * does. */
export const CONTACT_EFFORTS = ['called', 'texted', 'knocked', 'buzzer', 'neighbour'] as const;

const Attempt = z.object({
    ...Where,
    /** Which of those were actually made. Empty is allowed by the schema and
     *  may be refused by the project's settings; see dryRun.requireContactEffort. */
    contactEfforts: z.array(z.enum(CONTACT_EFFORTS)).max(CONTACT_EFFORTS.length).default([]),
    /** Minutes spent at the door. Undefined means the app did not ask, which
     *  is a different fact from zero and is stored as one. */
    waitedMinutes: z.number().int().min(0).max(120).optional(),
    /* ───────── WHY IT COULD NOT BE DELIVERED, IN A PICTURE (8 November)
     *
     * Optional, and that is a decision rather than a leftover. "Handed
     * over" cannot be recorded without the signed form, because there is
     * always a form -- the courier is holding it. Here there is sometimes
     * nothing to photograph: an address that does not exist, a suite number
     * the building has never had. Refusing the dry run until a driver
     * produces a picture of that would leave them standing in a car park
     * choosing between photographing a wall and not recording the stop,
     * and the stop is what matters.
     *
     * So it is offered on every attempt and demanded on none. See the file
     * check below: an id that names nothing is still refused, because a row
     * claiming a photograph that is not there is worse than one claiming
     * none. */
    exceptionFileId: z.number().int().positive().optional(),
    /** One entry per package that could not be delivered. */
    packages: z.array(z.object({
        packageId: z.number().int().positive(),
        /* '' SINCE 16 DECEMBER: the dry run is recorded when the driver taps
           "Could not deliver", and the reason follows through /:id/proof.
           An empty code is the absence of an answer and is stored as one --
           never mapped onto a real code, which would put a reason University
           Health can read against a door nobody described. The cost of the
           blank is spelt out on `attempted` in lifecycle.ts. */
        reasonCode: z.enum(DRY_RUN_REASONS).or(z.literal('')),
        note: z.string().trim().max(300).default(''),
    })).min(1).max(500),
}).refine(
    (a) => a.packages.every((p) => p.reasonCode !== 'other' || p.note.trim() !== ''),
    { message: 'a reason of "other" needs a note saying what happened', path: ['packages'] },
);

/* ───────── WHAT THE OUTCOME DID NOT WAIT FOR (16 December 2026)
 *
 * The driver taps "Handed over" or "Could not deliver" and the stop takes
 * its outcome there and then. The name of the person who took it, and the
 * reason a door produced nothing, arrive afterwards -- through here.
 *
 * ONE ROUTE FOR BOTH, because it is one idea: the details that follow the
 * outcome. Two routes would be two copies of the same "is this blank" rule
 * and the same audit line, and the pair would drift.
 *
 * IT FILLS BLANKS AND NEVER OVERWRITES. Correcting a name that was given,
 * or a reason that was chosen, is an amendment -- a different act, with a
 * different audit question behind it ("who changed this, and why?"). This
 * route refuses rather than quietly rewriting, so a double-submitted form
 * cannot turn into a silent correction nobody asked for.
 */
const Proof = z.object({
    ...Where,
    /** Who took it. Only on a delivered stop that has nobody recorded. */
    signedName: z.string().trim().min(1).max(160).optional(),
    /* Why it could not be delivered. Only on a failed stop, and only for
       packages whose code is still ''. No empty code here: this route
       exists to answer the question, so sending a blank answer to it is a
       client with a bug rather than a driver with nothing to say. */
    packages: z.array(z.object({
        packageId: z.number().int().positive(),
        reasonCode: z.enum(DRY_RUN_REASONS),
        note: z.string().trim().max(300).default(''),
    })).max(500).optional(),
    /* ── AND THE PHOTOGRAPHS, THROUGH THE SAME DOOR.
     *
     * /evidence takes one picture per call and exists for replacing a bad
     * one. This takes the set, because it is the other half of a form the
     * driver filled in once: name, identification, receipt, all of it
     * arriving together the way it would have done had the outcome waited
     * for it.
     *
     * One call also means one queue entry. The outbox uploads each picture,
     * drops its id in by `bodyKey` and sends the body once -- so a driver
     * with no signal gets the name and the pictures stored together and
     * sent together, instead of four entries that can half-succeed.
     *
     * THE REPLACEMENT RULE IS NOT COPIED. collapseAfterBind below is the
     * same function /deliver and /evidence call, reading the kind back from
     * the files table. Two definitions of "which photograph is this
     * delivery's" is how the documents and the file list came apart in the
     * first place; see the purge route at the foot of this file. */
    courierFormFileId: z.number().int().positive().optional(),
    patientIdFileId: z.number().int().positive().optional(),
    stampedReceiptFileId: z.number().int().positive().optional(),
    exceptionFileId: z.number().int().positive().optional(),
    /* NO `noSignatureReason` HERE, and no doorstep photograph either. A
       stop left at the door still records its picture and its reason with
       the outcome, because that pair is the entire evidence for it -- see
       the Doorstep schema above. Nothing can arrive here needing them. */
    /** The driver's own words, kept on the custody chain. */
    note: z.string().trim().max(300).default(''),
}).refine(
    (a) => a.signedName !== undefined
        || (a.packages?.length ?? 0) > 0
        || a.courierFormFileId !== undefined
        || a.patientIdFileId !== undefined
        || a.stampedReceiptFileId !== undefined
        || a.exceptionFileId !== undefined,
    { message: 'send a signedName, a package reason, or a photograph' },
).refine(
    (a) => (a.packages ?? []).every((p) => p.reasonCode !== 'other' || p.note.trim() !== ''),
    { message: 'a reason of "other" needs a note saying what happened', path: ['packages'] },
);

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown, res: Response): z.output<S> | null {
    const r = schema.safeParse(body);
    if (r.success) return r.data as z.output<S>;
    res.status(400).json({ error: 'Invalid request', details: r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) });
    return null;
}

const CLOCK_SKEW_MS = 5 * 60 * 1000;

interface OrderRow extends OrderStateRow {
    project_id: number;
    status: string;
    assigned_to_username: string | null;
    signature_required: number;
    /** The pharmacy stamped the form ID Required (drizzle/0038), so this
     *  delivery cannot be recorded without a photograph of identification. */
    id_required: number;
    /** Who may sign, and who the pharmacy named (drizzle/0051). */
    signature_rule: string;
    authorised_signers: string;
    refrigerated: number;
    controlled: number;
    recipient_name: string;
    /** Who took the medication, '' until somebody is named. Empty is
     *  reachable on a DELIVERED stop since 16 December: the handover is
     *  recorded on the tap and the name follows through /:id/proof, which
     *  reads this to tell a blank from a name already given. */
    received_by: string;
    /** When undelivered packages went back over a counter. A custody fact
     *  and never an outcome, so it is independent of `status`: see
     *  modules/uh/returns.ts. Read here only to refuse a return form on a
     *  delivery that never came back. */
    returned_at: string | null;
}

export function createStopRouter({ client, storage }: { client: Client; storage: FileStorage }): Router {
    const router = Router({ mergeParams: true });
    // A courier does this at the door; staff can record it when a phone dies.
    /* ─────────────────────────────────────────────── why `lead` is here
     *
     * A SITE MANAGER COVERS A ROUTE WHEN A DRIVER DOES NOT TURN UP, and
     * that is a stated part of the job rather than an emergency: "collect
     * package from any site where drivers fail to show up unannounced, and
     * run as cover to the drivers if possible" (Izy Business, 26 October
     * 2026). The same person also verifies everybody else's proof of
     * delivery, counts the drivers daily and oversees the ground operation
     * -- which is `lead`.
     *
     * A membership carries ONE role per project (memberships_user_project_
     * unique), so without this they would need a second login to carry a
     * load. That was the alternative and it was worse: the driver install
     * sheet promises "every delivery is recorded against whoever is signed
     * in, and that record is what protects you in a dispute", and two
     * identities for one person breaks exactly that on the day somebody
     * disputes a delivery the site manager covered.
     *
     * IT GRANTS NO NEW SIGHT OF ANYTHING. A lead already reads every order,
     * every address and every proof of delivery on the dispatch board. This
     * only lets them record an outcome against a stop they can already
     * read, which is why it is a widening worth making and `pharmacy` is
     * still nowhere near it.
     *
     * The same line is in pickup.ts, orders.ts, shifts.ts, tracking.ts and
     * core/files/routes.ts, because carrying a load is all of them: go on
     * shift, collect, photograph, deliver, be visible on the board. */
    const operate = requireProjectRole('admin', 'lead', 'courier');

    const actorOf = (req: Request) => req.session.user?.username ?? '';

    /**
     * Destroy the photographs a replacement replaced: every earlier stored
     * file of this kind on this delivery, object and row.
     *
     * ─────────────────────────────────────────────────────────────────────
     * WRITTEN AS "EVERYTHING BUT THE HIGHEST ID", not as "the one that was
     * there before".
     *
     * The photograph being bound is not necessarily the newest. The driver's
     * app queues an amendment offline and the outbox retries it, so a
     * replacement taken at 16:40 can arrive after one taken at 16:55 and
     * reach this line second. Deciding by id gives the same answer whichever
     * order they land in -- the last picture TAKEN is the one that stands,
     * because ids are issued when the upload is presigned -- and it means
     * two retries of the same amendment cannot destroy each other.
     *
     * `status = 'stored'` on both sides. A pending row is an upload that
     * never finished: it was never the delivery's evidence, so it neither
     * replaces nor is replaced, and its object may still be moving. The
     * bucket lifecycle rule expires those.
     *
     * SCOPED TO ONE ORDER'S OWN FILES, so a collection or return sheet --
     * order_id NULL, one photograph for a whole trolley -- is never touched.
     * Without that scope one driver replacing their form would destroy the
     * counter's sheet for everything else in the van.
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE OBJECT FIRST, AND THE ROW EITHER WAY.
     *
     * The object goes first because the row holds the only copy of the key:
     * delete that first and there is no way left to find the object again.
     * That much is retention/sweep.ts's order and its reason.
     *
     * Where this parts from the sweep is what happens when the bucket says
     * no, or when there is no bucket at all. The sweep refuses, because a
     * row it kept is a row somebody can purge tomorrow. Here the row IS the
     * defect -- a delivery listing two signed forms is what was reported --
     * so the row goes and the object is counted as left behind, which is the
     * answer removeObjects in order-delete.ts already gives for deleting a
     * whole order: a photograph nobody can reach through the application is
     * a cleanup job, and two photographs on one delivery is a wrong record.
     *
     * AND IT NEVER FAILS THE AMENDMENT. The replacement is recorded and
     * bound by the time this runs. A courier at a door told their fix failed
     * will photograph the form a third time; a bucket that refused a delete
     * is not a reason to put them through that. The count comes back
     * instead, into the response and the audit row.
     */
    async function removeReplaced(
        projectId: number, orderId: number, kind: string,
    ): Promise<{ removed: number; leftInBucket: number }> {
        /* THE GROUP, not the kind. See DOOR_PAPERWORK: a signed form
           supersedes the sheet from the attempt that did not succeed,
           because they are the same piece of paper photographed twice. */
        const group = replacementGroup(kind);
        const marks = group.map(() => '?').join(',');
        const rs = await client.execute({
            sql: `SELECT id, s3_key FROM files
                   WHERE project_id = ? AND order_id = ? AND kind IN (${marks}) AND status = 'stored'
                     AND id < (SELECT MAX(id) FROM files
                                WHERE project_id = ? AND order_id = ? AND kind IN (${marks})
                                  AND status = 'stored')`,
            args: [projectId, orderId, ...group, projectId, orderId, ...group],
        });

        let removed = 0;
        let leftInBucket = 0;
        for (const row of rs.rows) {
            let gone = false;
            if (storage.available) {
                try {
                    await deleteFromBucket(storage, String(row['s3_key']));
                    gone = true;
                } catch {
                    /* A permission, a network blip, a bucket somebody
                       reconfigured. Findable afterwards by key prefix --
                       project, date, order, kind -- which is how
                       order-delete.ts leaves them too. */
                    gone = false;
                }
            }
            if (!gone) leftInBucket += 1;
            await client.execute({
                sql: 'DELETE FROM files WHERE project_id = ? AND id = ?',
                args: [projectId, Number(row['id'])],
            });
            removed += 1;
        }
        return { removed, leftInBucket };
    }

    /**
     * Collapse the duplicates left by whatever was just bound, whichever
     * route did the binding.
     *
     * ─────────────────────────────────────────────────────────────────────
     * WHY THIS EXISTS RATHER THAN A SECOND CALL TO removeReplaced.
     *
     * Four routes on this file bind a photograph to an order -- /deliver,
     * /doorstep, /attempt and /evidence -- and when the replacement was
     * first written only /evidence called removeReplaced. That is the
     * "add another photograph afterwards" path, and it is the one path a
     * driver correcting a mistake does NOT usually take.
     *
     * What they actually do is finish the stop again. A delivery that
     * failed at 21:45 with an exception sheet and was handed over at 23:31
     * with a signed form ends up holding both, because /deliver bound the
     * form and nothing collapsed the sheet. That is the two-photograph
     * delivery that was reported from production, and it survived the first
     * fix untouched: the feature was real, the route it was on was not the
     * one being used. Third time this codebase has shipped a capability
     * onto a path nobody walks, so the collapse now lives where any route
     * can reach it and every route that binds calls it.
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE KIND IS READ BACK, NEVER ASSUMED FROM THE FIELD NAME.
     *
     * /deliver takes courierFormFileId, patientIdFileId and
     * stampedReceiptFileId, and it would be one line shorter to pass the
     * matching kind beside each. But the kind is chosen by the handset when
     * the upload is presigned, and the field it is then sent back in is a
     * separate decision made by a separate screen. Guessing wrong here does
     * not fail loudly -- it collapses the wrong GROUP, and the photograph
     * it destroys is somebody's delivery. So the files table is asked what
     * these rows actually are.
     *
     * One call per distinct group, because removeReplaced already works on
     * the group: asking it for 'exception' and then 'courier_form' in the
     * same request would be the same query twice, the second one finding
     * the work already done.
     */
    async function collapseAfterBind(
        projectId: number, orderId: number, fileIds: readonly number[],
    ): Promise<{ removed: number; leftInBucket: number }> {
        const ids = [...new Set(fileIds)];
        if (ids.length === 0) return { removed: 0, leftInBucket: 0 };

        const rs = await client.execute({
            sql: `SELECT DISTINCT kind FROM files
                   WHERE project_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
            args: [projectId, ...ids],
        });

        /* The group is named by its first member, so the three door kinds
           all answer 'courier_form' and are asked for once. */
        const groups = new Set(rs.rows.map((r) => replacementGroup(String(r['kind']))[0]!));

        let removed = 0;
        let leftInBucket = 0;
        for (const kind of groups) {
            const one = await removeReplaced(projectId, orderId, kind);
            removed += one.removed;
            leftInBucket += one.leftInBucket;
        }
        return { removed, leftInBucket };
    }

    async function orderOr404(req: Request, res: Response): Promise<OrderRow | null> {
        const id = Number(req.params['id']);
        if (!Number.isInteger(id) || id <= 0) { res.status(404).json({ error: 'Order not found' }); return null; }
        const rs = await client.execute({ sql: 'SELECT * FROM orders WHERE project_id = ? AND id = ?', args: [req.project!.id, id] });
        const row = rs.rows[0];
        if (!row) { res.status(404).json({ error: 'Order not found' }); return null; }
        const order = Object.fromEntries(Object.entries(row)) as unknown as OrderRow;
        if (req.membership?.role === 'courier' && order.assigned_to_username !== actorOf(req)) {
            res.status(403).json({ error: 'That order is not assigned to you' });
            return null;
        }
        return order;
    }

    /**
     * When the work happened.
     *
     * ─────────────────────────────────────────────────────────────────────
     * WHY THIS IS NOT SIMPLY `new Date()`.
     *
     * It was, and the queue is why that is wrong. A courier standing in a
     * loading dock records a delivery at six; the phone holds it until it
     * finds a signal at half past eight; this stamped half past eight. The
     * record said the work happened when the NETWORK allowed it rather than
     * when the courier did it -- which moved the on-time figure, and, until
     * the rule changed on 17 November, put an $18 after-hours surcharge on a
     * delivery made in daylight.
     *
     * Three sources, in order:
     *
     *   `at`              a courier backdating on purpose. Theirs, so it
     *                     wins, and it is still refused if it is in the
     *                     future.
     *   `recordedAgoMs`   how long the phone held it. Subtracted from the
     *                     server's clock, so a phone whose clock is wrong
     *                     does not matter: see the field.
     *   nothing           now, as before.
     *
     * FLOORED AT THE PICKUP. An age is only as good as the clock that
     * measured it, and one that jumped mid-queue could put a delivery before
     * the courier had the package -- a chain of custody that reads
     * backwards, which is worse than a late stamp. The pickup is the one
     * instant we know came from this server.
     */
    function whenOr400(
        body: { at?: string | undefined; recordedAgoMs?: number | undefined },
        res: Response,
        order?: { pickup_at: string | null } | null,
    ): Date | null {
        if (body.at) {
            const at = new Date(body.at);
            if (at.getTime() > Date.now() + CLOCK_SKEW_MS) {
                res.status(400).json({ error: 'Invalid request', details: ['at: cannot be in the future'] });
                return null;
            }
            return at;
        }

        if (body.recordedAgoMs === undefined) return new Date();

        const at = Date.now() - body.recordedAgoMs;
        const pickedUp = order?.pickup_at ? Date.parse(order.pickup_at) : Number.NaN;
        return new Date(Number.isFinite(pickedUp) && at < pickedUp ? pickedUp : at);
    }

    function refuseTransition(err: unknown, res: Response, order: OrderRow): boolean {
        if (err instanceof TransitionError) {
            res.status(409).json({ error: err.message, code: err.code, status: order.status });
            return true;
        }
        return false;
    }

    /** Packages on this order, with what is known about each. */
    async function packagesOf(projectId: number, orderId: number) {
        const rs = await client.execute({
            sql: 'SELECT id, description, quantity, signature_required, outcome FROM packages WHERE project_id = ? AND order_id = ? ORDER BY id',
            args: [projectId, orderId],
        });
        return rs.rows.map((p) => ({
            id: Number(p['id']),
            description: String(p['description']),
            quantity: Number(p['quantity']),
            signatureRequired: Boolean(p['signature_required']),
            outcome: String(p['outcome']),
        }));
    }

    async function reload(projectId: number, orderId: number) {
        const rs = await client.execute({
            sql: `SELECT status, arrived_at, delivered_at, received_by, no_signature_reason, failure_reason, due_at, pickup_due_at
                  FROM orders WHERE project_id = ? AND id = ?`,
            args: [projectId, orderId],
        });
        const o = rs.rows[0]!;
        return {
            status: String(o['status']),
            arrivedAt: o['arrived_at'] === null ? null : String(o['arrived_at']),
            deliveredAt: o['delivered_at'] === null ? null : String(o['delivered_at']),
            receivedBy: String(o['received_by']),
            noSignatureReason: String(o['no_signature_reason']),
            failureReason: String(o['failure_reason']),
            dueAt: o['due_at'] === null ? null : String(o['due_at']),
        };
    }

    /**
     * Record the arrival if it has not been recorded already.
     *
     * Returns whether it was inferred, so the response can say so. See the
     * header comment: losing this timestamp would understate our own on-time
     * performance against the figure UH holds us to.
     */
    async function ensureArrived(req: Request, order: OrderRow, at: Date, lat?: number, lng?: number): Promise<boolean> {
        if (order.arrived_at !== null) return false;
        await recordOrderEvent(client, {
            projectId: req.project!.id,
            order,
            actor: actorOf(req),
            settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
            event: {
                type: 'arrived', at,
                ...(lat !== undefined ? { lat } : {}),
                ...(lng !== undefined ? { lng } : {}),
                reason: 'Recorded automatically: the outcome was reported without a separate arrival.',
            },
        });
        order.arrived_at = at.toISOString();
        /* ─────────── AND THE STATUS, WHICH IS WHAT WAS MISSING.
         *
         * THE DUPLICATE PICKED-UP. Every chain of custody on this contract
         * that has an inferred arrival on it carries the same wrong row:
         *
         *     Picked up   assigned to picked_up   (recorded automatically)
         *     Arrived                             (recorded automatically)
         *     Picked up   assigned to picked_up   (recorded automatically)
         *     Delivered   picked_up to delivered
         *
         * The package is received at the pharmacy twice, a minute after it
         * was already in the van, on an append-only document that exists to
         * be read by an auditor.
         *
         * Nothing wrote it twice on purpose. recordOrderEvent writes the
         * missing `picked_up` link whenever it is handed an order whose
         * status is 'assigned' -- see its own comment on why that is the
         * right place for it -- and it re-reads the row afterwards so its
         * OWN work is done against the truth. What it cannot do is reach
         * back into the caller's copy. So this function recorded the
         * arrival, which moved the order to picked_up in the database, and
         * then handed the SAME object, still saying 'assigned', to the
         * outcome below. The second call inferred the collection all over
         * again.
         *
         * One line, and it is exact rather than hopeful: the only way the
         * call above writes an automatic collection is from 'assigned', and
         * what it leaves behind is 'picked_up'. Three routes share this
         * function -- delivered, attempted, and the batch outcome -- which
         * is three chains of custody that stop saying something untrue. */
        if (order.status === 'assigned') order.status = 'picked_up';
        return true;
    }

    /* -------------------------------------------------------------- arrive */

    router.post('/:id/arrive', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;
        const body = parse(Arrive, req.body ?? {}, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;

        try {
            await recordOrderEvent(client, {
                projectId: req.project!.id,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                event: {
                    type: 'arrived', at,
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    ...(body.note ? { reason: body.note } : {}),
                },
            });
        } catch (err) {
            if (refuseTransition(err, res, order)) return;
            throw err;
        }

        await req.audit('stop.arrived', 'order', String(order.id), { hasGps: body.lat !== undefined });
        const now = await reload(req.project!.id, Number(order.id));
        res.status(201).json({
            ...now,
            /* The first arrival is the one that counts, so a courier tapping
               twice is told rather than silently ignored. */
            firstArrival: order.arrived_at === null || now.arrivedAt === at.toISOString(),
            packages: await packagesOf(req.project!.id, Number(order.id)),
        });
    }));

    /* ------------------------------------------------------------- deliver */

    router.post('/:id/deliver', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;
        const body = parse(Deliver, req.body, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;

        const projectId = req.project!.id;

        /* ── THE PHOTOGRAPH NO LONGER HOLDS THE STATUS ───────────────
         *
         * Asked for on 15 December 2026, for every delivery, controlled and
         * ID Required included, and the breadth was the explicit choice: a
         * courier who has handed the packages over must be able to say so.
         *
         * TWO REFUSALS STOOD HERE AND BOTH ARE GONE.
         *
         * `deliver.formPhotographRequired` refused any delivery without a
         * photograph of the signed courier form. `deliver.idRequired`
         * refused one on an ID Required order without a photograph of the
         * identification. Both answered 400, and a 400 at a door is a
         * handover that happened and a record that says it did not.
         *
         * WHAT THIS COSTS, written down because it is not small and it was
         * accepted knowingly. The form photograph is what proves the
         * handover -- the signature moved onto the pharmacy's paper on 29
         * September and the photograph became the only record of it. §6 of
         * the courier offer letter promises a documented two-signature
         * handoff on controlled items, and both of those signatures are on
         * that paper: a Schedule II delivery recorded here with no
         * photograph is the record a DEA question would be answered from,
         * and it evidences neither signature. The identification photograph
         * was the pharmacy's own instruction -- they stamp the form because
         * the medication may only go to somebody who proved who they are --
         * so a delivery recorded without it asserts a check nobody made.
         *
         * WHAT STILL HOLDS. The photographs are still offered on the screen,
         * still travel with the delivery through the outbox, and are still
         * the proof of delivery when they arrive; /evidence still appends a
         * better one afterwards. Nothing about the filing changed. What
         * changed is that their absence no longer blocks the outcome.
         *
         * AND WHAT IS DELIBERATELY NOT TOUCHED: the Medicare check below. It
         * is not a photograph gate. It refuses a patient-only handover to an
         * unnamed person with nothing said about it, and what it asks for is
         * a sentence, which a courier at a door can always give. */


        /* ── Medicare: the patient, and nobody else ─────────────────────
         *
         * "We'll put Medicare signature required ... for the actual patient
         * to be required to sign for the package", and the counters were
         * emphatic that a neighbour is not acceptable even when the patient
         * says so on the telephone.
         *
         * A REASON, NOT A REFUSAL, and the distinction is deliberate. The
         * courier is looking at a highlighted paper form, a human being and
         * their identification; we are looking at two strings. Married
         * names, nicknames, transcription from the pharmacy's system and a
         * patient who introduces themselves as Alma when the list says
         * Alma-Rose would all make an exact match fail at a door at seven in
         * the morning, with the medication in the courier's hand and nobody
         * to appeal to.
         *
         * So the system refuses the SILENT case: recording a patient-only
         * handover to an unnamed person with nothing said about it. Saying
         * why takes a sentence, and that sentence is what the pharmacy reads
         * when they ask who signed. The same shape as the package count
         * mismatch at pickup, which also asks for a note rather than
         * stopping the round.
         *
         * A named caregiver passes without comment: the pharmacy already
         * decided that, in advance, with the patient. */
        const handling = presentHandling(order);
        const deliveryReason = [
            body.signerNotPatientReason === ''
                ? ''
                : `Signed by ${body.signedName}, not the patient: ${body.signerNotPatientReason}`,
            body.note,
        ].filter((x) => x !== '').join(' — ');

        /* TWO SIGNATURES ON A CONTROLLED DRUG, refused rather than recorded
           short. A one-signature row for a Schedule II item is a record that
           says a two-party transfer happened when the system only ever saw
           one party, and it is the record a DEA question would be answered
           from. */
        /* BOTH SIGNATURES ARE ON THE PAPER, so the photograph is what
         * documents them.
         *
         * This demanded countersignStrokes -- the courier's own mark drawn on
         * glass -- until 19 October. University Health sign and countersign
         * the physical form at every point, and the driver photographs the
         * completed form at the final delivery. Asking for a drawn mark as
         * well was asking the courier to sign a second time, in a second
         * place, for the same handover.
         *
         * SO THE PHOTOGRAPH IS NOT OPTIONAL HERE, and this is the one place
         * the "say why there is no form" escape does not apply. §6 of the
         * offer letter promises every driver a documented two-signature
         * handoff on controlled items; with the signatures on paper, a
         * controlled delivery recorded without the photograph is a delivery
         * with no evidence of either signature. The escape exists for an
         * ordinary handover because a counter may genuinely have no form; a
         * controlled item does not move without one. */
        /* NOTHING LEFT TO CHECK HERE, AND SINCE 15 DECEMBER NOTHING ABOVE
           EITHER. This refused a controlled delivery without the
           photograph; the universal check that replaced it was removed in
           turn when the status stopped waiting on the photograph at all.
           The paragraphs above are kept rather than deleted with the
           branches, because §6 of the offer letter is why the stricter rule
           existed and it is now the measure of what was given up: a
           controlled handover carries two signatures, both on the paper,
           and the photograph is the only record of either. Read them as
           the cost of the current rule, not as a description of it. */

        /* SKIPPED WHEN THERE IS NO NAME YET, AND NOT SKIPPED FOR GOOD.
         *
         * This compares who signed against who the medication is for, and
         * with no name there is nothing to compare: refusing here would
         * refuse every tap-recorded handover on a Medicare stop, and
         * passing a blank through the matcher would quietly approve one.
         *
         * So it runs where the name actually arrives -- POST /:id/proof,
         * in the same words and with the same code. If this check is ever
         * changed, change it there too, or a name the pharmacy would
         * refuse gets in by the later door. */
        if (body.signedName !== undefined
            && handling.signatureRequired
            && handling.signatureRule === 'patient_only'
            && body.signerNotPatientReason === ''
            && !matchesName(body.signedName, order.recipient_name)
            && !isNamedSigner(handling, body.signedName)) {
            res.status(400).json({
                error: `This delivery is Medicare: only ${order.recipient_name} may sign for it. `
                    + `${body.signedName} is not the patient and is not named by the pharmacy. `
                    + 'Say why before recording it, or take it back.',
                code: 'deliver.notThePatient',
                patient: order.recipient_name,
                signedName: body.signedName,
            });
            return;
        }

        /* Every file named has to exist, belong to this project and this
           order, and have finished uploading. Without this a courier could
           pass any integer and the row would claim a photograph that is not
           there. */
        for (const [field, fileId, kind] of [
            ['courierFormFileId', body.courierFormFileId, 'courier_form'],
            ['patientIdFileId', body.patientIdFileId, 'patient_id'],
            ['stampedReceiptFileId', body.stampedReceiptFileId, 'stamped_receipt'],
        ] as const) {
            if (fileId === undefined) continue;
            const found = await client.execute({
                sql: `SELECT id FROM files WHERE project_id = ? AND id = ? AND kind = ? AND status = 'stored'
                        AND (order_id IS NULL OR order_id = ?)`,
                args: [projectId, fileId, kind, Number(order.id)],
            });
            if (found.rows.length === 0) {
                res.status(400).json({
                    error: `That ${kind === 'courier_form' ? 'courier form' : 'identification'} photograph has not finished uploading.`,
                    code: 'deliver.fileNotStored',
                    details: [`${field}: ${fileId}`],
                });
                return;
            }
        }
        let inferredArrival = false;
        try {
            inferredArrival = await ensureArrived(req, order, at, body.lat, body.lng);
            const sig = await client.execute({
                sql: `INSERT INTO signatures (project_id, kind, signed_name, strokes, capture_method, captured_by, captured_at, lat, lng)
                      VALUES (?, 'delivery', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
                /* '' when the name has not been given yet. The row is still
                   written: it carries the strokes, the capture method and
                   the time, and /proof fills the name into this same row
                   rather than inserting a second signature for one
                   handover. */
                args: [projectId, body.signedName ?? '', JSON.stringify(body.strokes), body.captureMethod, actorOf(req), at.toISOString(), body.lat ?? null, body.lng ?? null],
            });

            /* The courier's own mark, stored the same way and at the same
               moment. Always drawn: the typed-initials route exists because
               persuading somebody ELSE to scrawl on a phone stops the round,
               and that argument does not reach the person holding it. */
            /* From the session, never from the request. See the schema. */
            const countersignedName = req.session.user?.name || actorOf(req);
            let countersignatureKey = '';
            if (body.countersignStrokes.length > 0) {
                const counter = await client.execute({
                    sql: `INSERT INTO signatures (project_id, kind, signed_name, strokes, capture_method, captured_by, captured_at, lat, lng)
                          VALUES (?, 'delivery', ?, ?, 'drawn', ?, ?, ?, ?) RETURNING id`,
                    args: [
                        projectId, countersignedName, JSON.stringify(body.countersignStrokes),
                        actorOf(req), at.toISOString(), body.lat ?? null, body.lng ?? null,
                    ],
                });
                countersignatureKey = `local:signature:${Number(counter.rows[0]!['id'])}`;
            }
            await recordOrderEvent(client, {
                projectId,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                event: {
                    type: 'delivered', at,
                    /* '' is now reachable: see the rule in lifecycle.ts. The
                       chain is append-only, so a name arriving later cannot
                       be written into this row -- /proof records it as its
                       own note, and the order carries the name itself. */
                    signedName: body.signedName ?? '',
                    signatureKey: `local:signature:${Number(sig.rows[0]!['id'])}`,
                    ...(countersignatureKey === '' ? {} : { countersignedName, countersignatureKey }),
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    /* The signer explanation rides on the custody chain
                       rather than only in the audit trail: custody_events is
                       append-only and is what the proof of delivery prints,
                       so "who signed, and why it was not the patient" is
                       answered by the document the pharmacy already reads. */
                    ...(deliveryReason ? { reason: deliveryReason } : {}),
                },
            });
        } catch (err) {
            if (refuseTransition(err, res, order)) return;
            throw err;
        }

        /* Bind the photographs to the order, so the portal and the retention
           sweep can find them. Done after the custody event, never before: a
           file pointing at a delivery that was then refused is a file nobody
           can explain. */
        const bound: number[] = [];
        for (const fileId of [body.courierFormFileId, body.patientIdFileId, body.stampedReceiptFileId]) {
            if (fileId === undefined) continue;
            await client.execute({
                sql: 'UPDATE files SET order_id = ? WHERE project_id = ? AND id = ?',
                args: [Number(order.id), projectId, fileId],
            });
            bound.push(fileId);
        }

        /* AND THE ONES THEY REPLACE ARE GONE.
         *
         * After the bind, so the arriving photographs are in the table when
         * the newest of each group is worked out -- before it, the newest is
         * the picture being replaced and the delete takes the only one the
         * delivery has. Same ordering as /evidence, for the same reason.
         *
         * On a stop that failed and was then handed over, this is what
         * collapses the attempt's sheet into the signed form. The order is
         * no longer an attempted delivery once it reaches here, so the sheet
         * is not the proof of anything Addendum No. 1 bills for; it is the
         * same piece of paper, photographed on the way back. */
        const replaced = await collapseAfterBind(projectId, Number(order.id), bound);

        /* What the courier confirmed at the door, and when.
         *
         * Stored as the subset actually checked rather than a boolean,
         * because "verified" meaning two of three is the kind of thing that
         * matters exactly once, in a dispute, years later. An empty list is
         * recorded as an empty list; it is not the same as not asking. */
        if (body.identifiersChecked.length > 0) {
            await client.execute({
                sql: `UPDATE orders SET identity_checked_at = ?, identity_checked_by = ?, identity_checked_fields = ?
                      WHERE project_id = ? AND id = ?`,
                args: [
                    at.toISOString(), actorOf(req),
                    [...new Set(body.identifiersChecked)].sort().join(','),
                    projectId, Number(order.id),
                ],
            });
        }

        await req.audit('stop.delivered', 'order', String(order.id), {
            inferredArrival,
            hasGps: body.lat !== undefined,
            /* Counts and flags, never the identifiers themselves: the audit
               trail records that a check happened, not a patient's phone. */
            identifiersChecked: body.identifiersChecked.length,
            courierForm: body.courierFormFileId !== undefined,
            patientId: body.patientIdFileId !== undefined,
            idRequired: Boolean(order.id_required),
            /* The handling rules as they stood, and whether the courier had
               to explain the signer. A proof of delivery read six months
               from now has to say what the rule WAS, not what it is now. */
            signatureRule: handling.signatureRule,
            refrigerated: handling.refrigerated,
            controlled: handling.controlled,
            signerNotPatient: body.signerNotPatientReason !== '',
            /* Counts, never keys. Usually 0; non-zero on a stop that failed
               earlier and was handed over on the way back. */
            replaced: replaced.removed,
            leftInBucket: replaced.leftInBucket,
        });
        res.status(201).json({
            ...(await reload(projectId, Number(order.id))),
            inferredArrival,
            notes: inferredArrival ? ['No arrival was recorded separately, so it was taken as the delivery time.'] : [],
            packages: await packagesOf(projectId, Number(order.id)),
            replaced: replaced.removed,
            ...(replaced.leftInBucket > 0 ? { leftInBucket: replaced.leftInBucket } : {}),
        });
    }));

    /* ------------------------------------------------------------ doorstep */

    router.post('/:id/doorstep', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;

        /* ADDENDUM 2 CLAUSE 4. First, before the body is even read.
         *
         * "Pharmacy packages shall not be left unattended at the doorstep,
         *  porch, entryway, lobby, mailbox, reception area, or any other
         *  unattended location. A delivery shall not be considered complete
         *  until the package has been personally received."
         *
         * This endpoint was written against Scope 1.2.3, which allows a
         * doorstep delivery depending on the medication type. The addendum is
         * later and explicit and governs, the same way it governs the
         * after-hours window.
         *
         * Checked here rather than removed, because the prohibition belongs
         * to one contract and this is a platform. It defaults to refusing, so
         * a project nobody configured refuses too. */
        const settings = resolveSettings(req.project!.settings);
        if (settings.delivery.personalHandoverOnly) {
            res.status(409).json({
                error: 'This contract requires every package to be handed to a person. '
                    + 'It cannot be left at the door. Hand it over, or record a dry run and return it.',
                code: 'doorstep.notPermitted',
            });
            return;
        }

        const body = parse(Doorstep, req.body, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;

        const projectId = req.project!.id;
        const packages = await packagesOf(projectId, Number(order.id));

        /* Scope 1.2.3 permits a doorstep delivery "depending on the medication
         * type". Refused outright rather than warned about: a courier who can
         * tap past a warning will, and the package that needed a signature is
         * the one that mattered. */
        const needSignature = packages.filter((p) => p.signatureRequired);
        if (needSignature.length > 0 || Boolean(order.signature_required)) {
            res.status(409).json({
                error: 'This order needs a signature, so it cannot be left at the door. Deliver it to the recipient or record a dry run.',
                code: 'doorstep.signatureRequired',
                packageIds: needSignature.map((p) => p.id),
            });
            return;
        }

        if (!storage.available) {
            /* A doorstep delivery with no photo is a claim, not evidence.
             * Better to refuse than to record one that cannot be supported. */
            res.status(503).json({
                error: 'A doorstep delivery needs a photo, and file storage is not configured yet, so it cannot be recorded.',
                code: 'files.notConfigured',
                detail: 'Ticket 0.10 sets up the AWS account and the BAA.',
            });
            return;
        }

        const fileRs = await client.execute({
            sql: 'SELECT id, order_id, kind, status FROM files WHERE project_id = ? AND id = ?',
            args: [projectId, body.fileId],
        });
        const file = fileRs.rows[0];
        if (!file) { res.status(404).json({ error: 'That photo was not found' }); return; }
        if (String(file['status']) !== 'stored') {
            res.status(409).json({ error: 'That photo was never finished uploading.', code: 'file.notStored' });
            return;
        }
        if (file['order_id'] !== null && Number(file['order_id']) !== Number(order.id)) {
            res.status(400).json({ error: 'That photo belongs to a different order' });
            return;
        }

        let inferredArrival = false;
        try {
            inferredArrival = await ensureArrived(req, order, at, body.lat, body.lng);
            await recordOrderEvent(client, {
                projectId,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                event: {
                    type: 'delivered', at,
                    // Scope 1.2.8 wants a name; nobody signed, so the record
                    // says exactly that rather than inventing one.
                    signedName: 'Left at the door',
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    reason: body.noSignatureReason,
                    /* Written with the row. custody_events is append-only, so
                       attaching the photo afterwards is impossible by design,
                       and trying left the delivery recorded but the courier
                       looking at an error. */
                    fileId: body.fileId,
                },
            });
        } catch (err) {
            if (refuseTransition(err, res, order)) return;
            throw err;
        }

        await client.execute({
            sql: 'UPDATE orders SET no_signature_reason = ?, received_by = ? WHERE project_id = ? AND id = ?',
            args: [body.noSignatureReason, '', projectId, Number(order.id)],
        });
        await client.execute({
            sql: 'UPDATE files SET order_id = ? WHERE project_id = ? AND id = ?',
            args: [Number(order.id), projectId, body.fileId],
        });
        /* After the bind, as everywhere else. See collapseAfterBind. */
        const replaced = await collapseAfterBind(projectId, Number(order.id), [body.fileId]);

        await req.audit('stop.doorstep', 'order', String(order.id), {
            fileId: body.fileId, inferredArrival, hasGps: body.lat !== undefined,
            replaced: replaced.removed, leftInBucket: replaced.leftInBucket,
        });
        res.status(201).json({
            ...(await reload(projectId, Number(order.id))),
            inferredArrival,
            photoFileId: body.fileId,
            packages: await packagesOf(projectId, Number(order.id)),
            replaced: replaced.removed,
            ...(replaced.leftInBucket > 0 ? { leftInBucket: replaced.leftInBucket } : {}),
        });
    }));

    /* ----------------------------------------------------- a better photo */

    router.post('/:id/evidence', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;
        const body = parse(Evidence, req.body ?? {}, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;
        const projectId = req.project!.id;

        /* NO SEPARATE CHECK THAT STORAGE IS CONFIGURED, deliberately, and
           unlike /doorstep. That route needs somewhere to PUT a picture;
           this one is handed the id of one already stored, and the only
           way a row reaches status 'stored' is through the file service,
           which refuses when storage is off. A second guard here would
           have refused in the test suite what /deliver accepts two
           functions away, which is the kind of disagreement that teaches
           people the error message is wrong. */

        /* ONLY AGAINST AN OUTCOME THAT HAS BEEN RECORDED.
         *
         * Before one, the delivery screen is still open and takes the
         * photograph the ordinary way; a second route into the same moment
         * would be two ways to do one thing, and the one with fewer checks
         * is the one that gets used. This exists for afterwards, which is
         * when the ordinary way has gone.
         *
         * `failed` as well as `delivered`: a dry run carries a photograph
         * too, and the reason a dry run is disputed is usually the picture
         * of the door. */
        if (order.status !== 'delivered' && order.status !== 'failed') {
            res.status(409).json({
                error: `This delivery is ${order.status}. Record the outcome first; the photograph goes with it.`,
                code: 'evidence.notRecorded',
                status: order.status,
            });
            return;
        }

        /* A RETURN FORM ONLY WHERE SOMETHING WAS RETURNED.
         *
         * The sheet says a pharmacy signed for medication coming back over
         * its counter. On an order with no `returned_at` that is not a
         * blurred picture of a true fact, it is a picture of a handover
         * nobody has recorded -- and because returnFormStatus reads
         * `returned_at` first, the document would not even show it. A file
         * stored, bound and then invisible is the worst of the three
         * outcomes: the uploader is told it worked.
         *
         * `returned_at` rather than the status, deliberately. A return is a
         * custody fact and never an outcome, so a failed delivery still in
         * a van and one already back on a counter share `status = 'failed'`
         * and are not the same thing. Record the hand-back on the return
         * screen; the photograph goes with it, and this route is for
         * afterwards. */
        /* AND AN ATTEMPT PHOTOGRAPH ONLY WHERE THE DELIVERY FAILED.
         *
         * The page it prints under says the sheet was uploaded when the
         * delivery was recorded as ATTEMPTED. On a delivery that was handed
         * over that is false, and the picture would sit in the proof of
         * delivery contradicting the event two pages earlier. A courier
         * whose handover photograph was no good replaces the signed form;
         * that is what courier_form is for -- and since both are now called
         * a signed something on screen, this refusal is the only thing
         * stopping one being filed as the other. */
        if (body.kind === 'exception' && order.status !== 'failed') {
            res.status(409).json({
                error: 'This delivery was handed over. The signed sheet from an attempted '
                    + 'delivery does not belong on it; replace the signed form instead.',
                code: 'evidence.notFailed',
                status: order.status,
            });
            return;
        }

        if (body.kind === 'return_form' && !order.returned_at) {
            res.status(409).json({
                error: 'Nothing has been recorded as coming back on this delivery. '
                    + 'Record the hand-back first; the signed form goes with it.',
                code: 'evidence.notReturned',
                status: order.status,
            });
            return;
        }

        /* The same check the delivery makes, and for the same reason: a row
           that claims a photograph which never finished uploading is worse
           than one that claims none. */
        const found = await client.execute({
            sql: `SELECT id FROM files WHERE project_id = ? AND id = ? AND kind = ? AND status = 'stored'
                    AND (order_id IS NULL OR order_id = ?)`,
            args: [projectId, body.fileId, body.kind, Number(order.id)],
        });
        if (found.rows.length === 0) {
            res.status(400).json({
                error: 'That photograph has not finished uploading.',
                code: 'evidence.fileNotStored',
                details: [`fileId: ${body.fileId}`],
            });
            return;
        }

        /* A note, carrying the file. The lifecycle allows `note` from every
           status and for a courier, and it moves nothing -- which is the
           whole point: what happened at the door on Tuesday is not being
           restated because a better picture of it turned up on Wednesday.
           The event is what dates the new photograph, so the proof of
           delivery can say the form was photographed again at 16:40 rather
           than quietly showing a different picture than it did yesterday. */
        const what = body.kind === 'courier_form' ? 'the signed form'
            : body.kind === 'patient_id' ? 'the identification'
                : body.kind === 'stamped_receipt' ? 'the stamped receipt'
                    : body.kind === 'return_form' ? 'the signed return form'
                        /* "the signed sheet", and courier_form above is
                           "the signed form". Close enough to misread on
                           their own, which is why `after` below is load
                           bearing: one was added after the DELIVERY was
                           recorded and this one after the ATTEMPT. */
                        : body.kind === 'exception' ? 'the signed sheet'
                            : 'the doorstep photograph';
        /* ── THE UPLOAD THAT FINISHES THE DELIVERY ──────────────────────
         *
         * Asked for on 11 December 2026, and the shape of it was found in
         * the records: 82 failed stops between 1 November and 10 December
         * carried a signed courier form. A driver writes a stop off, the
         * patient rings the pharmacy back, the driver returns and hands the
         * medication over -- and photographs the form, because that is what
         * proves a delivery here. The stop stayed failed, so a delivery
         * that happened was recorded nowhere, and the proof document said
         * "not delivered" above a picture of a signed handover.
         *
         * `delivered` has been reachable from `failed` since 19 November,
         * added after working around its absence produced three deliveries
         * for one package. This is the other half of that: the transition
         * existed, and the moment a courier actually reaches for it -- the
         * photograph -- did not use it.
         *
         * ONLY WITH A NAME. Scope 1.2.8 wants the receiving personnel's
         * printed name, and a delivery recorded with nobody's name on it is
         * the synthesised-signature problem again in a new place: it would
         * look like proof and would not be. Without one the photograph is
         * filed as before and the response says the stop is still failed,
         * so the app can ask rather than guess.
         *
         * The ordinary rules are untouched. This goes through
         * recordOrderEvent like every other handover, so the lifecycle
         * decides whether the transition is legal and refuses it here
         * exactly as it would on the delivery screen. */
        const finishes = order.status === 'failed'
            && (body.kind === 'courier_form' || body.kind === 'doorstep')
            && body.signedName !== undefined;

        if (finishes) {
            try {
                await recordOrderEvent(client, {
                    projectId,
                    order,
                    actor: actorOf(req),
                    settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                    event: {
                        type: 'delivered', at,
                        fileId: body.fileId,
                        signedName: body.signedName!,
                        ...(body.lat !== undefined ? { lat: body.lat } : {}),
                        ...(body.lng !== undefined ? { lng: body.lng } : {}),
                        reason: 'Handed over on a return to the door, recorded with the signed form.',
                    },
                });
            } catch (err) {
                if (refuseTransition(err, res, order)) return;
                throw err;
            }
        } else {
            await recordOrderEvent(client, {
                projectId,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                timezone: req.project!.timezone,
                event: {
                    type: 'note', at,
                    fileId: body.fileId,
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    /* "the hand-back" for a return form, because "after the
                       delivery was recorded" would be describing the wrong
                       event on the one kind that is not about the door. */
                    reason: (() => {
                        const after = body.kind === 'return_form' ? 'the hand-back'
                            /* "after the delivery was recorded" on a stop where
                               there was no delivery is the document describing
                               the wrong event, same mistake the return form
                               made. */
                            : body.kind === 'exception' ? 'the attempt'
                                : 'the delivery';
                        const head = `A new photograph of ${what} was added after ${after} was recorded`;
                        return body.note === '' ? `${head}.` : `${head}: ${body.note}`;
                    })(),
                },
            });
        }

        /* Bound after the event, never before, exactly as the delivery does
           it: a file pointing at a delivery whose event was refused is a
           file nobody can explain. */
        await client.execute({
            sql: 'UPDATE files SET order_id = ? WHERE project_id = ? AND id = ?',
            args: [Number(order.id), projectId, body.fileId],
        });

        /* AND THE ONE IT REPLACES IS GONE.
         *
         * After the bind, so the arriving photograph is already in the table
         * when the newest of its kind is worked out. Before it, the newest
         * is the picture being replaced -- and the delete would take the
         * only one the delivery has. */
        const replaced = await removeReplaced(projectId, Number(order.id), body.kind);

        await req.audit('stop.evidence', 'order', String(order.id), {
            fileId: body.fileId, kind: body.kind, status: order.status,
            /* The counts, never the keys. A key names a project, a service
               date and an order number, and the trail is read by more people
               than the bucket is. Which photograph was KEPT is not recorded
               separately because it is `fileId`. */
            replaced: replaced.removed, leftInBucket: replaced.leftInBucket,
            /* `status` above is what it WAS. This is whether this upload
               moved it, which is the whole of the change and the thing an
               auditor would otherwise have to infer from two rows. */
            completedDelivery: finishes,
        });
        res.status(201).json({
            ...(await reload(projectId, Number(order.id))),
            fileId: body.fileId,
            kind: body.kind,
            /* How many earlier photographs of this kind this destroyed, and
               how many objects the bucket kept anyway. The driver's screen
               says nothing about either -- they asked to replace the form and
               it was replaced -- but a dispatcher reading a response, or a
               test, should not have to query to find out. */
            replaced: replaced.removed,
            ...(replaced.leftInBucket > 0 ? { leftInBucket: replaced.leftInBucket } : {}),
            /* WHETHER THE STOP IS STILL FAILED, AND WHY.
               The spread above already carries the new status, but a client
               that has just uploaded a signed form to a written-off stop is
               asking a yes-or-no question, and "read the status field and
               compare it with the one you sent" is how a screen ends up
               saying nothing at all. When the name was missing, this says
               so plainly enough for the app to ask for it. */
            completedDelivery: finishes,
            ...(order.status === 'failed' && !finishes
                && (body.kind === 'courier_form' || body.kind === 'doorstep')
                ? {
                    stillFailed: true,
                    note: 'The photograph was filed. This stop is still recorded as not '
                        + 'delivered: send signedName with the upload to record the handover.',
                }
                : {}),
        });
    }));

    /* ------------------------------------------------------------- dry run */

    router.post('/:id/attempt', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;
        const body = parse(Attempt, req.body, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;

        const projectId = req.project!.id;
        const packages = await packagesOf(projectId, Number(order.id));
        const known = new Set(packages.map((p) => p.id));
        const unknown = body.packages.filter((p) => !known.has(p.packageId)).map((p) => p.packageId);
        if (unknown.length > 0) {
            res.status(400).json({ error: 'Those packages are not on this order', details: unknown.map((id) => `packageId ${id}`) });
            return;
        }

        /* ADDENDUM 2 CLAUSE 5, WHERE THE PROJECT HAS ASKED FOR IT.
         *
         * A dry run is billed, so "did you actually try" is a question an
         * invoice has to answer. Both conditions are off by default: the
         * driver app does not send these fields yet, and refusing a courier
         * at a door because their build is a week old would be worse than the
         * gap it closes. */
        const dryRun = resolveSettings(req.project!.settings).dryRun;
        if (dryRun.requireContactEffort && body.contactEfforts.length === 0) {
            res.status(409).json({
                error: 'Record what you tried before this can go down as a dry run: a call, a text, '
                    + 'the buzzer, or a knock. The contract requires it before we can bill one.',
                code: 'attempt.noContactEffort',
                efforts: CONTACT_EFFORTS,
            });
            return;
        }
        if (dryRun.minimumWaitMinutes > 0
            && (body.waitedMinutes === undefined || body.waitedMinutes < dryRun.minimumWaitMinutes)) {
            res.status(409).json({
                error: `Wait at least ${dryRun.minimumWaitMinutes} minutes before recording a dry run, `
                    + 'and say how long you waited.',
                code: 'attempt.waitTooShort',
                minimumWaitMinutes: dryRun.minimumWaitMinutes,
            });
            return;
        }

        /* The same check the delivery makes, in the same words, because it
           is the same mistake being prevented: a courier can put any
           integer in this field, and a row claiming a photograph which
           never finished uploading is worse than one claiming none. */
        if (body.exceptionFileId !== undefined) {
            const found = await client.execute({
                sql: `SELECT id FROM files WHERE project_id = ? AND id = ? AND kind = 'exception' AND status = 'stored'
                        AND (order_id IS NULL OR order_id = ?)`,
                args: [projectId, body.exceptionFileId, Number(order.id)],
            });
            if (found.rows.length === 0) {
                res.status(400).json({
                    error: 'That photograph has not finished uploading.',
                    code: 'attempt.fileNotStored',
                    details: [`exceptionFileId: ${body.exceptionFileId}`],
                });
                return;
            }
        }

        const ids = body.packages.map((p) => p.packageId);
        let inferredArrival = false;
        try {
            inferredArrival = await ensureArrived(req, order, at, body.lat, body.lng);
            await recordOrderEvent(client, {
                projectId,
                order,
                actor: actorOf(req),
                settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                event: {
                    type: 'attempted', at,
                    /* ON THE EVENT, not only on the file row, exactly as a
                       doorstep delivery does it. custody_events is
                       append-only by trigger, so a photograph that is not
                       named when the row is written can never be named by
                       it -- and the chain of custody is what a dispute is
                       read out of. */
                    ...(body.exceptionFileId !== undefined ? { fileId: body.exceptionFileId } : {}),
                    /* The order-level reason is a summary; the per-package
                       codes below are what an invoice line is defended with.
                       BLANKS ARE DROPPED rather than joined: all of them
                       blank gives '', which is a dry run recorded on the tap
                       with its reason still to come, and ', , ' would be a
                       summary that reads like corrupt data. */
                    reason: body.packages.map((p) => p.reasonCode).filter((c) => c !== '').join(', '),
                    /* And what was tried before it, which is the other half
                       of defending that line under Addendum 2 clause 5. */
                    contactEfforts: body.contactEfforts,
                    ...(body.waitedMinutes !== undefined ? { waitedMinutes: body.waitedMinutes } : {}),
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    packageIds: ids,
                },
            });
        } catch (err) {
            if (refuseTransition(err, res, order)) return;
            throw err;
        }

        /* Bound to the order after the event, never before, the way every
           other photograph on this screen is: a file pointing at a stop
           whose event was refused is a file nobody can explain. Binding is
           also what makes it findable -- attemptPhoto looks photographs up
           by order id, and an unbound row would be stored, paid for and
           invisible. */
        let replaced = { removed: 0, leftInBucket: 0 };
        if (body.exceptionFileId !== undefined) {
            await client.execute({
                sql: 'UPDATE files SET order_id = ? WHERE project_id = ? AND id = ?',
                args: [Number(order.id), projectId, body.exceptionFileId],
            });
            /* After the bind, as everywhere else. See collapseAfterBind.
               A stop reaches 'failed' only from 'picked_up' (lifecycle.ts),
               so there is no second attempt on one order for this to eat:
               what it collapses here is a door photograph taken before the
               attempt was written off. */
            replaced = await collapseAfterBind(projectId, Number(order.id), [body.exceptionFileId]);
        }

        for (const p of body.packages) {
            await client.execute({
                sql: 'UPDATE packages SET failure_reason_code = ?, failure_note = ? WHERE project_id = ? AND order_id = ? AND id = ?',
                args: [p.reasonCode, p.note, projectId, Number(order.id), p.packageId],
            });
        }

        const after = await packagesOf(projectId, Number(order.id));
        const failed = after.filter((p) => p.outcome === 'failed');
        await req.audit('stop.attempted', 'order', String(order.id), {
            packages: ids.length,
            reasons: body.packages.map((p) => p.reasonCode),
            inferredArrival,
            /* Whether the billed line has a picture behind it. A flag, not
               the id: the audit trail says a photograph was taken, and the
               custody event says which one. */
            exceptionPhoto: body.exceptionFileId !== undefined,
            replaced: replaced.removed,
            leftInBucket: replaced.leftInBucket,
        });

        res.status(201).json({
            ...(await reload(projectId, Number(order.id))),
            inferredArrival,
            packages: after,
            ...(body.exceptionFileId !== undefined ? { photoFileId: body.exceptionFileId } : {}),
            replaced: replaced.removed,
            ...(replaced.leftInBucket > 0 ? { leftInBucket: replaced.leftInBucket } : {}),
            /* The billing consequence, said plainly: Addendum 1 charges the
               flat fee for each item, so this is what the stop costs. */
            dryRunItems: failed.reduce((n, p) => n + p.quantity, 0),
        });
    }));

    /* --------------------------------------- the details that follow it */

    /**
     * POST /api/projects/:pid/uh/orders/:id/proof
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE OUTCOME NO LONGER WAITS FOR THE PAPERWORK, SO THE PAPERWORK NEEDS
     * A DOOR OF ITS OWN.
     *
     * Until 16 December a delivery could not be recorded without the name
     * of whoever took it, and a dry run could not be recorded without a
     * reason code. Both gates were removed on the same day and for the same
     * reason the photograph went the day before: the medication crossed the
     * threshold, or it did not, at the moment the driver says so, and a
     * record that refuses to exist until a form is filled in is a record
     * that gets written later from memory or never.
     *
     * WHAT THAT COSTS IS REAL AND IS WRITTEN DOWN on the two rules in
     * lifecycle.ts. The short version: an unnamed handover is an anonymous
     * one, and a reasonless dry run is a billed line that appears under no
     * category in University Health's own failure report. This route is the
     * other half of the bargain -- the half that makes the blanks fillable
     * from the screen the driver is already looking at, a tap after the
     * outcome instead of a gate before it.
     *
     * BLANKS ONLY. See the schema. Refusing to overwrite is what keeps this
     * from becoming an unaudited edit route for finished deliveries.
     *
     * NOT AN OUTCOME. Both branches write a `note` on the custody chain and
     * neither moves the status: the delivery or the dry run was recorded
     * when the driver tapped, and a second `delivered` or `attempted` event
     * here would be the same work appearing twice in the one place that is
     * read out in a dispute.
     */
    router.post('/:id/proof', operate, wrap(async (req, res) => {
        const order = await orderOr404(req, res);
        if (!order) return;
        const body = parse(Proof, req.body, res);
        if (!body) return;
        const at = whenOr400(body, res, order);
        if (!at) return;

        const projectId = req.project!.id;
        const actor = actorOf(req);
        const filled: string[] = [];

        if (body.signedName !== undefined) {
            if (order.status !== 'delivered') {
                res.status(409).json({
                    error: 'This stop is not recorded as delivered, so there is nobody to name. '
                        + 'Record the handover first.',
                    code: 'proof.notDelivered',
                    status: order.status,
                });
                return;
            }
            /* ALREADY NAMED IS REFUSED, NOT MERGED. A form submitted twice
               must not look like somebody correcting the record. */
            if (String(order.received_by ?? '').trim() !== '') {
                res.status(409).json({
                    error: `This delivery is already recorded as received by ${order.received_by}.`,
                    code: 'proof.alreadyNamed',
                    signedName: String(order.received_by),
                });
                return;
            }

            /* ── THE MEDICARE CHECK, MOVED RATHER THAN DROPPED.
             *
             * Word for word and code for code the one in /deliver above,
             * which now skips when no name was sent. This is where the name
             * arrives, so this is where it has to be asked. Keeping the two
             * in step is a standing cost of recording the handover before
             * the name; it is cheaper than the hole leaving it out would
             * open, which is that every Medicare stop could be signed for
             * by anybody simply by taking the later door. */
            const handling = presentHandling(order);
            if (handling.signatureRequired
                && handling.signatureRule === 'patient_only'
                && !matchesName(body.signedName, order.recipient_name)
                && !isNamedSigner(handling, body.signedName)) {
                res.status(400).json({
                    error: `This delivery is Medicare: only ${order.recipient_name} may sign for it. `
                        + `${body.signedName} is not the patient and is not named by the pharmacy. `
                        + 'Say why on the delivery, or take it back.',
                    code: 'deliver.notThePatient',
                    patient: order.recipient_name,
                    signedName: body.signedName,
                });
                return;
            }

            await client.execute({
                sql: 'UPDATE orders SET received_by = ? WHERE project_id = ? AND id = ?',
                args: [body.signedName, projectId, Number(order.id)],
            });
            /* ON THE CHAIN WITH ITS OWN TIME, which is the honest record:
               the handover was at 09:58 and the name was given at 10:05.
               custody_events is append-only, so the delivery row cannot be
               reopened to carry it, and that is a feature here rather than
               a limitation.

               `signedName` is deliberately NOT set on this event: pod.ts
               renders a chain entry carrying one as "signed <name>", and
               this is a name being typed, not a signature being given. */
            await recordOrderEvent(client, {
                projectId,
                order,
                actor,
                settings: resolveSettings(req.project!.settings),
                timezone: req.project!.timezone,
                event: {
                    type: 'note', at,
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    reason: body.note === ''
                        ? `Received by ${body.signedName}, recorded after the handover.`
                        : `Received by ${body.signedName}, recorded after the handover: ${body.note}`,
                },
            });
            filled.push('signedName');
        }

        if (body.packages !== undefined && body.packages.length > 0) {
            if (order.status !== 'failed') {
                res.status(409).json({
                    error: 'This stop is not recorded as a dry run, so there is no reason to give.',
                    code: 'proof.notFailed',
                    status: order.status,
                });
                return;
            }

            /* The same ownership check the dry run itself makes, in the same
               words: without it any integer names a package. */
            const existing = await client.execute({
                sql: 'SELECT id, failure_reason_code FROM packages WHERE project_id = ? AND order_id = ?',
                args: [projectId, Number(order.id)],
            });
            const codeOf = new Map(existing.rows.map(
                (r) => [Number(r['id']), String(r['failure_reason_code'] ?? '')],
            ));
            const unknown = body.packages.filter((p) => !codeOf.has(p.packageId)).map((p) => p.packageId);
            if (unknown.length > 0) {
                res.status(400).json({
                    error: 'Those packages are not on this order',
                    details: unknown.map((id) => `packageId ${id}`),
                });
                return;
            }
            const taken = body.packages.filter((p) => codeOf.get(p.packageId) !== '');
            if (taken.length > 0) {
                res.status(409).json({
                    error: 'A reason has already been recorded for '
                        + (taken.length === 1 ? 'that item.' : 'those items.'),
                    code: 'proof.alreadyGiven',
                    details: taken.map((p) => `packageId ${p.packageId}: ${codeOf.get(p.packageId)}`),
                });
                return;
            }

            for (const p of body.packages) {
                await client.execute({
                    sql: 'UPDATE packages SET failure_reason_code = ?, failure_note = ? WHERE project_id = ? AND order_id = ? AND id = ?',
                    args: [p.reasonCode, p.note, projectId, Number(order.id), p.packageId],
                });
            }
            /* AND THE ORDER-LEVEL SUMMARY, rebuilt from every package rather
               than from the ones in this request: the stop may have been
               recorded with some reasons and not others, and a summary made
               only of what arrived now would drop the rest. */
            const after = await client.execute({
                sql: `SELECT failure_reason_code FROM packages
                       WHERE project_id = ? AND order_id = ? AND failure_reason_code <> '' ORDER BY id`,
                args: [projectId, Number(order.id)],
            });
            const summary = after.rows.map((r) => String(r['failure_reason_code'])).join(', ').slice(0, 300);
            await client.execute({
                sql: 'UPDATE orders SET failure_reason = ? WHERE project_id = ? AND id = ?',
                args: [summary, projectId, Number(order.id)],
            });
            await recordOrderEvent(client, {
                projectId,
                order,
                actor,
                settings: resolveSettings(req.project!.settings),
                timezone: req.project!.timezone,
                event: {
                    type: 'note', at,
                    ...(body.lat !== undefined ? { lat: body.lat } : {}),
                    ...(body.lng !== undefined ? { lng: body.lng } : {}),
                    packageIds: body.packages.map((p) => p.packageId),
                    reason: body.note === ''
                        ? `Reason for the dry run, recorded after it: ${body.packages.map((p) => p.reasonCode).join(', ')}`
                        : `Reason for the dry run, recorded after it: ${body.packages.map((p) => p.reasonCode).join(', ')} — ${body.note}`,
                },
            });
            filled.push('packages');
        }

        /* ── THE PICTURES, LAST.
         *
         * After the name and the reasons, so a request that is refused for
         * either leaves no file bound to the stop: a photograph attached to
         * a correction that did not happen is a file nobody can explain.
         * The same ordering argument /evidence makes about binding after
         * the event.
         *
         * Every id is checked the way /deliver checks its own -- exists,
         * this project, this order or unbound, finished uploading -- because
         * without it any integer makes the row claim a photograph that is
         * not there. */
        const bound: number[] = [];
        for (const [field, fileId, kind] of [
            ['courierFormFileId', body.courierFormFileId, 'courier_form'],
            ['patientIdFileId', body.patientIdFileId, 'patient_id'],
            ['stampedReceiptFileId', body.stampedReceiptFileId, 'stamped_receipt'],
            ['exceptionFileId', body.exceptionFileId, 'exception'],
        ] as const) {
            if (fileId === undefined) continue;
            const found = await client.execute({
                sql: `SELECT id FROM files WHERE project_id = ? AND id = ? AND kind = ? AND status = 'stored'
                        AND (order_id IS NULL OR order_id = ?)`,
                args: [projectId, fileId, kind, Number(order.id)],
            });
            if (found.rows.length === 0) {
                res.status(400).json({
                    error: 'That photograph has not finished uploading.',
                    code: 'proof.fileNotStored',
                    details: [`${field}: ${fileId}`],
                });
                return;
            }
            bound.push(fileId);
        }
        let replaced = { removed: 0, leftInBucket: 0 };
        if (bound.length > 0) {
            for (const fileId of bound) {
                await client.execute({
                    sql: 'UPDATE files SET order_id = ? WHERE project_id = ? AND id = ?',
                    args: [Number(order.id), projectId, fileId],
                });
            }
            replaced = await collapseAfterBind(projectId, Number(order.id), bound);
            /* A photograph arriving on its own still has to show on the
               chain: the file table is not what a dispute is read out of.
               Skipped when a branch above already wrote a note, so one form
               does not produce three entries for one submission. */
            if (filled.length === 0) {
                await recordOrderEvent(client, {
                    projectId,
                    order,
                    actor,
                    settings: resolveSettings(req.project!.settings),
                    timezone: req.project!.timezone,
                    event: {
                        type: 'note', at,
                        fileId: bound[0]!,
                        ...(body.lat !== undefined ? { lat: body.lat } : {}),
                        ...(body.lng !== undefined ? { lng: body.lng } : {}),
                        reason: body.note === ''
                            ? `${bound.length === 1 ? 'A photograph was' : `${bound.length} photographs were`} added after the outcome was recorded.`
                            : `Added after the outcome was recorded: ${body.note}`,
                    },
                });
            }
            filled.push('photos');
        }

        await req.audit('stop.proof', 'order', String(order.id), {
            filled,
            photos: bound.length,
            replaced: replaced.removed,
            leftInBucket: replaced.leftInBucket,
            status: order.status,
            packages: body.packages?.length ?? 0,
            /* The fact that a name was recorded, never the name: this trail
               is read by more people than the delivery is. */
            namedReceiver: body.signedName !== undefined,
        });

        res.status(201).json({
            ...(await reload(projectId, Number(order.id))),
            filled,
            replaced: replaced.removed,
            ...(replaced.leftInBucket > 0 ? { leftInBucket: replaced.leftInBucket } : {}),
        });
    }));

    /* ------------------------------------- the ones already lying about */

    /**
     * POST /api/projects/:pid/uh/orders/replaced-photos/purge
     *
     * ─────────────────────────────────────────────────────────────────────
     * THE RULE ABOVE ONLY GOVERNS REPLACEMENTS MADE FROM NOW ON.
     *
     * Every amendment taken before 7 December 2026 left its old photograph
     * bound, so the deliveries that prompted the report still hold two --
     * and the fix is invisible on exactly the delivery somebody looks at to
     * check it. This finds them and applies the same rule retrospectively.
     *
     * IT IS THE SAME RULE, not a second one. It groups the stored files by
     * delivery and kind, and for each group with more than one it calls
     * removeReplaced -- the function the live route calls. Two definitions
     * of "which photograph is the delivery's" is how the documents and the
     * file list came apart in the first place.
     *
     * A DRY RUN UNLESS `apply` IS TRUE, because this destroys objects in a
     * bucket and the count is the thing worth reading first. The dry run
     * says how many deliveries, how many photographs would go, and which
     * kinds -- and names deliveries by id, never by key: a key carries a
     * project, a date and an order number.
     *
     * ADMINISTRATORS ONLY. Repairing a fortnight of records is not part of
     * carrying a load, which is every other route in this file.
     */
    router.post('/replaced-photos/purge', requireProjectRole('admin'), wrap(async (req, res) => {
        const apply = (req.body as { apply?: unknown } | undefined)?.apply === true;
        const projectId = req.project!.id;
        const marks = EvidenceKinds.map(() => '?').join(',');

        const groups = await client.execute({
            /* GROUPED THE WAY removeReplaced REPLACES. The door paperwork
               collapses to one bucket here too: counting it per kind would
               report a delivery holding an attempt sheet and a signed form
               as two tidy groups of one, and the purge would walk past the
               pair it exists to collapse. */
            sql: `SELECT order_id AS o,
                         CASE WHEN kind IN ('courier_form','doorstep','exception')
                              THEN 'door_paperwork' ELSE kind END AS k,
                         COUNT(*) AS n
                    FROM files
                   WHERE project_id = ? AND order_id IS NOT NULL AND status = 'stored'
                     AND kind IN (${marks})
                   GROUP BY o, k
                  HAVING COUNT(*) > 1
                   ORDER BY o, k`,
            args: [projectId, ...EvidenceKinds],
        });

        const found = groups.rows.map((r) => ({
            orderId: Number(r['o']),
            kind: String(r['k']),
            /* What would go: everything in the group but the newest. */
            extra: Number(r['n']) - 1,
        }));
        const extra = found.reduce((n, g) => n + g.extra, 0);

        /* COUNTED BY THE KIND THAT WOULD ACTUALLY GO, not by the group.
           Grouping is how the purge decides what supersedes what;
           'door_paperwork' is a label invented for that decision and is not
           a kind anybody stores. Reporting it here would tell an
           administrator a word the files table has never heard, and break
           every reader asking byKind.courier_form -- which is exactly what
           it did the first time this was written. So the collapse groups,
           and the report names names. */
        /* ── ONE PASS, NOT ONE PASS PER ROW ───────────────────────────────
         *
         * This was written as a correlated subquery -- for each file, the
         * newest of its group on its delivery -- and it was correct and it
         * was unusable. Measured on 22,857 files across 20,000 deliveries,
         * which is this contract inside a few months:
         *
         *     correlated subquery     204,156 ms
         *     window function             106 ms
         *
         * Three and a half minutes against a local file. Against Turso,
         * over the network, behind Cloudflare, it does not return at all:
         * the purge answered HTTP 500 on production on 14 December and the
         * dry run could not be read. A dispatcher cannot tell a query that
         * never finishes from a feature that is broken, and neither could
         * anybody here.
         *
         * MAX(id) OVER (PARTITION BY delivery, group) is the same question
         * asked once per row instead of once per row per row. Checked
         * against the old form on 40 random datasets -- several duplicates
         * to a group, kinds that must not collapse together, pending rows
         * and a second project mixed in -- and they agree exactly. */
        const removing = await client.execute({
            sql: `SELECT kind AS k, COUNT(*) AS n
                    FROM (SELECT f.kind AS kind, f.id AS id,
                                 MAX(f.id) OVER (
                                     PARTITION BY f.order_id,
                                                  CASE WHEN f.kind IN ('courier_form','doorstep','exception')
                                                       THEN 'door_paperwork' ELSE f.kind END
                                 ) AS newest
                            FROM files f
                           WHERE f.project_id = ? AND f.order_id IS NOT NULL AND f.status = 'stored'
                             AND f.kind IN (${marks}))
                   WHERE id < newest
                   GROUP BY kind`,
            args: [projectId, ...EvidenceKinds],
        });
        const byKind: Record<string, number> = {};
        for (const r of removing.rows) byKind[String(r['k'])] = Number(r['n']);

        if (!apply) {
            await req.audit('stop.replacedPhotos.count', 'project', String(projectId), {
                deliveries: found.length, photographs: extra,
            });
            res.json({
                apply: false,
                deliveries: found.length,
                photographs: extra,
                byKind,
                /* Enough to go and look at a few, and no more. The whole
                   list of ids on a fortnight of deliveries is a thing that
                   ends up pasted somewhere. */
                sample: found.slice(0, 25),
                storage: storage.available,
                note: storage.available
                    ? 'Nothing was destroyed. Send { "apply": true } to apply.'
                    : 'Nothing was destroyed. There is no bucket configured, so an apply '
                        + 'would remove the rows and leave the objects in S3 to be found by '
                        + 'key prefix.',
            });
            return;
        }

        let removed = 0;
        let leftInBucket = 0;
        for (const g of found) {
            /* Any member names the group; 'door_paperwork' is a label, not
               a kind, so it is translated back to one before the call. */
            const r = await removeReplaced(
                projectId, g.orderId,
                g.kind === 'door_paperwork' ? DOOR_PAPERWORK[0] : g.kind,
            );
            removed += r.removed;
            leftInBucket += r.leftInBucket;
        }

        await req.audit('stop.replacedPhotos.purge', 'project', String(projectId), {
            deliveries: found.length, photographs: extra, removed, leftInBucket,
        });
        res.json({ apply: true, deliveries: found.length, photographs: extra, byKind, removed, leftInBucket });
    }));

    return router;
}
