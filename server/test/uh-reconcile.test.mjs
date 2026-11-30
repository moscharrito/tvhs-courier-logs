/* The reconciliation.
 *
 * The month-long version is a script somebody runs before go-live. This is the
 * same check at a size that fits in CI, so the two readings of the contract
 * cannot quietly drift apart between now and then.
 *
 * Everything here compares the pricing module against arithmetic written from
 * the rate card. Where they agree, the agreement means something, because the
 * two were written from the contract separately.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startServer } from './helpers/server.mjs';
import {
    RATE_CARD, expectedForLine, isAfterHoursByContract, hourAt, reconcile,
} from '../src/modules/uh/reconcile.ts';
import { buildDraft } from '../src/modules/uh/invoices.ts';
import { simulateWave, clearSimulation } from '../src/modules/uh/simulate.ts';
import { resolveSettings } from '../src/core/projects/settings.ts';

const TZ = 'America/Chicago';
let srv;
let admin;
let projectId;
let settings;

beforeAll(async () => {
    srv = await startServer();
    admin = await srv.login('admin');
    const project = (await srv.core.client.execute("SELECT * FROM projects WHERE code = 'uh'")).rows[0];
    projectId = Number(project.id);
    settings = resolveSettings(JSON.parse(String(project.settings ?? '{}')));
});
afterAll(async () => { await srv.stop(); });

/* ------------------------------------------------------- the rate card */

describe('the rate card this checks against', () => {
    it('matches the schedule the platform actually prices from', async () => {
        /* If these ever disagree, one of them was edited and the other was
           not, and the reconciliation would be checking a number against
           itself in a different costume. */
        const rs = await srv.core.client.execute({
            sql: `SELECT * FROM price_schedules WHERE project_id = ? AND effective_from = ?`,
            args: [projectId, RATE_CARD.effectiveFrom],
        });
        const schedule = rs.rows[0];
        expect(schedule).toBeDefined();
        expect(Number(schedule.zone1)).toBe(RATE_CARD.zone1);
        expect(Number(schedule.zone2)).toBe(RATE_CARD.zone2);
        expect(Number(schedule.zone3)).toBe(RATE_CARD.zone3);
        expect(Number(schedule.zone4)).toBe(RATE_CARD.zone4);
        expect(Number(schedule.zone5)).toBe(RATE_CARD.zone5);
        expect(Number(schedule.stat_surcharge)).toBe(RATE_CARD.statSurcharge);
        expect(Number(schedule.after_hours_surcharge)).toBe(RATE_CARD.afterHoursSurcharge);
        expect(Number(schedule.dry_run_fee)).toBe(RATE_CARD.dryRunFee);
        expect(Number(schedule.out_of_area_per_mile)).toBe(RATE_CARD.outOfAreaPerMile);
    });
});

/* ------------------------------------------------- the independent maths */

