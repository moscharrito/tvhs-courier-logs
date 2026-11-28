/* Routing a day's stops, before any of it reaches Google.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * NOTHING HERE CALLS GOOGLE, and that is the point of the split this module
 * is written in. Every rule that could misroute somebody lives in
 * route-plan.ts, which makes no network call, so all of it can be checked
 * without a credential, an account or a charge.
 *
 * THE FIELD NAMES ARE CHECKED AGAINST GOOGLE'S REST REFERENCE, by name and
 * by shape, with anything unexpected treated as a failure. A misspelled
 * optional field does not error at Google: it is ignored, and the answer
 * comes back subtly wrong -- a cap that was never applied, a time window
 * that never existed. An allowlist catches that; a smoke test does not.
 *
 * Ported with the module from a standalone script whose own suite passed
 * against a stand-in for Google.
 */

import { describe, it, expect } from 'vitest';
import {
    validatePlan, buildRequest, planRequests, parseSolution, assertEveryStopOnce,
    parseTime, formatTime, parseDurationSeconds,
    RoutePlanError, SolutionIntegrityError,
} from '../src/core/routing/route-plan';

/* A day at one pharmacy. Invented coordinates around San Antonio; the ids
   are opaque, which is the only thing a real list would share with this. */
const SAMPLE = {
    label: 'SAMPLE-Discharge-2026-11-30',
    depot: { lat: 29.5079, lng: -98.5756 },
    shiftStart: '2026-11-30T14:00:00-06:00',
    shiftEnd: '2026-11-30T22:00:00-06:00',
    serviceMinutes: 5,
    drivers: [{ id: 'DRV-NORTH', name: 'North driver' }, { id: 'DRV-WEST', name: 'West driver' }],
    stops: [
        { id: 'STOP-0001', lat: 29.5202, lng: -98.5631, driverId: 'DRV-NORTH' },
        { id: 'STOP-0002', lat: 29.5417, lng: -98.5512, driverId: 'DRV-NORTH' },
        {
            id: 'STOP-0003', lat: 29.5689, lng: -98.4903, driverId: 'DRV-NORTH',
            windowStart: '2026-11-30T14:00:00-06:00', windowEnd: '2026-11-30T19:00:00-06:00',
        },
        { id: 'STOP-0004', lat: 29.5934, lng: -98.6120, driverId: 'DRV-NORTH' },
        { id: 'STOP-0005', lat: 29.4581, lng: -98.6502, driverId: 'DRV-WEST' },
        { id: 'STOP-0006', lat: 29.4420, lng: -98.6855, driverId: 'DRV-WEST' },
        { id: 'STOP-0007', lat: 29.4267, lng: -98.7011, driverId: 'DRV-WEST' },
        { id: 'STOP-0008', lat: 29.4705, lng: -98.6244, driverId: 'DRV-WEST' },
    ],
};
const clone = (x) => JSON.parse(JSON.stringify(x));
const fleetSample = () => {
    const s = clone(SAMPLE);
    s.stops.forEach((x) => { delete x.driverId; });
    return s;
};

/* ---- the field names Google's v1 REST reference allows ---- */
const ALLOWED = {
    request: ['label', 'timeout', 'model', 'considerRoadTraffic', 'solvingMode'],
    model: ['globalStartTime', 'globalEndTime', 'shipments', 'vehicles'],
    shipment: ['label', 'deliveries', 'loadDemands'],
    visit: ['arrivalLocation', 'duration', 'timeWindows'],
    latLng: ['latitude', 'longitude'],
    timeWindow: ['startTime', 'endTime'],
    vehicle: ['label', 'travelMode', 'startLocation', 'costPerHour', 'costPerKilometer', 'loadLimits'],
};
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/; // no fractional seconds
const DUR = /^\d+s$/;

const onlyKeys = (obj, allowed, what) => {
    for (const k of Object.keys(obj)) expect(allowed, `${what}: unexpected field "${k}"`).toContain(k);
};

