/* Per-project operating settings.
 *
 * A project is one courier contract, and a contract's operating parameters
 * (how long a delivery has, when the clock starts, what counts as after
 * hours) are configuration, not code. They live in the projects.settings JSON
 * column; this module gives them a shape, defaults, validation, and one place
 * that turns them into a due time.
 *
 * The defaults are the University Health answers from Addendum 1, quoted in
 * the comments below, because UH is the only contract on the platform with a
 * written service level. TVHS carries them inertly: nothing reads the sla
 * section for tvhs yet.
 *
 * Nothing here is stored until someone changes it. GET returns the resolved
 * settings alongside the defaults so a screen can show which values are the
 * contract default and which a person overrode.
 */

import { z } from 'zod';
import {
    validateTemplate, STAGES, STAGE_NAMES, type Stage,
} from '../notify/sms-template';

export type ClockStart = 'receipt' | 'pickup';
export type ServiceType = 'scheduled' | 'stat' | 'adhoc';

export interface SlaSettings {
    /**
     * Which event starts the scheduled-delivery clock.
     *
     * Addendum 1 answers this twice and identically: "item(s) must be
     * delivered to the designated location within two (2) hours of the
     * courier receiving the delivery request". So the default is receipt,
     * not pickup. The setting exists because a tranched release schedule
     * agreed with UH later would move it, not because the contract is
     * unclear. See docs/dispatch-strategy-reference.md: this is the
     * difference between a ten-courier day and an eighteen-courier day.
     */
    clockStart: ClockStart;
    /** Scheduled: two hours. Addendum 1, "2-hour delivery window". */
    scheduledMinutes: number;
    /**
     * STAT overall: two hours. Addendum 1, answering the vendor question
     * about 2 hours versus 1 hour: "The two (2) hours refers to the maximum
     * overall delivery time for this service type."
     */
    statMinutes: number;
    /**
     * STAT inner clock: one hour from pickup. Same answer: "Within that
     * timeframe, there is an expectation that delivery of the item is
     * completed within one (1) hour of pickup." Both clocks bind.
     */
    statFromPickupMinutes: number;
    /** Ad hoc: four hours. Scope 1.2.5. */
    adhocMinutes: number;
}

export interface BusinessHoursSettings {
    /** 24-hour HH:MM in the project timezone. Scope 1.2.3: 8am to 8pm. */
    start: string;
    end: string;
    /** Days served, 0 = Sunday. UH runs weekends (227 weekend stops), so all seven. */
    days: number[];
}

export interface DayStartSettings {
    /**
     * Whether anybody is told when a day never started.
     *
     * ON BY DEFAULT for the same reason as the check-in watch: the thing it
     * catches is an absence, and an absence announces itself to nobody. A
     * morning where no list arrived and no run was built looks exactly like
     * a quiet morning, right up until the afternoon.
     *
     * There is no time of its own here. The deadline is listRelease.latest,
     * because that IS the moment the lists were supposed to have arrived by
     * -- a second number to keep in step with the first would eventually
     * disagree with it.
     */
    watch: boolean;
}

export interface CheckInSettings {
    /**
     * The time by which every courier with work today is expected to have
     * gone on shift, and after which somebody is told that they have not.
     *
     * "Ensure every driver checks in on the App at 10AM" is the site
     * manager's job (Izy Business, 26 October 2026). It is here rather than
     * as a constant because it is an operating parameter of the contract,
     * the same kind of thing as when the pharmacies hand over the list --
     * and because a depot that starts at eight should not have to edit
     * TypeScript to say so.
     */
    deadline: string;
    /**
     * Whether anybody is told at all.
     *
     * ON BY DEFAULT, deliberately. A watch nobody switched on is a watch
     * that is not watching, and the failure it exists to catch -- a driver
     * who simply does not appear -- is silent by nature: no error, no
     * refusal, just a van that is not moving and deliveries whose deadlines
     * are running. Off is for a project that does not work this way.
     */
    watch: boolean;
}

export interface ListReleaseSettings {
    /**
     * When the pharmacies hand over the day's list. Addendum 1: "the daily
     * schedule and list of deliveries are compiled by each Pharmacy and
     * communicated to the courier each day ... This is typically provided
     * between 12:00-2:00pm." Per-site overrides arrive with ticket 1.5.
     */
    earliest: string;
    latest: string;
    /**
     * Whether a pharmacy may send its list through the portal itself.
     *
     * OFF BY DEFAULT, and that is the whole point of it being a setting. The
     * upload exists and works; whether University Health want to use it
     * instead of emailing a spreadsheet is their decision and it has been put
     * to them and not yet answered. Shipping it switched on would be
     * answering for them, and a pharmacist who found the page, used it, and
     * then heard the contract had settled on email would have sent us a list
     * nobody was expecting to receive that way.
     *
     * It gates the SERVER, not only the link. A setting that merely hid a
     * button would be a decoration: the endpoint is what somebody finds.
     * Dispatch is unaffected either way, because dispatch importing a list is
     * how this contract runs today.
     */
    allowPortalUpload: boolean;
}

/**
 * What a courier is paid for a completed delivery.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ZERO MEANS "NOBODY HAS SAID YET", NOT "NOTHING".
 *
 * Every rate defaults to 0 and a rate of 0 is reported as unset rather than
 * as a figure. That distinction is the whole safety of this section: a screen
 * that renders $0.00 beside a driver's 241 deliveries looks like an answer,
 * and somebody will either believe it or quote it. Unset looks like what it
 * is, which is a question for whoever sets the rates.
 *
 * PER COMPLETED DELIVERY, by service level. A failed attempt pays nothing
 * here, which is a decision rather than an oversight: a courier who drove to
 * a door and found nobody in has done real work, and whether that is paid is
 * a question nobody has answered. The counts of failed and attempted stops
 * are reported beside the paid ones so that the question is visible rather
 * than buried.
 *
 * IT IS NOT THE CLIENT RATE CARD. What University Health are billed lives in
 * the zone schedule and is a different number for a different reason. Keeping
 * them apart means the two can be compared; merging them would mean a change
 * to one silently moved the other.
 */