describe('working a line out from the bid table', () => {
    const base = {
        zone: 1, serviceType: 'scheduled', dryRun: false, items: 1,
        outOfAreaMiles: null, performedAt: '2026-07-06T15:00:00.000Z', timezone: TZ,
    };

    it('is a zone rate and nothing else for an ordinary delivery', () => {
        // 10:00 in San Antonio, zone 1: $12.50 and no surcharges.
        expect(expectedForLine(base).expectedCents).toBe(1250);
    });

    it('adds the STAT surcharge', () => {
        expect(expectedForLine({ ...base, serviceType: 'stat' }).expectedCents).toBe(1250 + 2200);
    });

    it('expects no after-hours surcharge, because Izy stopped billing it', () => {
        /* ── 30 NOVEMBER 2026, AND THIS FILE HAS TO LEARN IT SEPARATELY.
         *
         * reconcile.ts shares no code with pricing.ts on purpose: it works
         * a line out from the bid table independently so that one mistake
         * cannot move both sides of the check at once. The cost of that is
         * exactly this -- a decision taken in pricing has to be taken here
         * too, deliberately, or the check reports a difference on every
         * night delivery. It did: twenty-five on the simulated month.
         *
         * Asserted across the whole window, since the old code had three
         * separate routes to charging it. */
        const late = { ...base, performedAt: '2026-07-07T03:00:00.000Z', requestedAt: '2026-07-07T02:00:00.000Z' };
        expect(isAfterHoursByContract(late.performedAt, TZ)).toBe(true);
        expect(expectedForLine(late).expectedCents).toBe(1250);

        const earlyMorning = {
            ...base, performedAt: '2026-07-06T11:00:00.000Z', requestedAt: '2026-07-06T10:00:00.000Z',
        }; // 06:00 and 05:00 local
        expect(expectedForLine(earlyMorning).expectedCents).toBe(1250);

        /* And a daytime request delivered late, which was already zero
           under the 17 November reading and must stay zero under this. */
        const slipped = { ...base, performedAt: '2026-07-07T03:00:00.000Z', requestedAt: '2026-07-06T15:00:00.000Z' };
        expect(expectedForLine(slipped).expectedCents).toBe(1250);

        /* The window itself still reads correctly -- it is the acting on
           it that stopped, not the measuring. */
        const sevenAm = { ...base, performedAt: '2026-07-06T12:00:00.000Z' }; // 07:00 local
        expect(isAfterHoursByContract(sevenAm.performedAt, TZ)).toBe(false);
    });

    it('says in the working that a night delivery carries no surcharge', () => {
        /* An absence on a reconciliation is indistinguishable from an
           oversight unless somebody writes it down. "Why is there nothing
           here" is the first question a reader asks of a line delivered at
           ten at night, and the answer is a decision. */
        const late = { ...base, performedAt: '2026-07-07T03:00:00.000Z', requestedAt: '2026-07-07T02:00:00.000Z' };
        const check = expectedForLine(late);
        expect(check.working.join(' ')).toMatch(/no after-hours surcharge/i);
        expect(check.working.join(' ')).toMatch(/does not bill/i);
    });

    it('asks nothing about a line issued before the request was kept', () => {
        /* This used to raise a question: performed at night, request time
           unknown, so the surcharge could not be checked either way. With
           nothing to check, the question is noise on a report whose value
           is that everything on it needs an answer. */
        const late = { ...base, performedAt: '2026-07-07T03:00:00.000Z', requestedAt: '' };
        const check = expectedForLine(late);
        expect(check.expectedCents).toBe(1250);
        expect(check.questions.join(' ')).not.toMatch(/time of the request/i);
    });

    it('reads the hour in the contract timezone, not the server one', () => {
        expect(hourAt('2026-07-06T15:00:00.000Z', TZ)).toBe(10);
        expect(hourAt('2026-07-06T05:00:00.000Z', TZ)).toBe(0);
    });

    it('charges a dry run per item instead of the delivery', () => {
        const dry = expectedForLine({ ...base, dryRun: true, items: 3 });
        expect(dry.expectedCents).toBe(900 * 3);
        expect(dry.working.join(' ')).toMatch(/replaces the delivery charge/);
    });

    it('raises the surcharge question when a STAT delivery fails', () => {
        /* The platform keeps the STAT surcharge on a failed STAT delivery.
           Addendum 1 does not say whether it should, so the reconciliation
           says so rather than agreeing quietly. */
        const dry = expectedForLine({ ...base, serviceType: 'stat', dryRun: true, items: 1 });
        expect(dry.expectedCents).toBe(900 + 2200);
        expect(dry.questions.join(' ')).toMatch(/does not say whether a surcharge survives an attempt/);
    });

    it('bills an out-of-area delivery per mile', () => {
        const far = expectedForLine({ ...base, zone: null, outOfAreaMiles: 12.4 });
        // 12.4 miles at $1.95 = $24.18.
        expect(far.expectedCents).toBe(2418);
    });

    it('refuses to invent a rate for a zone that is not on the card', () => {
        expect(() => expectedForLine({ ...base, zone: 9 })).toThrow(/not on the rate card/);
    });
});

/* --------------------------------------------------- against the invoice */

