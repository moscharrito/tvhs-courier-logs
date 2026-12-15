/* Splitting ONE pharmacy's list between the drivers standing at it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT THIS HAS TO GET RIGHT, AND IN WHICH ORDER.
 *
 * 1. NOTHING IS LEFT OVER. The dispatcher ticked these drivers so that
 *    every order on the list would have one. A split that quietly drops
 *    four stops is worse than no split at all, because the four are not
 *    visible anywhere afterwards.
 * 2. NOTHING IS DUPLICATED. Two drivers sent to the same patient is the
 *    failure this contract has already paid for once -- see
 *    redeliver-duplicates and the import same-patient work.
 * 3. IT IS ACTUALLY EVEN, within the tolerance asked for, and where it
 *    cannot be it SAYS SO rather than pretending.
 * 4. IT IS ACTUALLY TIGHT: a driver should not cross San Antonio between
 *    consecutive stops because the arithmetic wanted a round number.
 *
 * The numbers are the contract's own, from docs/volume-2026-h1.md: 78207 at
 * 55 deliveries a day is the busiest ZIP and is a driver's whole morning by
 * itself, which is exactly the case that breaks a naive splitter.
 *
 * The ZIP centres below are real San Antonio centroids, rounded. They are
 * public postal geography, not anybody's address.
 */

import { describe, it, expect } from 'vitest';
import { balanceAcross } from '../src/modules/uh/cluster.ts';

/* Real centroids, far enough apart to be a genuine test of the width rule:
   78207 (west side) to 78259 (far north) is about 16 miles. */
const POINTS = new Map([
    ['78207', { lat: 29.4241, lng: -98.5353 }],
    ['78228', { lat: 29.4580, lng: -98.5670 }],
    ['78237', { lat: 29.4150, lng: -98.5850 }],
    ['78201', { lat: 29.4630, lng: -98.5260 }],
    ['78259', { lat: 29.6260, lng: -98.4130 }],
    ['78266', { lat: 29.6840, lng: -98.3200 }],
]);

const SETTINGS = {
    drivers: 7,
    maxShareAboveMean: 0.25,
    maxSpreadMiles: 10,
    maxSitesPerRun: 2,
};

let next = 1;
/** `n` deliveries from one counter to one ZIP. */
function lot(zip, n, siteId = 1, serviceType = 'scheduled') {
    return Array.from({ length: n }, () => ({
        id: next++, siteId, zip, zone: 1, dueAt: null, serviceType,
    }));
}

const allIds = (b) => b.rounds.flatMap((r) => r.run.orderIds);
const counts = (b) => b.rounds.map((r) => r.run.orderIds.length);