export interface DriverPaySettings {
    /**
     * What a rate is keyed on, and therefore what the pay breakdown shows.
     *
     * TWO BASES BECAUSE THE CONTRACT AND THE OFFER LETTER DISAGREED.
     *
     * This started as rates by service level, which is how the client rate
     * card is shaped. The courier offer letter pays by zone instead -- one
     * rate for zone 1, another for zone 2 -- and the mile bands printed
     * beside those zones are a description of them, not the key: Addendum 2
     * clause 2 prices by DESTINATION ZIP, so a delivery twelve miles out can
     * sit in zone 1 and an eight-mile one in zone 2.
     *
     * So a project says which it pays on rather than the two quietly
     * producing different numbers for the same day. It defaults to
     * serviceType, which is what every existing project already means, and
     * switching it is a deliberate act with a different rate card behind it.
     */
    basis: 'serviceType' | 'zone';
    /** Minor units, as cents, so no money is held as a float. */
    perDeliveryCents: { scheduled: number; stat: number; adhoc: number };
    /**
     * Cents per completed delivery by the destination's zone, used when
     * `basis` is 'zone'. Zones 4 and 5 are separate numbers on purpose: the
     * offer letter prints them as a range, and a range is not a rate.
     */
    perZoneCents: { 1: number; 2: number; 3: number; 4: number; 5: number };
    /**
     * Cents per completed delivery to a destination whose ZIP is on NO zone,
     * used when `basis` is 'zone'. Zero is unset, as everywhere else here.
     *
     * ─────────────────────────────────────────────────────────────────
     * IT IS A RATE, NOT A FALLBACK, AND THE DIFFERENCE MATTERS.
     *
     * driver-pay.ts refuses to resolve an unzoned stop to nought, because
     * paying a driver nothing for a delivery they made is the wrong answer
     * to an incomplete table. That refusal stands: zero here still means no
     * pay is shown. What this adds is the ability to say a real number --
     * out-of-area work is further and the owner may price it higher than
     * any band.
     *
     * WHAT IT CANNOT TELL APART. A ZIP is unzoned for two quite different
     * reasons: the stop really was outside the contracted area, or the ZIP
     * is simply missing from zone_zips. This pays both the same, and once
     * it pays, nobody notices the second kind any more. So the breakdown
     * keeps its own "No zone" line whatever this is set to, and the driver
     * record says how many stops were paid on it: a gap that is being paid
     * over has to stay visible or it is never closed.
     */
    outOfZoneCents: number;
    /**
     * A flat amount a driver earns for FINISHING a day's assigned work,
     * on top of the per-delivery rate. Cents. Zero is off.
     *
     * ─────────────────────────────────────────────────────────────────
     * WHY IT DEFAULTS TO OFF, AND WHY THAT IS NOT TIMIDITY.
     *
     * Turning this on changes what the drivers record says is owed. If it
     * applied the moment the code shipped it would rewrite the figures for
     * days already worked and, in some cases, already paid -- on the one
     * screen in this system somebody disburses from. So the amount is a
     * number an administrator sets, and until they do, every total is
     * exactly what it was.
     */
    completionBonusCents: number;
    /**
     * The first service date the bonus applies to, or null for every day in
     * whatever range is being read.
     *
     * SEPARATE FROM THE AMOUNT because they answer different questions.
     * "How much" is a rate; "from when" is a decision about the past. A
     * single field would make setting the rate retroactive by default,
     * which is the expensive way round to be wrong.
     */
    completionBonusFrom: string | null;
    /**
     * The LAST service date the bonus applies to, inclusive, or null for no
     * end at all.
     *
     * WHY ENDING IT NEEDED ITS OWN FIELD RATHER THAN `--bonus 0`.
     *
     * The bonus is recomputed from the live rate card every time anybody
     * asks what a day is worth; nothing stores what was awarded. So setting
     * the amount to zero does not stop the bonus, it ABOLISHES it -- the
     * figures for every day already worked drop by $150 each, including the
     * days sitting in a disbursement somebody has already told a driver
     * about. The first time that is noticed is on a payslip, by the person
     * it is short to.
     *
     * `completionBonusFrom` exists because starting a bonus must not reach
     * backwards. This is the same argument running the other way: stopping
     * one must not reach backwards either. The pair bracket the window the
     * bonus was really live for, so the past stays answerable after the
     * arrangement ends -- which is the whole reason the records exist.
     *
     * Removed from 16 November 2026, the Monday it was withdrawn, so the
     * last day it is earned is the 15th. Per-delivery pay is untouched.
     */
    completionBonusUntil: string | null;
    /** Shown beside the figures so a reader knows what the number is. */
    currency: string;
}

/**
 * WHAT AN INVOICE SAYS ABOUT ITSELF, beyond the money.
 *
 * The references a hospital's accounts payable quote back at us -- the
 * purchase order, the contract, the RFP -- and who the document is
 * addressed to. They are not pricing and they are not ours to invent: UH
 * issue the PO and the contract number, and an invoice carrying the wrong
 * one is an invoice that sits in somebody's queue unpaid.
 *
 * HELD IN SETTINGS RATHER THAN IN SOURCE, DELIBERATELY. This repository is
 * public. A customer's purchase order number, contract number and accounts
 * payable mailbox are theirs, not ours to publish, and the defaults below
 * are therefore EMPTY. The invoice omits a block it has no values for
 * rather than printing a placeholder that looks like a real reference.
 *
 * `remitTo` and `letterhead` are our own published details and do default,
 * because an invoice with no sender on it is useless and those are already
 * on our website.
 */
export interface BillingSection {
    /** "University Health". Empty means the BILL TO block is left off. */
    billToName: string;
    /** Attention line, street, city, and a mailbox. One line each. */
    billToLines: string[];
    /** UH's own references. Empty ones are simply not printed. */
    contractNo: string;
    poNo: string;
    rfp: string;
    /** Payment terms as agreed, e.g. "Per contract". Free text: this is
     *  printed, not parsed. */
    terms: string;
    /** Printed beside the zero tax line, which is itself always shown: a
     *  reader has to see that the exemption was applied on purpose. */
    taxNote: string;
    /** Us, under FROM / REMIT TO. */
    remitToName: string;
    remitToLines: string[];
    /** The right-aligned block at the top of every page. */
    letterhead: string[];
}