function assertValidRequest(body) {
    onlyKeys(body, ALLOWED.request, 'request');
    expect(body.timeout).toMatch(DUR);
    if ('solvingMode' in body) expect(body.solvingMode).toBe('VALIDATE_ONLY');
    if ('considerRoadTraffic' in body) expect(body.considerRoadTraffic).toBe(true);

    const m = body.model;
    onlyKeys(m, ALLOWED.model, 'model');
    expect(m.globalStartTime).toMatch(TS);
    expect(m.globalEndTime).toMatch(TS);
    expect(Date.parse(m.globalEndTime)).toBeGreaterThan(Date.parse(m.globalStartTime));
    expect(m.shipments.length).toBeGreaterThan(0);
    expect(m.vehicles.length).toBeGreaterThan(0);

    for (const s of m.shipments) {
        onlyKeys(s, ALLOWED.shipment, 'shipment');
        expect(typeof s.label).toBe('string');
        expect(s.deliveries).toHaveLength(1);
        const v = s.deliveries[0];
        onlyKeys(v, ALLOWED.visit, 'visit');
        onlyKeys(v.arrivalLocation, ALLOWED.latLng, 'arrivalLocation');
        expect(typeof v.arrivalLocation.latitude).toBe('number');
        expect(typeof v.arrivalLocation.longitude).toBe('number');
        expect(v.duration).toMatch(DUR);
        for (const w of v.timeWindows ?? []) {
            onlyKeys(w, ALLOWED.timeWindow, 'timeWindow');
            expect(w.startTime).toMatch(TS);
            expect(w.endTime).toMatch(TS);
            /* Google refuses a window reaching outside the global pair. */
            expect(Date.parse(w.startTime)).toBeGreaterThanOrEqual(Date.parse(m.globalStartTime));
            expect(Date.parse(w.endTime)).toBeLessThanOrEqual(Date.parse(m.globalEndTime));
            expect(Date.parse(w.endTime)).toBeGreaterThan(Date.parse(w.startTime));
        }
        if (s.loadDemands) expect(s.loadDemands).toEqual({ stops: { amount: '1' } });
    }
    for (const v of m.vehicles) {
        onlyKeys(v, ALLOWED.vehicle, 'vehicle');
        expect(v.travelMode).toBe('DRIVING');
        onlyKeys(v.startLocation, ALLOWED.latLng, 'startLocation');
        expect(v.costPerHour).toBeGreaterThan(0);
        if (v.loadLimits) {
            expect(Object.keys(v.loadLimits)).toEqual(['stops']);
            expect(v.loadLimits.stops.maxLoad).toMatch(/^\d+$/); // int64 travels as a string
        }
    }
}

describe('times, where an hour wrong is a delivery outside its window', () => {
    it('converts an offset to UTC and drops fractional seconds', () => {
        expect(formatTime(parseTime('2026-11-30T14:00:00-06:00', 't'))).toBe('2026-11-30T20:00:00Z');
        expect(formatTime(parseTime('2026-11-28T05:31:30.412Z', 't'))).toBe('2026-11-28T05:31:30Z');
        expect(formatTime(parseTime('2026-11-28T05:31:30.412345Z', 't'))).toBe('2026-11-28T05:31:30Z');
        expect(formatTime(parseTime('2026-07-01T14:00-05:00', 't'))).toBe('2026-07-01T19:00:00Z');
    });

    it('refuses a time with no offset, because it is ambiguous', () => {
        expect(() => parseTime('2026-11-30T14:00:00', 'shiftStart')).toThrow(RoutePlanError);
        expect(() => parseTime('11/30/2026 2pm', 'shiftStart')).toThrow(RoutePlanError);
        expect(() => parseTime(undefined, 'shiftStart')).toThrow(RoutePlanError);
    });

    it('reads a duration, and treats an absent one as zero', () => {
        expect(parseDurationSeconds('90s')).toBe(90);
        expect(parseDurationSeconds('1.5s')).toBe(1.5);
        expect(parseDurationSeconds(undefined)).toBe(0);
        expect(() => parseDurationSeconds('5 minutes')).toThrow(SolutionIntegrityError);
    });
});