describe('every order ends up with exactly one driver', () => {
    it('places all of them', () => {
        const orders = [...lot('78207', 55), ...lot('78228', 20), ...lot('78237', 13), ...lot('78201', 7)];
        const out = balanceAcross(orders, SETTINGS, POINTS);
        expect(allIds(out).sort((a, b) => a - b)).toEqual(orders.map((o) => o.id).sort((a, b) => a - b));
    });

    it('places none of them twice', () => {
        /* The failure this contract has already paid for. One driver per
           stop is not a nicety here: two drivers at one door is a duplicate
           invoice line and a patient told twice. */
        const orders = [...lot('78207', 55), ...lot('78228', 20), ...lot('78237', 13)];
        const ids = allIds(balanceAcross(orders, SETTINGS, POINTS));
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('never makes more rounds than there are drivers', () => {
        const orders = [...lot('78207', 30), ...lot('78228', 30), ...lot('78237', 30), ...lot('78201', 30)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 3 }, POINTS);
        expect(out.rounds.length).toBeLessThanOrEqual(3);
        expect(allIds(out)).toHaveLength(120);
    });
});

describe('the big ZIP, which is what breaks a naive splitter', () => {
    it('cuts 78207 across drivers instead of dumping it on one', () => {
        /* 55 in one ZIP, 7 drivers. A splitter that moves only whole ZIP
           groups gives one driver all 55 and calls the rest even. The share
           is about 13, so nobody should be anywhere near 55. */
        const out = balanceAcross(lot('78207', 55), SETTINGS, POINTS);
        expect(Math.max(...counts(out))).toBeLessThanOrEqual(11);
        expect(allIds(out)).toHaveLength(55);
    });

    it('keeps those slices tight, because they are the same place', () => {
        /* Cutting one ZIP cannot widen anything: every slice is 78207. */
        const out = balanceAcross(lot('78207', 55), SETTINGS, POINTS);
        for (const r of out.rounds) {
            expect(r.spreadMiles).toBe(0);
            expect(r.stretched).toBe(false);
        }
    });
});

describe('even, within the tolerance', () => {
    it('holds a mixed list inside the cap', () => {
        const orders = [...lot('78207', 40), ...lot('78228', 20), ...lot('78237', 10), ...lot('78201', 5)];
        const out = balanceAcross(orders, SETTINGS, POINTS);
        /* 75 across 7 is 10.7; the cap is that plus a quarter, rounded up. */
        const cap = Math.ceil((75 / 7) * 1.25);
        expect(Math.max(...counts(out))).toBeLessThanOrEqual(cap);
    });

    it('a wider tolerance allows a heavier round', () => {
        const orders = [...lot('78207', 40), ...lot('78228', 20)];
        const tight = balanceAcross(orders, { ...SETTINGS, maxShareAboveMean: 0 }, POINTS);
        const loose = balanceAcross(orders, { ...SETTINGS, maxShareAboveMean: 1.5 }, POINTS);
        expect(Math.max(...counts(loose))).toBeGreaterThan(Math.max(...counts(tight)));
    });
});

describe('tight, and honest when it cannot be', () => {
    it('does not put the far north on the same round as the west side', () => {
        /* 78207 and 78266 are about 17 miles apart, well over the limit,
           and there are drivers to spare. They must not share a round. */
        const orders = [...lot('78207', 10), ...lot('78266', 10)];
        const out = balanceAcross(orders, SETTINGS, POINTS);
        for (const r of out.rounds) {
            expect(r.run.zips.includes('78207') && r.run.zips.includes('78266')).toBe(false);
        }
    });

    it('says so when too few drivers force a wide round', () => {
        /* One driver, two ends of the county. The order cannot be dropped,
           so the round is stretched -- and the note has to admit it. */
        const orders = [...lot('78207', 6), ...lot('78266', 6)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 1 }, POINTS);
        expect(out.rounds).toHaveLength(1);
        expect(allIds(out)).toHaveLength(12);
        expect(out.rounds[0].stretched).toBe(true);
        expect(out.notes.join(' ')).toMatch(/wider than the 10-mile limit/);
    });

    it('reports the width it actually produced', () => {
        const out = balanceAcross([...lot('78207', 4), ...lot('78228', 4)], SETTINGS, POINTS);
        for (const r of out.rounds) {
            if (r.run.zips.length > 1) expect(r.spreadMiles).toBeGreaterThan(0);
            else expect(r.spreadMiles).toBe(0);
        }
    });
});

describe('without ZIP centres, which is today', () => {
    it('still splits the list and leaves nothing out', () => {
        /* zip_points is empty until the loader is run. The split must work
           anyway, on zone and counts alone. */
        const orders = [...lot('78207', 30), ...lot('78228', 15)];
        const out = balanceAcross(orders, SETTINGS);
        expect(allIds(out)).toHaveLength(45);
        expect(out.rounds.length).toBeLessThanOrEqual(7);
    });

    it('claims no width it cannot measure', () => {
        const out = balanceAcross(lot('78207', 10), SETTINGS);
        for (const r of out.rounds) {
            expect(r.spreadMiles).toBeNull();
            expect(r.stretched).toBe(false);
        }
    });
});