export interface PricingSection {
    /** 24-hour HH:MM in the project timezone. */
    afterHoursStart: string;
    afterHoursEnd: string;
    /** true: the dry-run flat fee replaces the zone rate. false: it is added. */
    dryRunReplacesBase: boolean;
    /**
     * MUST THE REQUEST HAVE BEEN AFTER HOURS TOO, OR ONLY THE DELIVERY?
     *
     * Addendum 1: "any pickup or delivery service REQUESTED AND PERFORMED
     * outside of normal business hours". Two conditions, joined by `and`.
     *
     * This was read as `performed` alone until 17 November 2026, on the
     * grounds that performed is what a courier can be held to. What that
     * missed is what it does to a scheduled round. A list arrives at the
     * counter in the morning, is requested in business hours, and is given
     * a due time that can itself fall after 8 p.m.; a van still out at half
     * past eight then put $18 on every remaining stop. On the November 2-14
     * invoice that was 3,312 scheduled deliveries' worth of exposure and
     * some $11,000 -- charged to a hospital because our own round ran long,
     * on work they asked for at lunchtime.
     *
     * true  (default) BOTH instants must be outside business hours. In
     *       practice that is the night call-out the surcharge describes:
     *       University Health ring, and a driver goes out.
     * false the performed instant alone, the older reading. Set it only if
     *       University Health confirm that reading in writing.
     *
     * The narrow reading is the default for the same reason the morning
     * boundary is 7 a.m. rather than 8: where the contract is open, we take
     * the side that cannot over-bill them. Doing that for the window and not
     * for the trigger is how the two drifted apart in the first place.
     */
    afterHoursRequiresRequest: boolean;
    /**
     * WHAT DECIDES WHICH ZONE A DELIVERY IS BILLED AT.
     *
     * 'zip'       University Health's published ZIP list (Bid Table
     *             BT-89AO), read off the DESTINATION ZIP alone. The same
     *             ZIP is the same zone whichever pharmacy sent the driver.
     *             This is what Addendum 2 clause 2 prices by and it is the
     *             default; nothing changes until somebody sets the other.
     *
     * 'distance'  Road miles from the DISPATCHING PHARMACY, banded exactly
     *             as the contractor offer letter bands driver pay --
     *             0-10, 11-25, 26-50, 51+ -- against the BAFO rate card.
     *             Requested by Izy Global Management so that what we bill
     *             and what we pay rest on one measure.
     *
     * THREE THINGS A READER SHOULD KNOW BEFORE SETTING 'distance'.
     *
     * It needs an amended addendum. Clause 2 prices by destination ZIP and
     * clause 3 bars ZIP-specific pricing inside zones 1 to 3. This setting
     * changes what we compute; it cannot change what we are entitled to
     * charge, and billing UH on a basis they have not agreed is a dispute
     * rather than a rate change.
     *
     * It bills LESS. Measured over 1 to 15 November 2026 against 3,324
     * deliveries: $47,461.50 on the ZIP table, $44,503.00 on the pay bands.
     * About six per cent, or roughly $62,000 a year.
     *
     * It makes the invoice depend on our own routing. A distance is measured
     * from the counter that dispatched, so the same address billed from two
     * pharmacies lands in two zones. Over that fortnight 32 ZIPs covering
     * 1,632 deliveries would have moved zone depending on which counter sent
     * the driver. That is the first objection University Health will raise.
     *
     * See scripts/billing-zone-basis.mjs, which measures all three.
     */
    zoneBasis: 'zip' | 'distance';
}

export interface DispatchSettings {
    /** The number a courier's "call dispatch" button dials. Digits and the
     *  usual punctuation; it is put in a tel: link, nothing more. */
    phone: string;
    /** What the courier app calls them: "Izy dispatch". */
    name: string;
    /**
     * Whether the unclaimed-work sweep may hand deliveries out by itself.
     *
     * FALSE MEANS A HUMAN CHOOSES THE DRIVER, EVERY TIME. The sweep still
     * runs, still works out which deliveries are near their deadline with
     * nobody on them, and still reports it -- it simply assigns nothing and
     * raises nothing. Dispatch assigns from the board.
     *
     * Turned off for University Health on 2 November 2026. The sweep picks
     * "on shift and least loaded", and anybody with a courier membership can
     * go on shift, so on a contract with thirty-nine accounts and no roster
     * gate it handed work to whoever had tapped the button -- including the
     * eight who are not on the confirmed list. The rule was reasonable and
     * the input to it was not.
     *
     * NOT the same as SWEEP_INTERVAL_SECONDS, and that distinction is the
     * point of having this at all: that environment variable is the timer
     * for the whole tick, which also drains queued notification email and
     * sends patient texts. Switching it off to stop the assigning would stop
     * those too, silently, and nothing on the health endpoint would say that
     * is why the mail stopped moving.
     */
    autoAssign: boolean;
}

export interface ReturnSettings {
    /**
     * Where undelivered packages go when the origin pharmacy is shut.
     *
     * Scope 1.2.9 sends them back to the pharmacy of origin, or to the
     * Discharge Pharmacy after hours, because that is the one that is open.
     * A site code rather than an id so it survives a reseed, and a setting
     * rather than a constant so ops can repoint it without a deploy.
     */
    afterHoursSiteCode: string;
}

/**
 * Who receives the daily performance report, and whether it goes at all.
 *
 * University Health, 29 September 2026: "Request to provide everyday
 * initially for the previous 24 hours data, then less frequent." So the
 * cadence is expected to change, and it is a setting rather than a constant.
 *
 * EMPTY RECIPIENTS MEANS NOTHING IS SENT, which is the right default: a
 * system that starts emailing a hospital the moment it is deployed, to
 * addresses nobody chose, is worse than one that waits to be told.
 */
export interface ReportingSettings {
    /** Addresses the daily report goes to. Empty disables the send. */
    dailyRecipients: string[];
    /** Days of the week it goes out, 0 = Sunday. Daily to begin with; this
     *  is the knob for "then less frequent". */
    days: number[];
}

/**
 * The morning text to a patient, and the wording of it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THE WORDING IS A SETTING AND NOT A CONSTANT.
 *
 * University Health asked to edit it. That is reasonable: it is their
 * patients receiving it, and the sentence that reads well to a pharmacy is
 * not always the one that reads well to the person holding the phone.
 *
 * IT IS STILL NOT FREE TEXT. The template is validated on the way in, against
 * the same minimum-necessary rule the code constant was checked against at
 * import. An editable field that could carry a medication name would undo the
 * whole reason this message is nearly empty, so the validator refuses:
 *
 *   - anything the forbidden-word check rejects, rendered, not as source
 *   - placeholders that are not on the list, which would send literally
 *   - characters outside GSM-7, which silently halve what fits in a segment
 *   - a template with no opt-out sentence in it
 *
 * The rendered body is stored on each queued row, so editing this changes
 * what is sent next, never what somebody was already told.
 */
export interface PatientSmsStage {
    /** Off means no row is ever written, so nothing can be sent by accident. */
    enabled: boolean;
    template: string;
}