describe('what gets sent', () => {
    it('matches the API reference exactly, for one driver', () => {
        const v = validatePlan(SAMPLE);
        expect(v.mode).toBe('single');
        const jobs = planRequests(v);
        expect(jobs).toHaveLength(2);
        expect(jobs[0].body).toEqual({
            label: 'SAMPLE-Discharge-2026-11-30/DRV-NORTH',
            timeout: '10s',
            model: {
                globalStartTime: '2026-11-30T20:00:00Z',
                globalEndTime: '2026-12-01T04:00:00Z',
                shipments: [
                    { label: 'STOP-0001', deliveries: [{ arrivalLocation: { latitude: 29.5202, longitude: -98.5631 }, duration: '300s' }] },
                    { label: 'STOP-0002', deliveries: [{ arrivalLocation: { latitude: 29.5417, longitude: -98.5512 }, duration: '300s' }] },
                    {
                        label: 'STOP-0003',
                        deliveries: [{
                            arrivalLocation: { latitude: 29.5689, longitude: -98.4903 },
                            duration: '300s',
                            timeWindows: [{ startTime: '2026-11-30T20:00:00Z', endTime: '2026-12-01T01:00:00Z' }],
                        }],
                    },
                    { label: 'STOP-0004', deliveries: [{ arrivalLocation: { latitude: 29.5934, longitude: -98.612 }, duration: '300s' }] },
                ],
                vehicles: [{
                    label: 'DRV-NORTH', travelMode: 'DRIVING',
                    startLocation: { latitude: 29.5079, longitude: -98.5756 },
                    costPerHour: 60, costPerKilometer: 0.1,
                }],
            },
        });
        jobs.forEach((j) => { assertValidRequest(j.body); });
    });

    it('NOTHING ABOUT THE PATIENT LEAVES, even when the caller hands it over', () => {
        /* THE ONE THAT MATTERS MOST. The module reads four fields off a stop
           and a caller passing more must not have it forwarded by accident.
           Invented values: these are checked for ABSENCE, so a real one
           would prove nothing and would be a disclosure to write down. */
        const input = clone(SAMPLE);
        input.stops.forEach((s, i) => Object.assign(s, {
            patient: `Nerissa Quillane ${i}`,
            phone: '2105550100',
            address: '14 Rehearsal Way',
            rx: 'RX123',
            notes: 'Keep refrigerated',
        }));
        const sent = JSON.stringify(planRequests(validatePlan(input)).map((j) => j.body));
        for (const secret of ['Quillane', '2105550100', 'Rehearsal', 'RX123', 'refrigerated']) {
            expect(sent, `${secret} was about to be sent to Google`).not.toContain(secret);
        }
        /* What IS sent: the opaque id and the point, and that is the whole list. */
        expect(sent).toContain('STOP-0001');
        expect(sent).toContain('29.5202');
    });

    it('clusters as one request, one load per stop, a cap on every driver', () => {
        const v = validatePlan(fleetSample());
        expect(v.mode).toBe('fleet');
        expect(v.maxStopsPerDriver).toBe(5); // ceil(8 / 2 * 1.25)
        const [job] = planRequests(v);
        assertValidRequest(job.body);
        expect(job.body.timeout).toBe('45s');
        expect(job.body.model.vehicles).toHaveLength(2);
        expect(job.body.model.shipments).toHaveLength(8);
        for (const s of job.body.model.shipments) expect(s.loadDemands).toEqual({ stops: { amount: '1' } });
        for (const veh of job.body.model.vehicles) expect(veh.loadLimits).toEqual({ stops: { maxLoad: '5' } });
        expect('endLocation' in job.body.model.vehicles[0], 'the round ends at the last door').toBe(false);
    });

    it('trims a window wider than the shift instead of refusing it', () => {
        const input = clone(SAMPLE);
        input.stops[0].windowStart = '2026-11-30T09:00:00-06:00';
        input.stops[0].windowEnd = '2026-11-30T23:30:00-06:00';
        const [job] = planRequests(validatePlan(input));
        expect(job.body.model.shipments[0].deliveries[0].timeWindows)
            .toEqual([{ startTime: '2026-11-30T20:00:00Z', endTime: '2026-12-01T04:00:00Z' }]);
        assertValidRequest(job.body);
    });

    it('costs nothing for a driver with no stops', () => {
        const input = clone(SAMPLE);
        input.drivers.push({ id: 'DRV-SPARE' });
        const jobs = planRequests(validatePlan(input));
        expect(jobs).toHaveLength(3);
        expect(jobs.filter((j) => j.body !== null)).toHaveLength(2);
        expect(jobs[2].body).toBeNull();
    });

    it('passes considerRoadTraffic only when asked', () => {
        const on = clone(SAMPLE);
        on.considerRoadTraffic = true;
        planRequests(validatePlan(on)).forEach((j) => { expect(j.body.considerRoadTraffic).toBe(true); });
        planRequests(validatePlan(SAMPLE)).forEach((j) => { expect('considerRoadTraffic' in j.body).toBe(false); });
    });

    it('keeps shipments and vehicles in input order, which the parser depends on', () => {
        const body = buildRequest({ ...validatePlan(fleetSample()), timeoutSeconds: 30 });
        expect(body.model.shipments.map((s) => s.label)).toEqual(SAMPLE.stops.map((s) => s.id));
        expect(body.model.vehicles.map((x) => x.label)).toEqual(SAMPLE.drivers.map((d) => d.id));
    });
});