describe('the awkward inputs', () => {
    it('an empty list says so and makes no rounds', () => {
        const out = balanceAcross([], SETTINGS, POINTS);
        expect(out.rounds).toEqual([]);
        expect(out.notes.join(' ')).toMatch(/Nothing to split/);
    });

    it('fewer orders than drivers leaves some drivers idle, and says which', () => {
        const out = balanceAcross(lot('78207', 3), SETTINGS, POINTS);
        expect(out.rounds.length).toBeLessThanOrEqual(3);
        expect(allIds(out)).toHaveLength(3);
        expect(out.notes.join(' ')).toMatch(/drivers get nothing from it/);
    });

    it('one driver takes the lot', () => {
        const orders = lot('78207', 20);
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 1 }, POINTS);
        expect(out.rounds).toHaveLength(1);
        expect(out.rounds[0].run.orderIds).toHaveLength(20);
    });

    it('is deterministic: the same list splits the same way twice', () => {
        /* A dispatcher who presses Cluster twice and sees a different
           answer stops trusting the first one. */
        const orders = [...lot('78207', 23), ...lot('78228', 11), ...lot('78259', 9)];
        const a = balanceAcross(orders, SETTINGS, POINTS);
        const b = balanceAcross(orders, SETTINGS, POINTS);
        expect(counts(a)).toEqual(counts(b));
        expect(a.rounds.map((r) => r.run.orderIds)).toEqual(b.rounds.map((r) => r.run.orderIds));
    });

    it('respects the pharmacy limit when it can', () => {
        /* Four counters, two allowed per round, enough drivers to oblige. */
        const orders = [
            ...lot('78207', 6, 1), ...lot('78228', 6, 2),
            ...lot('78237', 6, 3), ...lot('78201', 6, 4),
        ];
        const out = balanceAcross(orders, SETTINGS, POINTS);
        for (const r of out.rounds) expect(r.run.siteIds.length).toBeLessThanOrEqual(2);
    });
});

describe('a Tuesday at the busiest counter', () => {
    it('carries 155 stops across 7 drivers without losing one', () => {
        /* Discharge Pharmacy runs 155 a day (docs/volume-2026-h1.md). */
        const orders = [
            ...lot('78207', 55), ...lot('78228', 40), ...lot('78237', 30),
            ...lot('78201', 20), ...lot('78259', 10),
        ];
        const out = balanceAcross(orders, SETTINGS, POINTS);
        expect(allIds(out)).toHaveLength(155);
        expect(new Set(allIds(out)).size).toBe(155);
        expect(out.rounds).toHaveLength(7);
        const cap = Math.ceil((155 / 7) * 1.25);
        expect(Math.max(...counts(out))).toBeLessThanOrEqual(cap);
    });
});

/* ───────────── EVENING OUT A SPLIT THE CAP WOULD HAVE LEFT ALONE
 *
 * 3 December 2026. The evening-out pass was driven by the cap -- it broke
 * out the moment the heaviest round was under it -- and the cap is a
 * quarter above the even share, so on most real totals nothing is ever
 * over it and the pass did nothing whatsoever. The upper bound on a round
 * was enforced; there was no lower bound anywhere, so a thin round was
 * never a reason to move anything.
 *
 * Both halves below fail against the old pass, for two different reasons:
 * the first because no pile was over the cap, the second because the only
 * group available to move is bigger than the whole gap and the old pass
 * moved groups entire or not at all.
 */