export interface PatientSmsSettings {
    /* ─────────────────────────────────────────────────────────────────────
     * ONE SWITCH THAT STOPS EVERYTHING, AND IT STARTS ON.
     *
     * Every message costs a Twilio segment. Between proving the 10DLC
     * campaign works and the pharmacy team agreeing the wording, there is a
     * window where the system is entirely capable of texting several hundred
     * patients a day with a sentence nobody has signed off.
     *
     * Paused by default for the same reason the doorstep setting refuses by
     * default: a project nobody has configured is a project whose contract
     * nobody has read, and the failure of texting too early is a message in a
     * patient's hand that cannot be taken back.
     *
     * Nothing is queued while it is true, and anything already queued is left
     * alone rather than sent. Turning it on is a deliberate act, audited like
     * every other setting. */
    paused: boolean;
    /**
     * Whether dispatch may answer a patient from the replies screen.
     *
     * ─────────────────────────────────────────────────────────────────
     * SEPARATE FROM `paused`, AND THAT SEPARATION IS THE POINT.
     *
     * The two switches turn off different things and the useful state is
     * one of each. On 6 December 2026 the 10DLC campaign was refusing 97%
     * of outbound traffic and the right response was to stop the automatic
     * several-hundred-a-day while still answering the fifteen people who
     * had written in. A single switch cannot express that.
     *
     * OFF BY DEFAULT, like everything else that can reach a patient. The
     * wording is fixed and minimal (see CANNED in modules/uh/
     * patient-replies.ts) so this is not a decision about what will be
     * said, only about whether anybody may say it.
     */
    replies: boolean;
    /** One per point in the delivery. See core/notify/sms-template STAGES for
     *  what each is and why all but the first start switched off. */
    stages: Record<Stage, PatientSmsStage>;
    /** Start of the window quoted to the patient, project-local. */
    windowStart: string;
    /** End of it. */
    windowEnd: string;
    /** How long before arrival the driver rings. Quoted in the message, so
     *  it is a promise and belongs next to the wording that makes it. */
    callMinutes: number;
    /** What the message calls us. Never the pharmacy: see the module header. */
    company: string;
    /**
     * The number a patient rings when we have none for the driver.
     *
     * ──────────────────────────────────────────────────────────────
     * IT IS NOT A NICETY. Every message now ends on a number -- "{driver}
     * is bringing it, call or text to reschedule: {driverPhone}" -- and on
     * 26 November 2026 not one of the 41 active couriers on this contract
     * had a number on their roster row. Without
     * a fallback the sentence ships with a full stop where the number
     * should be, to several hundred people in one morning.
     *
     * So the resolution is driver's mobile, then this, and there is no
     * third step: `unpausing` is refused while this is empty. A project
     * that cannot name a number anybody answers has no business texting
     * patients to ring one.
     */
    dispatchPhone: string;
}

/**
 * Whether a package may ever be left without a person taking it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ADDENDUM 2 CLAUSE 4 FORBIDS IT FOR UNIVERSITY HEALTH, in terms that leave
 * no room:
 *
 *   "All pharmacy packages must be personally delivered to the intended
 *    recipient or authorized individual. Pharmacy packages shall not be left
 *    unattended at the doorstep, porch, entryway, lobby, mailbox, reception
 *    area, or any other unattended location. A delivery shall not be
 *    considered complete until the package has been personally received."
 *
 * The doorstep endpoint was written against Scope 1.2.3, which permits a
 * doorstep delivery "depending on the medication type". The addendum is later
 * and explicit, and an addendum governs: the same precedence already decides
 * the after-hours window in the pricing section below.
 *
 * A SETTING RATHER THAN A DELETION, because this is a courier platform and
 * the prohibition belongs to one contract. TVHS is a different contract.
 *
 * DEFAULTS TO REFUSING. A project nobody has configured is a project whose
 * contract nobody has read, and leaving a medication on a porch is not the
 * thing to do by default. Turning it on is a deliberate act, and an audited
 * one.
 */
export interface DeliverySettings {
    /** True means a package must be handed to somebody. No doorstep drops. */
    personalHandoverOnly: boolean;
}

/**
 * What a courier must have done before a failure may be billed as a dry run.
 *
 * Addendum 2 clause 5 requires "all required delivery attempts, recipient
 * contact efforts, applicable waiting requirements, documentation, and
 * notifications required by University Health" first. Two of those are
 * conditions a system can hold; the rest are process.
 *
 * BOTH DEFAULT TO NOT ENFORCED, and that is deliberate rather than timid. The
 * driver app in couriers' hands does not send these fields yet, so switching
 * them on before an app release would answer 400 to a courier standing at a
 * door trying to record a failed delivery, which is worse than the gap. And
 * University Health have not said what the waiting requirement is: enforcing
 * a guess would refuse legitimate dry runs in their name.
 *
 * Turn them on once the app sends them and University Health have given a
 * number. The record is captured either way, so the evidence accumulates
 * before the rule does.
 */
export interface DryRunSettings {
    /** Refuse an attempt that records no attempt to reach anybody. */
    requireContactEffort: boolean;
    /** Refuse one that waited less than this. 0 means not enforced. */
    minimumWaitMinutes: number;
}