describe('the input checks, which exist to stop a bill or a wrong doorstep', () => {
    const bad = (mutate, pattern) => {
        const input = clone(SAMPLE);
        mutate(input);
        expect(() => validatePlan(input), String(pattern)).toThrow(pattern);
    };

    it('catches every mistake worth catching before anything is sent', () => {
        bad((i) => { delete i.stops[0].driverId; }, /driverId is set on 7 of 8/);
        bad((i) => { i.stops[1].id = i.stops[0].id; }, /Duplicate stop id/);
        bad((i) => { i.drivers[1].id = i.drivers[0].id; }, /Duplicate driver id/);
        bad((i) => { i.stops[0].driverId = 'NOBODY'; }, /is not in drivers/);
        bad((i) => { i.stops[0].lat = '29.5'; }, /numeric lat and lng/);
        bad((i) => { i.stops[0].lat = 0; i.stops[0].lng = 0; }, /0,0/);
        bad((i) => { i.stops[0].lat = 129; }, /out of range/);
        bad((i) => { i.shiftEnd = i.shiftStart; }, /shiftEnd must be after/);
        bad((i) => { i.shiftStart = '2026-11-30T14:00:00'; }, /UTC offset/);
        bad((i) => { i.stops[2].windowEnd = '2026-11-30T13:00:00-06:00'; }, /does not overlap the shift/);
        bad((i) => { i.drivers = []; }, /drivers must be/);
        bad((i) => { i.stops = []; }, /stops must be/);
        bad((i) => { i.stops[0].id = ''; }, /non-empty string id/);
        bad((i) => { i.serviceMinutes = -1; }, /serviceMinutes/);
        bad((i) => { delete i.depot; }, /depot/);
    });

    it('catches a geocode that landed in the wrong place', () => {
        /* A DROPPED MINUS SIGN IS THE REALISTIC ONE. It is a valid
           coordinate, it is in China, and nothing else would notice. */
        bad((i) => { i.stops[0].lat = 32.78; i.stops[0].lng = -96.8; }, /more than 100 miles.*STOP-0001/);
        bad((i) => { i.stops[0].lng = 98.5631; }, /more than 100 miles/);
    });

    it('refuses a cluster that cannot fit, rather than letting Google bill for it', () => {
        const f = fleetSample();
        f.maxStopsPerDriver = 3;
        expect(() => validatePlan(f)).toThrow(/2 drivers x 3 stops = 6, but there are 8 stops/);
    });
});