describe('evening out a split the cap would have left alone', () => {
    it('tops up the thin round rather than stopping at the cap', () => {
        /* 64 deliveries, three drivers. The proximity pass packs 27/22/15
           and every one of those is at or under the cap of 27, so the old
           pass left it exactly so: a driver with twelve more stops than
           another, and the note blaming geography for it. */
        const orders = [...lot('78207', 40), ...lot('78228', 15), ...lot('78237', 9)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 3 }, POINTS);
        const c = counts(out);
        expect(c, 'these ZIPs are all within three miles of each other').toEqual([22, 21, 21]);
        expect(Math.max(...c) - Math.min(...c)).toBeLessThanOrEqual(1);
        expect(allIds(out)).toHaveLength(64);
        expect(out.notes.join(' ')).not.toMatch(/not evened further/);
    });

    it('moves part of a group when the whole of it would never fit', () => {
        /* 32 deliveries, two drivers, and the heavy round is one lump of
           78207. Moving all of it makes the receiver the new heavy round,
           so the old pass -- which could only move a whole group -- had
           nowhere to put it and stopped at 20/12. Every delivery in that
           lump is collected at the same counter and goes to the same ZIP,
           so half the gap can travel and nothing gets wider. */
        const orders = [...lot('78207', 30), ...lot('78228', 2)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 2 }, POINTS);
        expect(counts(out)).toEqual([16, 16]);
        expect(allIds(out)).toHaveLength(32);
        for (const r of out.rounds) expect(r.stretched).toBe(false);
    });

    it('still will not even out across the county', () => {
        /* THE LINE THAT DOES NOT MOVE. Twenty on the west side, six in the
           far north, three drivers. Levelling to 9/9/8 can only be done by
           sending somebody seventeen miles, so the thin round stays thin
           and the note says why. Evenness is bought with slack, never with
           somebody's afternoon. */
        const orders = [...lot('78207', 20), ...lot('78266', 6)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 3 }, POINTS);
        expect(counts(out)).toEqual([10, 10, 6]);
        for (const r of out.rounds) {
            expect(r.run.zips.includes('78207') && r.run.zips.includes('78266')).toBe(false);
        }
        expect(allIds(out)).toHaveLength(26);
        expect(out.notes.join(' ')).toMatch(/Rounds run from 6 to 10 stops/);
    });

    it('lets an already-wide round take work it is passing anyway', () => {
        /* A round the proximity pass had to stretch is over the width limit
           by definition. Measured against the limit it can never be given
           anything again, which is how a wide round and a thin one end up
           side by side helping nobody. It may take work inside the span it
           already drives -- that is free -- and here that is the move that
           evens the two. */
        const orders = [...lot('78207', 14), ...lot('78266', 4)];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 2 }, POINTS);
        expect(counts(out)).toEqual([9, 9]);
        expect(allIds(out)).toHaveLength(18);
    });

    it('terminates on a list built to make it wander', () => {
        /* The pass has a 500-iteration tripwire and must never reach it:
           the quantity it moves strictly lowers the sum of the squared
           round sizes, which is a positive integer. A list of many equal
           lumps is where a naive "shift from biggest to smallest" ping-pongs
           forever. */
        const orders = [
            ...lot('78207', 7), ...lot('78228', 7), ...lot('78237', 7),
            ...lot('78201', 7), ...lot('78259', 7),
        ];
        const out = balanceAcross(orders, { ...SETTINGS, drivers: 4 }, POINTS);
        const c = counts(out);
        expect(allIds(out)).toHaveLength(35);

        /* ── AND IT NO LONGER LEVELS THIS ONE, ON PURPOSE.
         *
         * Until 15 December this asserted a gap of one, which the pass
         * reached by cutting a seven between two drivers. Five ZIPs over
         * four drivers means one driver takes two of them whichever way
         * it is done, and the question answered that morning was which
         * cost to pay: 14/7/7/7 with every postcode whole, or 9/9/9/8
         * with one postcode on two rounds. Whole won.
         *
         * The termination property this test exists for is unchanged and
         * is what the length check above still proves -- a pass that
         * wandered would not return at all. */
        expect(c).toEqual([14, 7, 7, 7]);
        expect(out.notes.join(' ')).toMatch(/one ZIP on two drivers/);
    });
});

/* ═════════════════════ THE DOORSTEP, AND THE ZIP THAT STAYS WHOLE
 *
 * Asked for on 15 December 2026: cluster on the AWS geolocation we
 * already hold rather than the Google Maps API, keep same or similar
 * ZIPs with one driver, and spread the stops evenly.
 *
 * The 12 December split done by hand is the shape wanted -- twenty-seven
 * ZIPs over three drivers with exactly one of them shared -- so ZIP
 * integrity is the objective here and evenness is the tie-break, not the
 * other way round.
 */

/** `n` deliveries to one ZIP, each with its own doorstep. */
function lotAt(zip, pts, siteId = 1) {
    return pts.map((p) => ({
        id: next++, siteId, zip, zone: 1, dueAt: null,
        serviceType: 'scheduled', lat: p.lat, lng: p.lng,
    }));
}

const zipsOf = (b) => {
    const owners = new Map();
    b.rounds.forEach((r, i) => {
        for (const o of r.run.orderIds) void o;
        for (const z of r.run.zips) {
            if (!owners.has(z)) owners.set(z, new Set());
            owners.get(z).add(i);
        }
    });
    return owners;
};