export interface ProjectSettings {
    sla: SlaSettings;
    delivery: DeliverySettings;
    dryRun: DryRunSettings;
    businessHours: BusinessHoursSettings;
    listRelease: ListReleaseSettings;
    checkIn: CheckInSettings;
    dayStart: DayStartSettings;
    pricing: PricingSection;
    billing: BillingSection;
    dispatch: DispatchSettings;
    returns: ReturnSettings;
    reporting: ReportingSettings;
    patientSms: PatientSmsSettings;
    driverPay: DriverPaySettings;
}

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
    sla: {
        clockStart: 'receipt',
        scheduledMinutes: 120,
        statMinutes: 120,
        statFromPickupMinutes: 60,
        adhocMinutes: 240,
    },
    /* Addendum 2 clause 4. See DeliverySettings for why the safe answer is
       the default rather than something University Health has to switch on. */
    delivery: { personalHandoverOnly: true },
    /* Captured now, enforced when the app sends it and UH give a number. */
    dryRun: { requireContactEffort: false, minimumWaitMinutes: 0 },
    businessHours: { start: '08:00', end: '20:00', days: [0, 1, 2, 3, 4, 5, 6] },
    listRelease: { earliest: '12:00', latest: '14:00', allowPortalUpload: false },
    checkIn: { deadline: '10:00', watch: true },
    dayStart: { watch: true },
    /* All zero, i.e. nobody has set them. See DriverPaySettings for why that
       is reported as unset rather than as nothing. */
    driverPay: {
        basis: 'serviceType',
        perDeliveryCents: { scheduled: 0, stat: 0, adhoc: 0 },
        perZoneCents: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
        /* Unset, like the bands. A project that has not priced out-of-area
           work shows no pay for it rather than inventing one. */
        outOfZoneCents: 0,
        /* Off. See the interface: switching it on is a decision about money
           already owed, so it is never made by a deploy. */
        completionBonusCents: 0,
        completionBonusFrom: null,
        completionBonusUntil: null,
        currency: 'USD',
    },
    pricing: {
        // Addendum 1: "After-Hours Pickup and Delivery is defined as any
        // pickup or delivery service requested and performed outside of
        // normal business hours, specifically between 8:00 p.m. and 7:00
        // a.m." Scope 1.2.3 says 8pm to 8am; the addendum governs under the
        // precedence clause, and it is the narrower window, so it cannot
        // over-bill UH.
        afterHoursStart: '20:00',
        afterHoursEnd: '07:00',
        // Addendum 1 calls a dry run "a predetermined flat fee ... to cover
        // the attempted service for each item" without saying whether it
        // replaces the delivery charge or is added to it. Replace is the
        // reading that cannot over-bill UH. Open item 10.
        dryRunReplacesBase: true,
        /* Addendum 1 says "requested AND performed". Both, since 17
           November 2026, on instruction. See the field's note for what the
           other reading did to a scheduled round. */
        afterHoursRequiresRequest: true,
        /* THE CONTRACT'S OWN BASIS, and the only one Addendum 2 clause 2
           supports. 'distance' exists and is off: see the field's note. */
        zoneBasis: 'zip',
    },
    /* OURS DEFAULT, THEIRS DO NOT. See BillingSection: this repository is
       public, so a customer's PO, contract and AP mailbox are set on the
       project and never committed. An empty block is left off the document
       rather than printed as a placeholder. */
    billing: {
        billToName: '',
        billToLines: [],
        contractNo: '',
        poNo: '',
        rfp: '',
        terms: '',
        taxNote: 'Tax exempt - no tax charged',
        remitToName: 'Izy Global Services LLC',
        remitToLines: ['12411 King Olaf Dr', 'Houston, TX 77044'],
        letterhead: [
            '12411 King Olaf Dr, Houston, TX 77044',
            '500 Navarro St, 2nd Floor, San Antonio, TX 78205',
            '+1 (832) 715 8986',
            'contracts@izyglobalservices.com',
        ],
    },
    /* No default number: a wrong one is worse than none, because a courier
       standing at a door with a problem would dial it and reach a stranger.
       The courier app hides the button until someone sets this. */
    /* autoAssign DEFAULTS OFF, and it used to default on.
     *
     * The first reasoning was that a default which silently stopped a STAT
     * being handed out is a worse surprise than one that keeps doing it.
     * That was wrong about where the surprise lands. Handing real work to
     * whoever happened to tap a button is not a safe default -- it is the
     * mess this setting was added to stop, on 2 November, on a contract
     * with thirty-nine accounts.
     *
     * AND A DEFAULT IS THE ONLY PART THAT CANNOT FAIL TO BE APPLIED. The
     * switch lives in the database, so turning it off means running a
     * script, and a script that is not run leaves the old behaviour in
     * place with nothing on any screen saying so. That happened: the
     * wrapper that flips it is gitignored, a terminal was sitting in a
     * second checkout that does not contain it, and three days of
     * assignments were made by a sweep everybody believed was off.
     *
     * So the safe state is the one you get by doing nothing. A project that
     * wants the sweep to assign has to say so, in writing, in its own
     * settings. */
    dispatch: { phone: '', name: 'Dispatch', autoAssign: false },
    returns: { afterHoursSiteCode: 'discharge' },
    /* No recipients, so nothing is sent until somebody names one. */
    reporting: { dailyRecipients: [], days: [0, 1, 2, 3, 4, 5, 6] },
    /* The window is the contracted routine delivery day rather than a promise
       invented here; the check-in call is what the courier already does and
       the message now says so, because "we will call first" is the part
       patients act on. */
    patientSms: {
        /* Until the pharmacy team have agreed the wording and somebody says
           go. Proving the campaign works is not the same as being ready. */
        paused: true,
        /* Nobody answers a patient by hand until somebody decides they may. */
        replies: false,
        stages: Object.fromEntries(STAGE_NAMES.map((name) => [name, {
            enabled: STAGES[name].enabledByDefault,
            template: STAGES[name].template,
        }])) as Record<Stage, PatientSmsStage>,
        windowStart: '09:00',
        windowEnd: '17:00',
        callMinutes: 20,
        company: 'Izy Global Services',
        /* Empty, and unpausing is refused until it is not. A default number
           here would be a number somebody has to notice is wrong. */
        dispatchPhone: '',
    },
};

const hhmm = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM, 24-hour');
const minutes = z.number().int().min(1).max(24 * 60);

/* Sections are strict: an unknown key is a typo or a stale client, and
 * silently storing it would leave a setting that looks applied and is not. */