describe('a simulated period, billed and then checked', () => {
    const FROM = '2026-07-06';
    const TO = '2026-07-08';
    let result;

    beforeAll(async () => {
        for (const [index, day] of [FROM, '2026-07-07', TO].entries()) {
            await simulateWave(srv.core.client, {
                projectId, serviceDate: day, timezone: TZ, settings,
                /* Enough that the awkward combinations actually occur. At 60
                   a day this depended on luck: when the site weights were
                   corrected to University Health's real volumes the stream
                   moved and the failed STAT this period relied on stopped
                   happening, which said nothing about the reconciliation and
                   everything about the sample size. */
                orders: 150, couriers: 6, seed: 4400 + index,
            });
        }
        const project = (await srv.core.client.execute("SELECT * FROM projects WHERE code = 'uh'")).rows[0];
        const draft = await buildDraft(
            srv.core.client,
            { id: projectId, settings: JSON.parse(String(project.settings ?? '{}')), timezone: TZ },
            { from: FROM, to: TO },
        );
        result = {
            draft,
            check: reconcile(draft.lines.map((l) => ({
                orderId: l.orderId, reference: l.reference, zone: l.zone, serviceType: l.serviceType,
                dryRun: l.dryRun, items: l.items, outOfAreaMiles: l.outOfAreaMiles,
                amountCents: l.amountCents, performedAt: l.performedAt,
                requestedAt: l.requestedAt,
            })), TZ),
        };
    }, 120_000);

    it('bills a meaningful number of deliveries', () => {
        expect(result.check.lines).toBeGreaterThan(100);
    });

    it('agrees to the cent, line by line', () => {
        /* The whole ticket. If this fails, the message names the orders and
           the arithmetic, which is what somebody needs to resolve it. */
        const detail = result.check.differences
            .slice(0, 5)
            .map((d) => `order ${d.orderId}: invoice ${d.invoiceCents}, checked ${d.expectedCents}\n    ${d.working.join('\n    ')}`)
            .join('\n');
        expect(result.check.differences.length, detail).toBe(0);
        expect(result.check.differenceCents).toBe(0);
        expect(result.check.invoiceTotalCents).toBe(result.check.expectedTotalCents);
    });

    it('covers the awkward cases, not just the easy ones', () => {
        // A month of identical zone-1 deliveries would agree and prove little.
        const lines = result.draft.lines;
        expect(lines.some((l) => l.dryRun)).toBe(true);
        expect(lines.some((l) => l.serviceType === 'stat')).toBe(true);
        expect(lines.some((l) => l.statCents > 0)).toBe(true);
        expect(new Set(lines.map((l) => l.zone)).size).toBeGreaterThan(2);

        /* NIGHT DELIVERIES ARE STILL IN THE SAMPLE, and still carry
           nothing. This used to assert afterHoursCents > 0 somewhere in
           the month, as evidence the hard case was being exercised. The
           hard case is now that a delivery at eleven at night prices
           exactly like one at noon, so that is what is checked -- dropping
           the assertion altogether would quietly stop testing the
           night-time path at all. */
        const night = lines.filter((l) => /T0[0-5]:|T2[0-3]:/.test(l.performedAt));
        expect(night.length, 'the simulated month should contain night work').toBeGreaterThan(0);
        expect(night.every((l) => l.afterHoursCents === 0)).toBe(true);
    });

    it('leaves the unpriceable deliveries out of both totals, not just one', () => {
        /* An exception counted on one side and not the other would show as a
           difference and send somebody hunting for a bug that is not there. */
        const billedIds = new Set(result.draft.lines.map((l) => l.orderId));
        for (const e of result.draft.exceptions) expect(billedIds.has(e.orderId)).toBe(false);
    });

    it('reports the open contract questions it met on the way', () => {
        // With this many deliveries there is a failed STAT in there somewhere.
        expect(result.check.questions.length).toBeGreaterThan(0);
    });

    it('samples lines from across the period, not all from one day', () => {
        const days = new Set(result.check.samples.map((s) => s.orderId));
        expect(result.check.samples.length).toBeGreaterThan(3);
        expect(days.size).toBe(result.check.samples.length);
        for (const sample of result.check.samples) expect(sample.working.length).toBeGreaterThan(1);
    });

    afterAll(async () => {
        for (const day of [FROM, '2026-07-07', TO]) {
            await clearSimulation(srv.core.client, projectId, day, { confirmLocalDatabase: true });
        }
    });
});