describe('a ZIP goes whole, or it does not go', () => {
    /* THE MOVE THIS REFUSES. Four groups over three drivers lands 8/6/6,
       a gap of two. The old pass took floor(gap / 2) = 1 delivery off the
       heavy round to make it 7/7/6 -- a tidier column, and two drivers
       sent to the same postcode for the sake of one stop.

       78201's two are the smallest group on the heavy round, so they are
       exactly what that pass reached for first. */
    const SPLITTABLE = [
        ...lot('78207', 6),
        ...lot('78228', 6),
        ...lot('78237', 6),
        ...lot('78201', 2),
    ];

    it('leaves a ZIP under a driver\u2019s fair share with one driver', () => {
        const b = balanceAcross(SPLITTABLE, { ...SETTINGS, drivers: 3 }, POINTS);
        const owners = zipsOf(b);
        for (const [zip, rounds] of owners) {
            expect(rounds.size, `${zip} is on ${rounds.size} rounds`).toBe(1);
        }
        expect(owners.size).toBe(4);
    });

    it('accepts the uneven column that keeping them whole costs', () => {
        /* 8/6/6, not 7/7/6. Stated out loud because it is the trade the
           answer to the question made, and a reader finding this later
           should see it was chosen rather than missed. */
        const b = balanceAcross(SPLITTABLE, { ...SETTINGS, drivers: 3 }, POINTS);
        expect(counts(b)).toEqual([8, 6, 6]);
        expect(allIds(b)).toHaveLength(20);
    });

    it('still cuts the one group no driver could carry', () => {
        /* THE EXCEPTION THAT CANNOT BE HONOURED. 78207 at thirty over
           three drivers is bigger than any one of them, so it is cut --
           the alternative is one driver with thirty stops and two with
           three. A rule that cannot bend here is not a rule, it is a
           refusal to split the list. */
        const b = balanceAcross(
            [...lot('78207', 30), ...lot('78228', 3), ...lot('78237', 3)],
            { ...SETTINGS, drivers: 3 },
            POINTS,
        );
        expect(zipsOf(b).get('78207').size).toBeGreaterThan(1);
        expect(allIds(b)).toHaveLength(36);
    });
});

describe('measured from the doorstep, not the middle of the postcode', () => {
    /* WHAT A ZIP CENTRE DOES TO A BIG ZIP. Every delivery in it is the
       same point, so a round holding fifty-five of them reports a width
       of zero and the planner believes it. These two are both in 78207
       and five miles apart. */
    const FIVE_APART = lotAt('78207', [
        { lat: 29.4241, lng: -98.5353 },
        { lat: 29.4966, lng: -98.5353 },
    ]);

    it('reports the width between two doorsteps in one ZIP', () => {
        const b = balanceAcross(FIVE_APART, { ...SETTINGS, drivers: 1 }, POINTS);
        expect(b.rounds).toHaveLength(1);
        expect(b.rounds[0].spreadMiles).toBeGreaterThan(4);
        expect(b.rounds[0].spreadMiles).toBeLessThan(6);
    });

    it('reported zero for the same two before this, which was the bug', () => {
        /* The same two deliveries with no point on them: the centre of
           78207 twice, and a width of nothing. Kept as a test because it
           is what every round measured until 15 December, and it is what
           the fallback still measures for an address AWS has not looked
           up yet -- correct for that case, and wrong as a general rule. */
        const noPoint = FIVE_APART.map((o) => ({ ...o, lat: null, lng: null }));
        const b = balanceAcross(noPoint, { ...SETTINGS, drivers: 1 }, POINTS);
        expect(b.rounds[0].spreadMiles).toBe(0);
    });

    it('falls back per delivery, not per list', () => {
        /* A part-geocoded list is the normal state at the hour a
           dispatcher presses the button. The one with a point is measured
           from it; the one without is measured from its ZIP centre; and
           the round still gets a width rather than null. */
        /* The geocoded one sits two miles north of 78207's centre; the
           other has no point and is therefore measured AT that centre.
           A width of about two proves each was placed by its own rule --
           nulling the far one instead would have put both on the centre
           and measured zero, which is how the first draft of this test
           passed for the wrong reason. */
        const mixed = [
            { ...FIVE_APART[0], lat: 29.4531, lng: -98.5353 },
            { ...FIVE_APART[1], lat: null, lng: null },
        ];
        const b = balanceAcross(mixed, { ...SETTINGS, drivers: 1 }, POINTS);
        expect(b.rounds[0].spreadMiles).not.toBeNull();
        expect(b.rounds[0].spreadMiles).toBeGreaterThan(1.5);
        expect(b.rounds[0].spreadMiles).toBeLessThan(3);
    });

    it('gives up on a width only when a stop can be placed neither way', () => {
        /* No point on the order and no centre for its ZIP. A width over
           part of a round reads as the width of the round, so it is null
           rather than a number computed from the stops that happened to
           be placeable. */
        const b = balanceAcross(
            [...lot('78207', 2), ...lot('99999', 1)],
            { ...SETTINGS, drivers: 1 },
            POINTS,
        );
        expect(b.rounds[0].spreadMiles).toBeNull();
    });
});