export const SettingsPatch = z.object({
    timezone: z.string().trim().min(1).max(64)
        .refine(isValidTimezone, 'not a known IANA timezone')
        .optional(),
    sla: z.object({
        clockStart: z.enum(['receipt', 'pickup']).optional(),
        scheduledMinutes: minutes.optional(),
        statMinutes: minutes.optional(),
        statFromPickupMinutes: minutes.optional(),
        adhocMinutes: minutes.optional(),
    }).strict().optional(),
    businessHours: z.object({
        start: hhmm.optional(),
        end: hhmm.optional(),
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7)
            .refine((d) => new Set(d).size === d.length, 'days must be distinct')
            .optional(),
    }).strict().optional(),
    listRelease: z.object({
        earliest: hhmm.optional(),
        latest: hhmm.optional(),
        allowPortalUpload: z.boolean().optional(),
    }).strict().optional(),
    checkIn: z.object({
        deadline: hhmm.optional(),
        watch: z.boolean().optional(),
    }).strict().optional(),
    dayStart: z.object({
        watch: z.boolean().optional(),
    }).strict().optional(),
    driverPay: z.object({
        perDeliveryCents: z.object({
            /* Whole cents, never negative, and capped well above any
               plausible per-stop rate so a slipped decimal point is refused
               rather than paid. */
            scheduled: z.number().int().min(0).max(100_000).optional(),
            stat: z.number().int().min(0).max(100_000).optional(),
            adhoc: z.number().int().min(0).max(100_000).optional(),
        }).strict().optional(),
        basis: z.enum(['serviceType', 'zone']).optional(),
        perZoneCents: z.object({
            /* Same cap and same reason as the rates above. */
            1: z.number().int().min(0).max(100_000).optional(),
            2: z.number().int().min(0).max(100_000).optional(),
            3: z.number().int().min(0).max(100_000).optional(),
            4: z.number().int().min(0).max(100_000).optional(),
            5: z.number().int().min(0).max(100_000).optional(),
        }).strict().optional(),
        /* Out-of-area work is priced higher than any band, so the same cap
           has more room under it here than it looks. Still refuses a
           slipped decimal. */
        outOfZoneCents: z.number().int().min(0).max(100_000).optional(),
        /* Capped at $1,000 for the same reason as the rates: a slipped
           decimal is refused rather than disbursed. */
        completionBonusCents: z.number().int().min(0).max(100_000).optional(),
        /* A service date, or null to mean every day. Validated as a shape
           here; whether it is in the past is the administrator's call. */
        completionBonusFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        /* The last day it is earned, inclusive. Null means it has not been
           stopped. Not checked against `from` here: a window that ends
           before it begins pays nothing, which is what it says, and the
           script that sets this refuses the pair outright. */
        completionBonusUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        currency: z.string().trim().length(3).toUpperCase().optional(),
    }).strict().optional(),
    pricing: z.object({
        afterHoursStart: hhmm.optional(),
        afterHoursEnd: hhmm.optional(),
        dryRunReplacesBase: z.boolean().optional(),
        afterHoursRequiresRequest: z.boolean().optional(),
        zoneBasis: z.enum(['zip', 'distance']).optional(),
    }).strict().optional(),
    billing: z.object({
        billToName: z.string().trim().max(120).optional(),
        billToLines: z.array(z.string().trim().max(120)).max(8).optional(),
        contractNo: z.string().trim().max(60).optional(),
        poNo: z.string().trim().max(60).optional(),
        rfp: z.string().trim().max(60).optional(),
        terms: z.string().trim().max(120).optional(),
        taxNote: z.string().trim().max(120).optional(),
        remitToName: z.string().trim().max(120).optional(),
        remitToLines: z.array(z.string().trim().max(120)).max(8).optional(),
        letterhead: z.array(z.string().trim().max(120)).max(6).optional(),
    }).strict().optional(),
    dispatch: z.object({
        /* Deliberately permissive: numbers are written a dozen ways and a
           validator that rejected a working one would be worse than none.
           It only ever becomes a tel: link. */
        phone: z.string().trim().max(40).regex(/^[0-9+()\-.\s]*$/, 'digits and + ( ) - . only').optional(),
        name: z.string().trim().max(60).optional(),
        /* Who may be given a delivery without a person deciding. A contract
           decision like delivery.personalHandoverOnly, and audited the same
           way. */
        autoAssign: z.boolean().optional(),
    }).strict().optional(),
    returns: z.object({
        /* Validated as a site code, not checked against the sites table here:
           settings are edited before a site exists often enough, and the
           return endpoint says plainly when the code matches nothing. */
        afterHoursSiteCode: z.string().trim().min(1).max(40)
            .regex(/^[a-z0-9_-]+$/, 'lower-case letters, digits, hyphen and underscore only').optional(),
    }).strict().optional(),
    reporting: z.object({
        /* A short list of named people, not a mailing list. Capped because a
           daily report to forty addresses is a distribution problem somebody
           should solve with their own mail server rather than with ours. */
        dailyRecipients: z.array(z.string().trim().email()).max(20).optional(),
        days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    }).strict().optional(),
    dryRun: z.object({
        requireContactEffort: z.boolean().optional(),
        /* Two hours is longer than any doorstep wait anybody would defend. */
        minimumWaitMinutes: z.number().int().min(0).max(120).optional(),
    }).strict().optional(),
    delivery: z.object({
        /* Changing this is a contract decision, not a preference. The audit
           row records who did it and when, like every other setting here. */
        personalHandoverOnly: z.boolean().optional(),
    }).strict().optional(),
    patientSms: z.object({
        paused: z.boolean().optional(),
        /* No wording travels with this: the replies are constants, checked
           against assertMinimal at module load. Turning it on grants the
           right to send one of them, not the right to compose one. */
        replies: z.boolean().optional(),
        /* Validated by the same rules the message would be sent under, so a
           wording that could never go out is refused while somebody is
           editing it rather than discovered by a silent send failure at 8am.
           The error carries the reason straight through to the form, and the
           stage name goes with it so the validator can refuse a placeholder
           that is real but meaningless here. */
        stages: z.object(Object.fromEntries(STAGE_NAMES.map((name) => [name, z.object({
            enabled: z.boolean().optional(),
            template: z.string().trim().min(1).max(600)
                .superRefine((t, ctx) => {
                    try {
                        validateTemplate(t, undefined, name);
                    } catch (err) {
                        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
                    }
                }).optional(),
        }).strict().optional()])) as unknown as Record<Stage, z.ZodTypeAny>).strict().optional(),
        windowStart: hhmm.optional(),
        windowEnd: hhmm.optional(),
        /* Long enough to be useful, short enough to still be true when the
           driver is held up at the previous stop. */
        callMinutes: z.number().int().min(5).max(120).optional(),
        company: z.string().trim().min(1).max(60).optional(),
        /* Loose on format and strict on emptiness. "(210) 555-0143" and
           "210-555-0143 ext 2" are both things an office answers on, and a
           regex that insisted on one shape would be a support ticket; what
           actually matters is that there is something there, which the
           unpause rule below enforces. */
        dispatchPhone: z.string().trim().max(40).optional(),
    }).strict()
        .refine((o) => !(o.windowStart && o.windowEnd) || o.windowStart < o.windowEnd, {
            message: 'the window has to end after it starts',
        })
        .optional(),
}).strict().refine((o) => Object.keys(o).length > 0, { message: 'nothing to update' });

export type SettingsPatchInput = z.infer<typeof SettingsPatch>;

export function isValidTimezone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

function section<T extends object>(raw: unknown, defaults: T): T {
    const source = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const out = { ...defaults } as Record<string, unknown>;
    for (const key of Object.keys(defaults)) {
        const value = source[key];
        if (value === undefined || value === null) continue;
        // Only take a stored value whose type matches the default's. A blob
        // hand-edited into the wrong shape falls back rather than throwing
        // inside a request that was only reading: a blank time string would
        // otherwise reach minutesOfDay and throw on a plain quote.
        const fallback = defaults[key as keyof T];
        if (Array.isArray(fallback)) {
            if (Array.isArray(value)) out[key] = value;
        } else if (typeof value === 'string' && typeof fallback === 'string') {
            if (value.trim()) out[key] = value.trim();
        } else if (typeof value === typeof fallback) {
            out[key] = value;
        }
    }
    return out as T;
}

/**
 * Resolve the texting section, which is one level deeper than the rest.
 *
 * `section` copies a stored object straight through when the default is also
 * an object, which is right for every flat section and wrong here: a blob
 * that mentions only the morning notice would replace the whole stage map and
 * the other five stages would vanish rather than fall back to their defaults.
 * A stage that was never configured has to resolve to its default, off.
 */
function patientSmsSection(raw: unknown): PatientSmsSettings {
    const defaults = DEFAULT_PROJECT_SETTINGS.patientSms;
    const flat = section(raw, {
        paused: defaults.paused,
        replies: defaults.replies,
        windowStart: defaults.windowStart,
        windowEnd: defaults.windowEnd,
        callMinutes: defaults.callMinutes,
        company: defaults.company,
        dispatchPhone: defaults.dispatchPhone,
    });

    const source = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const storedStages = (source['stages'] && typeof source['stages'] === 'object' && !Array.isArray(source['stages'])
        ? source['stages'] : {}) as Record<string, unknown>;

    const stages = Object.fromEntries(STAGE_NAMES.map((name) => [
        name, section(storedStages[name], defaults.stages[name]),
    ])) as Record<Stage, PatientSmsStage>;

    return { ...flat, stages };
}