describe('reading the answer, where proto3 omits a zero', () => {
    const drivers = [{ id: 'A', name: '' }, { id: 'B', name: '' }];
    const stops = [{ id: 'S0' }, { id: 'S1' }, { id: 'S2' }];

    it('reads index 0 correctly when Google leaves the field out', () => {
        /* MISSING MEANS ZERO, NOT ABSENT. Read it as absent and the first
           driver's first stop belongs to nobody. */
        const response = {
            routes: [
                {
                    vehicleLabel: 'A',
                    visits: [{ shipmentIndex: 2, startTime: '2026-11-30T20:10:00Z' }, { startTime: '2026-11-30T20:20:00Z' }],
                    transitions: [
                        { travelDuration: '600s', travelDistanceMeters: 8046.72 },
                        { travelDuration: '300s', travelDistanceMeters: 1609.344 },
                        {},
                    ],
                    metrics: { travelDuration: '900s', travelDistanceMeters: 9656.064 },
                },
                { vehicleIndex: 1, vehicleLabel: 'B', visits: [{ shipmentIndex: 1 }] },
            ],
        };
        const { routes, skipped } = parseSolution(response, drivers, stops);
        expect(routes[0].stops.map((s) => s.stopId)).toEqual(['S2', 'S0']);
        expect(routes[1].stops.map((s) => s.stopId)).toEqual(['S1']);
        expect(routes[0].stops[0].driveMinutesFromPrev).toBe(10);
        expect(routes[0].stops[0].milesFromPrev).toBe(5);
        expect(routes[0].stops[1].milesFromPrev).toBe(1);
        expect(routes[0].driveMinutes).toBe(15);
        expect(routes[0].distanceMiles).toBe(6);
        expect(skipped).toHaveLength(0);
    });

    it('still lists a driver who was given nothing', () => {
        const { routes } = parseSolution({ routes: [{ visits: [{}] }] }, drivers, [{ id: 'S0' }]);
        expect(routes).toHaveLength(2);
        expect(routes[1].driverId).toBe('B');
        expect(routes[1].stopCount).toBe(0);
    });

    it('reports a skipped stop, including a skipped index 0', () => {
        const two = [{ id: 'S0' }, { id: 'S1' }];
        const { routes, skipped } = parseSolution(
            {
                routes: [{ visits: [{ shipmentIndex: 1 }] }],
                skippedShipments: [{ label: 'S0', reasons: [{ code: 'CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TIME_WINDOWS' }] }],
            },
            [{ id: 'A', name: '' }],
            two,
        );
        expect(routes[0].stops.map((s) => s.stopId)).toEqual(['S1']);
        expect(skipped).toEqual([{ stopId: 'S0', reasons: ['CANNOT_BE_PERFORMED_WITHIN_VEHICLE_TIME_WINDOWS'] }]);
    });

    it('refuses a broken answer rather than handing a driver a short list', () => {
        /* EVERY ONE OF THESE WOULD RENDER. A route missing a stop looks
           exactly like a route, and the patient nobody visits is not
           discovered until the evening. */
        const one = [{ id: 'A', name: '' }];
        const two = [{ id: 'S0' }, { id: 'S1' }];
        expect(() => parseSolution({ routes: [{ visits: [{}] }] }, one, two)).toThrow(/leaves out 1 stop/);
        expect(() => parseSolution({ routes: [{ visits: [{}, {}] }] }, one, two)).toThrow(/appears twice/);
        expect(() => parseSolution({ routes: [{ visits: [{ shipmentLabel: 'S1' }, { shipmentIndex: 1 }] }] }, one, two))
            .toThrow(/does not match stop/);
        expect(() => parseSolution({ routes: [{ vehicleIndex: 4, visits: [] }] }, one, two)).toThrow(/not one of 1 drivers/);
        expect(() => parseSolution({ routes: [{ visits: [{ shipmentIndex: 9 }] }] }, one, two)).toThrow(/not one of 2 stops/);
        expect(() => parseSolution({ routes: [{ visits: [{}] }, { visits: [{ shipmentIndex: 1 }] }] }, one, two))
            .toThrow(/two routes/);
        expect(() => parseSolution(
            { routes: [{ visits: [{}, { shipmentIndex: 1 }] }], skippedShipments: [{ index: 1 }] }, one, two,
        )).toThrow(/both routed and skipped/);
        expect(() => parseSolution(null, one, two)).toThrow(SolutionIntegrityError);
    });

    it('checks the whole day across separate requests, not just one answer', () => {
        /* In single mode each driver is its own request, so no one answer
           can see a stop handed to two drivers. This is where that lands. */
        const routes = [
            { stops: [{ stopId: 'S0' }, { stopId: 'S1' }] },
            { stops: [{ stopId: 'S1' }] },
        ];
        expect(() => assertEveryStopOnce(routes, [], 2)).toThrow(/S1 appears more than once/);
        expect(() => assertEveryStopOnce([{ stops: [{ stopId: 'S0' }] }], [], 2)).toThrow(/has 1 stops but the input had 2/);
        expect(() => assertEveryStopOnce([{ stops: [{ stopId: 'S0' }] }], [{ stopId: 'S1' }], 2)).not.toThrow();
    });
});