/**
 * Resolve the driver pay section, which is one level deeper than most.
 *
 * The same trap `patientSmsSection` exists for, and worse here. `section`
 * copies a stored object straight through when the default is also an object,
 * so a blob naming only the stat rate would replace the whole rate map and
 * leave `scheduled` and `adhoc` undefined rather than zero. Undefined cents
 * multiplied by a delivery count is NaN, and a NaN that reaches a payment
 * figure is worse than a wrong number because it looks like a bug in the
 * screen rather than in the money.
 *
 * So every rate resolves individually, and anything that is not a whole
 * non-negative number of cents falls back to the default rather than being
 * trusted: a hand-edited blob must not be able to put a float, a string or a
 * negative into what somebody is paid.
 */
function driverPaySection(raw: unknown): DriverPaySettings {
    const defaults = DEFAULT_PROJECT_SETTINGS.driverPay;
    const source = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const storedRates = (source['perDeliveryCents'] && typeof source['perDeliveryCents'] === 'object'
        && !Array.isArray(source['perDeliveryCents'])
        ? source['perDeliveryCents'] : {}) as Record<string, unknown>;

    const cents = (key: keyof DriverPaySettings['perDeliveryCents']): number => {
        const value = storedRates[key];
        return typeof value === 'number' && Number.isInteger(value) && value >= 0
            ? value
            : defaults.perDeliveryCents[key];
    };

    const currency = typeof source['currency'] === 'string' && source['currency'].trim().length === 3
        ? source['currency'].trim().toUpperCase()
        : defaults.currency;

    const storedZones = (source['perZoneCents'] && typeof source['perZoneCents'] === 'object'
        && !Array.isArray(source['perZoneCents'])
        ? source['perZoneCents'] : {}) as Record<string, unknown>;

    const zoneCents = (zone: 1 | 2 | 3 | 4 | 5): number => {
        const value = storedZones[String(zone)];
        return typeof value === 'number' && Number.isInteger(value) && value >= 0
            ? value
            : defaults.perZoneCents[zone];
    };

    /* Same discipline as the rates: a stored value that is not a whole
       number of cents is not money, so it falls back to off rather than
       being coerced into something plausible. */
    const bonusCents = typeof source['completionBonusCents'] === 'number'
        && Number.isInteger(source['completionBonusCents'])
        && (source['completionBonusCents'] as number) >= 0
        ? source['completionBonusCents'] as number
        : defaults.completionBonusCents;

    const bonusFrom = typeof source['completionBonusFrom'] === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(source['completionBonusFrom'])
        ? source['completionBonusFrom']
        : defaults.completionBonusFrom;

    const bonusUntil = typeof source['completionBonusUntil'] === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(source['completionBonusUntil'])
        ? source['completionBonusUntil']
        : defaults.completionBonusUntil;

    /* Anything that is not one of the two known bases falls back to the
       default rather than being carried forward. A stored value nobody
       recognises must not decide how somebody is paid. */
    const basis = source['basis'] === 'zone' || source['basis'] === 'serviceType'
        ? source['basis']
        : defaults.basis;

    return {
        basis,
        perDeliveryCents: { scheduled: cents('scheduled'), stat: cents('stat'), adhoc: cents('adhoc') },
        perZoneCents: {
            1: zoneCents(1), 2: zoneCents(2), 3: zoneCents(3), 4: zoneCents(4), 5: zoneCents(5),
        },
        outOfZoneCents: typeof source['outOfZoneCents'] === 'number'
            && Number.isInteger(source['outOfZoneCents'])
            && (source['outOfZoneCents'] as number) >= 0
            ? source['outOfZoneCents'] as number
            : defaults.outOfZoneCents,
        completionBonusCents: bonusCents,
        completionBonusFrom: bonusFrom,
        completionBonusUntil: bonusUntil,
        currency,
    };
}

/** Fill a stored settings blob out to the full shape, using contract defaults. */
export function resolveSettings(raw: Record<string, unknown> | null | undefined): ProjectSettings {
    const stored = raw ?? {};
    return {
        sla: section(stored['sla'], DEFAULT_PROJECT_SETTINGS.sla),
        delivery: section(stored['delivery'], DEFAULT_PROJECT_SETTINGS.delivery),
        dryRun: section(stored['dryRun'], DEFAULT_PROJECT_SETTINGS.dryRun),
        businessHours: section(stored['businessHours'], DEFAULT_PROJECT_SETTINGS.businessHours),
        listRelease: section(stored['listRelease'], DEFAULT_PROJECT_SETTINGS.listRelease),
        checkIn: section(stored['checkIn'], DEFAULT_PROJECT_SETTINGS.checkIn),
        dayStart: section(stored['dayStart'], DEFAULT_PROJECT_SETTINGS.dayStart),
        pricing: section(stored['pricing'], DEFAULT_PROJECT_SETTINGS.pricing),
        billing: section(stored['billing'], DEFAULT_PROJECT_SETTINGS.billing),
        dispatch: section(stored['dispatch'], DEFAULT_PROJECT_SETTINGS.dispatch),
        returns: section(stored['returns'], DEFAULT_PROJECT_SETTINGS.returns),
        reporting: section(stored['reporting'], DEFAULT_PROJECT_SETTINGS.reporting),
        patientSms: patientSmsSection(stored['patientSms']),
        driverPay: driverPaySection(stored['driverPay']),
    };
}

/* THE SECTIONS TO MERGE ARE DERIVED, NOT LISTED.
 *
 * This was a hand-written list, and `reporting` was missing from it. The
 * schema accepted a patch naming it, the endpoint answered 200, the audit row
 * recorded a change, and nothing was written: setting the daily report
 * recipients looked like it worked and silently did not.
 *
 * Reading the keys off the defaults means a section cannot be added to the
 * settings shape and forgotten here, which is the only way this bug happens. */
const SECTIONS = Object.keys(DEFAULT_PROJECT_SETTINGS) as Array<keyof ProjectSettings>;

/** Apply a validated patch on top of a stored blob, one section at a time. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Merge a patch over what is stored, one plain object at a time.
 *
 * A SPREAD IS NOT DEEP ENOUGH, AND PAY IS WHERE THAT BIT.
 *
 * This used to be `{ ...current, ...incoming }` per section, with one
 * hand-written exception for the patientSms stage map. That exception was
 * right and its reasoning was general, but it was applied to exactly one
 * section, so every other nested object kept the bug it described.
 *
 * `driverPay.perZoneCents` is such an object. A patch naming one band --
 * `{ driverPay: { perZoneCents: { zone1: 600 } } }`, which is precisely
 * what scripts/driver-rates.mjs sends when it is given one `--zone1` --
 * replaced the whole map, and zones 2 to 5 fell back to their defaults of
 * nought. A rate of nought pays nothing and reports no figure, so the
 * failure is not loud: it is four bands quietly worth nothing until
 * somebody is paid. `perDeliveryCents` had the same hole.
 *
 * So the rule is general now and the special case is gone. Objects merge,
 * key by key, at any depth. Arrays and scalars replace, which is what
 * businessHours.days and billing.remitToLines need -- merging those by
 * index would make a shorter list impossible to set.
 */
function deepMerge(current: unknown, incoming: unknown): unknown {
    if (!isPlainObject(current) || !isPlainObject(incoming)) return incoming;
    const out: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined) continue;
        out[key] = key in out ? deepMerge(out[key], value) : value;
    }
    return out;
}

export function mergeSettings(stored: Record<string, unknown>, patch: SettingsPatchInput): Record<string, unknown> {
    const next: Record<string, unknown> = { ...stored };
    for (const name of SECTIONS) {
        const incoming = patch[name];
        if (!incoming) continue;
        const current = (next[name] && typeof next[name] === 'object' && !Array.isArray(next[name])
            ? next[name] : {}) as Record<string, unknown>;
        next[name] = deepMerge(current, incoming);
    }
    return next;
}

/**
 * Rules that need the WHOLE of the settings, checked after a patch is merged.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY NOT A ZOD REFINE, WHICH IS WHERE THIS LOOKS LIKE IT BELONGS. The patch
 * is a partial: every field is optional, and `{ paused: false }` on its own
 * is a valid patch that says nothing about dispatchPhone. A refine over the
 * patch could only see what was sent, so unpausing in one request and
 * clearing the number in the next would pass both times. The rule is about
 * the state the project ends up in, so it is checked against that.
 *
 * Returns the reasons rather than throwing, so a caller can put all of them
 * in one 400 instead of a conversation.
 */
export function settingsRefusals(after: ProjectSettings): string[] {
    const out: string[] = [];
    const sms = after.patientSms;

    /* ── A MESSAGE THAT TELLS SOMEBODY TO RING A NUMBER MUST HAVE ONE.
     *
     * Since 26 November every stage but `returned` carries {driverPhone},
     * which resolves to the driver's mobile and falls back to this. On that
     * date not one of the 41 active couriers on this contract had a number
     * on their roster row, so the fallback is the ordinary path and not the
     * exception -- unpausing without it would send several hundred people a
     * sentence ending in a full stop where a phone number should be.
     *
     * Only when something is actually being sent. A paused project may be
     * configured in any half-finished state anybody likes; that is what
     * paused is for. */
    const usesPhone = STAGE_NAMES.some(
        (name) => sms.stages[name].enabled && sms.stages[name].template.includes('{driverPhone}'),
    );
    if (!sms.paused && usesPhone && sms.dispatchPhone.trim() === '') {
        out.push(
            'patientSms.dispatchPhone is empty. The messages that are switched on ask the patient '
            + 'to ring a number, and most drivers have none on the roster, so that number would be '
            + 'blank. Set a dispatch number, or switch off the stages that quote one.',
        );
    }

    return out;
}

/** Dotted leaf paths whose resolved value actually moved, for the audit row. */
export function changedPaths(before: ProjectSettings, after: ProjectSettings): string[] {
    const out: string[] = [];
    for (const name of Object.keys(before) as Array<keyof ProjectSettings>) {
        const a = before[name] as unknown as Record<string, unknown>;
        const b = after[name] as unknown as Record<string, unknown>;
        for (const key of Object.keys(b)) {
            if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) out.push(`${name}.${key}`);
        }
    }
    return out;
}

/** Read a dotted leaf out of resolved settings, for audit values. */
export function settingValue(settings: ProjectSettings, path: string): string {
    const [name, key] = path.split('.');
    const s = (settings as unknown as Record<string, Record<string, unknown>>)[name ?? ''];
    return JSON.stringify(s?.[key ?? ''] ?? null);
}

export interface DueInput {
    serviceType: ServiceType;
    /** When the list or the request reached dispatch. */
    receivedAt: Date;
    /** When a courier took custody. Null until it happens. */
    pickupAt?: Date | null;
}

export interface DueTimes {
    /** The binding overall deadline, or null while the clock has not started. */
    dueAt: Date | null;
    /** Which event the overall clock was measured from. */
    from: ClockStart;
    minutes: number;
    /** STAT's second deadline: one hour from pickup. Null for other types, or before pickup. */
    pickupDueAt: Date | null;
    /** True when clockStart is pickup and no pickup has been recorded yet. */
    pending: boolean;
    /** Why, in one sentence. Names no service type: the caller has it. */
    basis: string;
}

const plus = (at: Date, mins: number) => new Date(at.getTime() + mins * 60_000);

/**
 * When an order is due.
 *
 * Only scheduled deliveries honour the clockStart setting. STAT and ad hoc
 * are written in the contract as running from the request itself ("within
 * two (2) hours of the courier receiving the delivery request", "within 4
 * hour of request"), so a pickup rule must not loosen them.
 *
 * Ticket 1.6 calls this to stamp due_at on an order; it lives here so the
 * setting and the arithmetic that reads it cannot drift apart.
 */
export function dueTimesFor(input: DueInput, settings: ProjectSettings): DueTimes {
    const { sla } = settings;
    const pickupAt = input.pickupAt ?? null;

    if (input.serviceType === 'stat') {
        return {
            dueAt: plus(input.receivedAt, sla.statMinutes),
            from: 'receipt',
            minutes: sla.statMinutes,
            pickupDueAt: pickupAt ? plus(pickupAt, sla.statFromPickupMinutes) : null,
            pending: false,
            basis: `${sla.statMinutes} minutes from the request, and ${sla.statFromPickupMinutes} minutes from pickup.`,
        };
    }

    if (input.serviceType === 'adhoc') {
        return {
            dueAt: plus(input.receivedAt, sla.adhocMinutes),
            from: 'receipt',
            minutes: sla.adhocMinutes,
            pickupDueAt: null,
            pending: false,
            basis: `${sla.adhocMinutes} minutes from the request.`,
        };
    }

    if (sla.clockStart === 'pickup') {
        return {
            dueAt: pickupAt ? plus(pickupAt, sla.scheduledMinutes) : null,
            from: 'pickup',
            minutes: sla.scheduledMinutes,
            pickupDueAt: null,
            pending: pickupAt === null,
            basis: pickupAt
                ? `${sla.scheduledMinutes} minutes from pickup.`
                : 'The clock starts at pickup, which has not happened yet.',
        };
    }

    return {
        dueAt: plus(input.receivedAt, sla.scheduledMinutes),
        from: 'receipt',
        minutes: sla.scheduledMinutes,
        pickupDueAt: null,
        pending: false,
        basis: `${sla.scheduledMinutes} minutes from the list being received.`,
    };
}
