/* Putting a day's stops into driving order, and into clusters.
 *
 * Ticket 7.14. Google Maps Platform Route Optimization API v1, REST,
 * projects.optimizeTours.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PART THAT IS NOT A TECHNICAL DECISION.
 *
 * A patient's doorstep coordinate is protected health information. It is a
 * sharper locator than the street address it was geocoded from, and a
 * request that says "a medical courier is delivering to these points today"
 * discloses that somebody at each of them is receiving healthcare. The name
 * being absent does not change that; core/notify/twilio.ts reasons the same
 * way about a phone number.
 *
 * Google's PUBLIC HIPAA covered-services list does not include Google Maps
 * Platform. It was checked on 28 November 2026 and has no Maps entries at
 * all. On the same day the business owner confirmed that TAG holds a BAA
 * from Google covering this use, which is a different and narrower claim
 * than the public list: a negotiated agreement rather than a self-serve one.
 *
 * THAT DISTINCTION IS WRITTEN DOWN HERE ON PURPOSE. Anybody who checks the
 * public list later will find Maps absent and conclude this file is a
 * mistake. It is not; it rests on an agreement that is not on that page. If
 * the agreement cannot be produced, this file is the thing to switch off,
 * and core/geo/aws-location.ts is the provider already under a BAA that
 * patient coordinates would go back to.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHAT IS SENT, WHICH IS STILL AS LITTLE AS THE JOB ALLOWS.
 *
 * Per stop: an opaque TAG stop id, a latitude and a longitude. No name, no
 * telephone number, no address text, no reference, no medication, nothing
 * about the order. The id is a key only TAG can resolve. A BAA is a reason
 * to be able to send something, not a reason to send more of it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * TWO MODES, CHOSEN BY THE DATA RATHER THAN BY A FLAG.
 *
 *   single  Every stop already names a driver, because dispatch assigned by
 *           ZIP territory. One request per driver, one vehicle in each, and
 *           Google only puts that driver's stops in order. Billed at the
 *           Single Vehicle Routing rate.
 *
 *   fleet   No stop names a driver. One request holding every driver, and
 *           Google decides who takes what -- which is the clustering this
 *           was wanted for. Billed at the Fleet Routing rate.
 *
 * A half-assigned list is refused rather than guessed at, because both
 * readings of it are expensive: treating it as single strands the unassigned
 * stops, and treating it as fleet silently overrides dispatch.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS FILE MAKES NO NETWORK CALL.
 *
 * Validation, request building and answer parsing are here; the HTTP and the
 * service-account signing are in google-route-optimization.ts. The split is
 * what lets every rule below be tested without a credential, an account or a
 * charge -- and the rules are the part that can quietly misroute somebody.
 *
 * Ported from a standalone ESM script whose own 22 tests passed against a
 * stand-in for Google. The server is CommonJS under `strict` with
 * noUncheckedIndexedAccess and exactOptionalPropertyTypes, so the shapes
 * below are stricter than the original's, and the CLI has not come with it.
 */

const LOAD_TYPE = 'stops';
const METERS_PER_MILE = 1609.344;
const EARTH_RADIUS_MILES = 3958.7613;

export const ROUTE_DEFAULTS = Object.freeze({
    /** Minutes at the door, when the caller does not say. */
    serviceMinutes: 5,
    /** The cost of an hour of a driver's time. Shapes the answer: raise it
     *  and Google trades distance for finishing sooner. */
    costPerHour: 60,
    /** A light tie-breaker towards shorter driving, not a fuel figure. */
    costPerKilometer: 0.1,
    singleTimeoutSeconds: 10,
    fleetTimeoutSeconds: 45,
    /** A bad geocode reads as a real point. This is the only thing standing
     *  between a dropped minus sign and a driver sent to another state. */
    maxMilesFromDepot: 100,
    /** Default cap per driver = ceil(stops / drivers * this). Above 1 so a
     *  cluster can be uneven; finite so one driver cannot take the lot. */
    fleetCapSlack: 1.25,
});

export class RoutePlanError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RoutePlanError';
    }
}

/** Google's answer did not account for every stop. Never shown to a driver. */
export class SolutionIntegrityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SolutionIntegrityError';
    }
}

/* ─────────────────────────────────────────────────────────── time */

/* A time with no offset is ambiguous, and the ambiguity is an hour twice a
   year in the one direction that matters: a shift that starts an hour late
   silently drops the first deliveries outside every window. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Epoch ms from an ISO 8601 time carrying Z or a UTC offset. */
export function parseTime(value: unknown, field: string): number {
    if (typeof value !== 'string' || !ISO_WITH_ZONE.test(value)) {
        throw new RoutePlanError(
            `${field} must be an ISO 8601 time with "Z" or a UTC offset, `
            + `for example 2026-11-27T14:00:00-06:00 (got ${JSON.stringify(value)})`,
        );
    }
    const ms = Date.parse(value.replace(/\.\d+/, ''));
    if (Number.isNaN(ms)) throw new RoutePlanError(`${field} is not a valid time: ${value}`);
    return ms;
}

/** Google rejects a timestamp carrying fractional seconds. */
export function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** "123s" or "123.5s" from Google. Absent means zero: proto3 JSON omits it. */
export function parseDurationSeconds(value: unknown): number {
    if (value === undefined || value === null) return 0;
    const m = /^(-?\d+(?:\.\d+)?)s$/.exec(String(value));
    if (!m) throw new SolutionIntegrityError(`Unexpected duration from Google: ${JSON.stringify(value)}`);
    return Number(m[1]);
}

/* ────────────────────────────────────────────────────── the input */

export interface Point { lat: number; lng: number }

export interface RouteStopInput {
    id: string;
    lat: number;
    lng: number;
    driverId?: string | null;
    windowStart?: string;
    windowEnd?: string;
    serviceMinutes?: number;
}

export interface RouteDriverInput { id: string; name?: string }

export interface RoutePlanInput {
    label?: string;
    depot: Point;
    shiftStart: string;
    shiftEnd: string;
    drivers: RouteDriverInput[];
    stops: RouteStopInput[];
    serviceMinutes?: number;
    maxStopsPerDriver?: number;
    considerRoadTraffic?: boolean;
    maxMilesFromDepot?: number;
}

interface Window { startMs: number; endMs: number }

export interface PlannedStop {
    id: string;
    lat: number;
    lng: number;
    serviceSeconds: number;
    window: Window | null;
    driverId: string | null;
}

export interface PlannedDriver { id: string; name: string }

export interface ValidatedPlan {
    label: string;
    depot: Point;
    shiftStartMs: number;
    shiftEndMs: number;
    drivers: PlannedDriver[];
    stops: PlannedStop[];
    mode: 'single' | 'fleet';
    maxStopsPerDriver: number | null;
    considerRoadTraffic: boolean;
}

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function checkPoint(p: unknown, what: string): asserts p is Point {
    const q = p as Point | undefined;
    if (!q || !isNum(q.lat) || !isNum(q.lng)) throw new RoutePlanError(`${what} needs numeric lat and lng`);
    if (q.lat < -90 || q.lat > 90 || q.lng < -180 || q.lng > 180) {
        throw new RoutePlanError(`${what} has lat/lng out of range (${q.lat}, ${q.lng})`);
    }
    /* Null Island. A failed geocode that defaulted to zero is the commonest
       way a stop ends up somewhere nobody notices until a driver is lost. */
    if (q.lat === 0 && q.lng === 0) throw new RoutePlanError(`${what} is at 0,0 -- missing map point`);
}

function haversineMiles(a: Point, b: Point): number {
    const rad = (d: number): number => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

function checkId(id: unknown, what: string): asserts id is string {
    if (typeof id !== 'string' || id.trim() === '') throw new RoutePlanError(`${what} needs a non-empty string id`);
}

function positive(value: unknown, fallback: number, field: string): number {
    if (value === undefined || value === null) return fallback;
    if (!isNum(value) || value < 0) throw new RoutePlanError(`${field} must be a number >= 0`);
    return value;
}

/** Check and normalise. Every refusal names the stop or field at fault. */
export function validatePlan(input: RoutePlanInput): ValidatedPlan {
    if (!input || typeof input !== 'object') throw new RoutePlanError('Input must be an object');

    checkPoint(input.depot, 'depot');
    const depot: Point = { lat: input.depot.lat, lng: input.depot.lng };

    const shiftStartMs = parseTime(input.shiftStart, 'shiftStart');
    const shiftEndMs = parseTime(input.shiftEnd, 'shiftEnd');
    if (shiftEndMs <= shiftStartMs) throw new RoutePlanError('shiftEnd must be after shiftStart');
    if (shiftEndMs - shiftStartMs > 24 * 3600 * 1000) throw new RoutePlanError('Shift is longer than 24 hours');

    if (!Array.isArray(input.drivers) || input.drivers.length === 0) {
        throw new RoutePlanError('drivers must be a non-empty list');
    }
    const driverIds = new Set<string>();
    const drivers: PlannedDriver[] = input.drivers.map((d, i) => {
        checkId(d?.id, `drivers[${i}]`);
        if (driverIds.has(d.id)) throw new RoutePlanError(`Duplicate driver id: ${d.id}`);
        driverIds.add(d.id);
        return { id: d.id, name: typeof d.name === 'string' ? d.name : '' };
    });

    if (!Array.isArray(input.stops) || input.stops.length === 0) {
        throw new RoutePlanError('stops must be a non-empty list');
    }
    const defaultService = positive(input.serviceMinutes, ROUTE_DEFAULTS.serviceMinutes, 'serviceMinutes');
    const maxMiles = positive(input.maxMilesFromDepot, ROUTE_DEFAULTS.maxMilesFromDepot, 'maxMilesFromDepot');

    const stopIds = new Set<string>();
    const tooFar: string[] = [];
    const stops: PlannedStop[] = input.stops.map((s, i) => {
        checkId(s?.id, `stops[${i}]`);
        if (stopIds.has(s.id)) throw new RoutePlanError(`Duplicate stop id: ${s.id} (every stop needs its own id)`);
        stopIds.add(s.id);
        checkPoint(s, `stop ${s.id}`);
        if (maxMiles > 0 && haversineMiles(depot, s as Point) > maxMiles) tooFar.push(s.id);

        const serviceSeconds = Math.round(
            positive(s.serviceMinutes, defaultService, `stop ${s.id} serviceMinutes`) * 60,
        );

        let window: Window | null = null;
        if (s.windowStart !== undefined || s.windowEnd !== undefined) {
            const ws = s.windowStart !== undefined ? parseTime(s.windowStart, `stop ${s.id} windowStart`) : shiftStartMs;
            const we = s.windowEnd !== undefined ? parseTime(s.windowEnd, `stop ${s.id} windowEnd`) : shiftEndMs;
            /* TRIMMED TO THE SHIFT RATHER THAN REFUSED. Google rejects a
               window reaching outside globalStartTime/globalEndTime, and a
               pharmacy writing "any time today" against an afternoon shift
               means the afternoon, not an error. */
            const startMs = Math.max(ws, shiftStartMs);
            const endMs = Math.min(we, shiftEndMs);
            if (endMs <= startMs) throw new RoutePlanError(`Stop ${s.id}: delivery window does not overlap the shift`);
            window = { startMs, endMs };
        }

        let driverId: string | null = null;
        if (s.driverId !== undefined && s.driverId !== null && s.driverId !== '') {
            if (!driverIds.has(s.driverId)) {
                throw new RoutePlanError(`Stop ${s.id}: driverId ${JSON.stringify(s.driverId)} is not in drivers`);
            }
            driverId = s.driverId;
        }
        return { id: s.id, lat: s.lat, lng: s.lng, serviceSeconds, window, driverId };
    });

    if (tooFar.length > 0) {
        throw new RoutePlanError(
            `These stops are more than ${maxMiles} miles from the pharmacy, `
            + `so check their map points before routing anybody: ${tooFar.join(', ')}`,
        );
    }

    const assigned = stops.filter((s) => s.driverId !== null).length;
    if (assigned !== 0 && assigned !== stops.length) {
        throw new RoutePlanError(
            `driverId is set on ${assigned} of ${stops.length} stops. `
            + 'Set it on every stop (one route each) or on none (let Google cluster them).',
        );
    }
    const mode: 'single' | 'fleet' = assigned === stops.length ? 'single' : 'fleet';

    let maxStopsPerDriver: number | null = null;
    if (mode === 'fleet') {
        if (input.maxStopsPerDriver !== undefined && input.maxStopsPerDriver !== null) {
            if (!Number.isInteger(input.maxStopsPerDriver) || input.maxStopsPerDriver < 1) {
                throw new RoutePlanError('maxStopsPerDriver must be a whole number >= 1');
            }
            maxStopsPerDriver = input.maxStopsPerDriver;
        } else {
            maxStopsPerDriver = Math.ceil((stops.length / drivers.length) * ROUTE_DEFAULTS.fleetCapSlack);
        }
        /* CAUGHT HERE RATHER THAN BY GOOGLE. Google would answer, and the
           answer would be a bill plus a pile of skipped stops that read as
           a routing failure rather than as arithmetic nobody did. */
        if (maxStopsPerDriver * drivers.length < stops.length) {
            throw new RoutePlanError(
                `${drivers.length} drivers x ${maxStopsPerDriver} stops = ${maxStopsPerDriver * drivers.length}, `
                + `but there are ${stops.length} stops. Add drivers or raise maxStopsPerDriver.`,
            );
        }
    }

    return {
        label: typeof input.label === 'string' && input.label !== '' ? input.label : 'TAG',
        depot,
        shiftStartMs,
        shiftEndMs,
        drivers,
        stops,
        mode,
        maxStopsPerDriver,
        considerRoadTraffic: input.considerRoadTraffic === true,
    };
}

/* ──────────────────────────────────────────────── the request body */

interface LatLng { latitude: number; longitude: number }
interface TimeWindow { startTime: string; endTime: string }
interface Visit { arrivalLocation: LatLng; duration: string; timeWindows?: TimeWindow[] }
interface Shipment { label: string; deliveries: Visit[]; loadDemands?: Record<string, { amount: string }> }
interface Vehicle {
    label: string;
    travelMode: 'DRIVING';
    startLocation: LatLng;
    costPerHour: number;
    costPerKilometer: number;
    loadLimits?: Record<string, { maxLoad: string }>;
}
export interface OptimizeToursBody {
    label: string;
    timeout: string;
    model: { globalStartTime: string; globalEndTime: string; shipments: Shipment[]; vehicles: Vehicle[] };
    considerRoadTraffic?: boolean;
    solvingMode?: 'VALIDATE_ONLY';
}

/**
 * One OptimizeToursRequest.
 *
 * shipments[i] IS stops[i] AND vehicles[i] IS drivers[i]. parseSolution
 * reads Google's answer by index and nothing re-sorts either list, so that
 * correspondence is load-bearing rather than tidy.
 */
export function buildRequest(args: {
    label: string;
    depot: Point;
    shiftStartMs: number;
    shiftEndMs: number;
    drivers: PlannedDriver[];
    stops: PlannedStop[];
    maxStopsPerDriver?: number | null;
    considerRoadTraffic?: boolean;
    timeoutSeconds: number;
    validateOnly?: boolean;
}): OptimizeToursBody {
    const useLoads = args.maxStopsPerDriver !== null && args.maxStopsPerDriver !== undefined;

    const shipments: Shipment[] = args.stops.map((s) => {
        const visit: Visit = {
            arrivalLocation: { latitude: s.lat, longitude: s.lng },
            duration: `${s.serviceSeconds}s`,
        };
        if (s.window) {
            visit.timeWindows = [{ startTime: formatTime(s.window.startMs), endTime: formatTime(s.window.endMs) }];
        }
        const shipment: Shipment = { label: s.id, deliveries: [visit] };
        /* One unit of "stops" per delivery, so a cap is a count of doors
           rather than of parcels. A patient with three boxes is one stop. */
        if (useLoads) shipment.loadDemands = { [LOAD_TYPE]: { amount: '1' } };
        return shipment;
    });

    /* NO endLocation, DELIBERATELY. The driver finishes at the last door and
       goes home; making them return to the pharmacy would add a leg nobody
       drives and would reshape every route to make that leg short. */
    const vehicles: Vehicle[] = args.drivers.map((d) => {
        const vehicle: Vehicle = {
            label: d.id,
            travelMode: 'DRIVING',
            startLocation: { latitude: args.depot.lat, longitude: args.depot.lng },
            costPerHour: ROUTE_DEFAULTS.costPerHour,
            costPerKilometer: ROUTE_DEFAULTS.costPerKilometer,
        };
        if (useLoads) vehicle.loadLimits = { [LOAD_TYPE]: { maxLoad: String(args.maxStopsPerDriver) } };
        return vehicle;
    });

    const body: OptimizeToursBody = {
        label: args.label,
        timeout: `${args.timeoutSeconds}s`,
        model: {
            globalStartTime: formatTime(args.shiftStartMs),
            globalEndTime: formatTime(args.shiftEndMs),
            shipments,
            vehicles,
        },
    };
    if (args.considerRoadTraffic === true) body.considerRoadTraffic = true;
    if (args.validateOnly === true) body.solvingMode = 'VALIDATE_ONLY';
    return body;
}

/** Split a validated plan into the requests to send. */
export function planRequests(
    v: ValidatedPlan,
    opts: { validateOnly?: boolean; timeoutSeconds?: number } = {},
): { drivers: PlannedDriver[]; stops: PlannedStop[]; body: OptimizeToursBody | null }[] {
    const common = {
        depot: v.depot,
        shiftStartMs: v.shiftStartMs,
        shiftEndMs: v.shiftEndMs,
        considerRoadTraffic: v.considerRoadTraffic,
        validateOnly: opts.validateOnly === true,
    };
    if (v.mode === 'fleet') {
        return [{
            drivers: v.drivers,
            stops: v.stops,
            body: buildRequest({
                ...common,
                label: v.label,
                drivers: v.drivers,
                stops: v.stops,
                maxStopsPerDriver: v.maxStopsPerDriver,
                timeoutSeconds: opts.timeoutSeconds ?? ROUTE_DEFAULTS.fleetTimeoutSeconds,
            }),
        }];
    }
    return v.drivers.map((driver) => {
        const stops = v.stops.filter((s) => s.driverId === driver.id);
        /* A DRIVER WITH NO STOPS COSTS NOTHING. body null means nothing is
           sent for them, and they still appear in the answer with an empty
           route -- a rota of eight on a quiet morning should not be eight
           requests. */
        if (stops.length === 0) return { drivers: [driver], stops, body: null };
        return {
            drivers: [driver],
            stops,
            body: buildRequest({
                ...common,
                label: `${v.label}/${driver.id}`,
                drivers: [driver],
                stops,
                timeoutSeconds: opts.timeoutSeconds ?? ROUTE_DEFAULTS.singleTimeoutSeconds,
            }),
        };
    });
}

/* ─────────────────────────────────────────────────── the answer */

const round1 = (x: number): number => Math.round(x * 10) / 10;

export interface RoutedStop {
    seq: number;
    stopId: string;
    eta: string | null;
    driveMinutesFromPrev: number;
    milesFromPrev: number;
}
export interface DriverRoute {
    driverId: string;
    driverName: string;
    departAt: string | null;
    finishAt: string | null;
    stopCount: number;
    driveMinutes: number;
    distanceMiles: number;
    stops: RoutedStop[];
}
export interface SkippedStop { stopId: string; reasons: string[] }

/**
 * Google's answer, turned into routes.
 *
 * PROTO3 JSON LEAVES OUT A FIELD WHOSE VALUE IS ZERO. So a missing
 * vehicleIndex or shipmentIndex means index 0, not "absent" -- read it as
 * absent and the first driver's first stop silently belongs to nobody. Every
 * `?? 0` below is that rule and not a convenience.
 *
 * EVERYTHING HERE REFUSES RATHER THAN REPAIRS. A plausible-looking route
 * that quietly lost a stop is a patient nobody visits and nobody misses
 * until the evening; an exception is a dispatcher looking at a screen.
 */
export function parseSolution(
    response: unknown,
    drivers: PlannedDriver[],
    stops: PlannedStop[],
): { routes: DriverRoute[]; skipped: SkippedStop[] } {
    if (!response || typeof response !== 'object') throw new SolutionIntegrityError('Empty response from Google');
    const res = response as {
        routes?: {
            vehicleIndex?: number; vehicleLabel?: string;
            vehicleStartTime?: string; vehicleEndTime?: string;
            visits?: { shipmentIndex?: number; shipmentLabel?: string; startTime?: string }[];
            transitions?: { travelDuration?: string; travelDistanceMeters?: number }[];
            metrics?: { travelDuration?: string; travelDistanceMeters?: number };
        }[];
        skippedShipments?: { index?: number; label?: string; reasons?: { code?: string }[] }[];
    };

    const placed = new Map<string, string | null>();
    const byVehicle = new Map<number, DriverRoute>();

    for (const route of res.routes ?? []) {
        const vehicleIndex = route.vehicleIndex ?? 0;
        const driver = drivers[vehicleIndex];
        if (!Number.isInteger(vehicleIndex) || !driver) {
            throw new SolutionIntegrityError(
                `Google returned vehicleIndex ${vehicleIndex}, which is not one of ${drivers.length} drivers`,
            );
        }
        if (byVehicle.has(vehicleIndex)) {
            throw new SolutionIntegrityError(`Google returned two routes for driver ${driver.id}`);
        }
        /* The label is sent so that it can be checked here. An index that
           has drifted against a label is the failure that would hand one
           driver another's round, and it is invisible downstream. */
        if (route.vehicleLabel !== undefined && route.vehicleLabel !== driver.id) {
            throw new SolutionIntegrityError(`Route label ${route.vehicleLabel} does not match driver ${driver.id}`);
        }

        const visits = route.visits ?? [];
        const transitions = route.transitions ?? [];
        const outStops: RoutedStop[] = visits.map((visit, i) => {
            const shipmentIndex = visit.shipmentIndex ?? 0;
            const stop = stops[shipmentIndex];
            if (!Number.isInteger(shipmentIndex) || !stop) {
                throw new SolutionIntegrityError(
                    `Google returned shipmentIndex ${shipmentIndex}, which is not one of ${stops.length} stops`,
                );
            }
            if (visit.shipmentLabel !== undefined && visit.shipmentLabel !== stop.id) {
                throw new SolutionIntegrityError(`Visit label ${visit.shipmentLabel} does not match stop ${stop.id}`);
            }
            if (placed.has(stop.id)) throw new SolutionIntegrityError(`Stop ${stop.id} appears twice in Google's routes`);
            placed.set(stop.id, driver.id);
            const leg = transitions[i] ?? {};
            return {
                seq: i + 1,
                stopId: stop.id,
                eta: visit.startTime ?? null,
                driveMinutesFromPrev: round1(parseDurationSeconds(leg.travelDuration) / 60),
                milesFromPrev: round1((leg.travelDistanceMeters ?? 0) / METERS_PER_MILE),
            };
        });

        const metrics = route.metrics ?? {};
        byVehicle.set(vehicleIndex, {
            driverId: driver.id,
            driverName: driver.name,
            departAt: route.vehicleStartTime ?? null,
            finishAt: route.vehicleEndTime ?? null,
            stopCount: outStops.length,
            driveMinutes: round1(parseDurationSeconds(metrics.travelDuration) / 60),
            distanceMiles: round1((metrics.travelDistanceMeters ?? 0) / METERS_PER_MILE),
            stops: outStops,
        });
    }

    const skipped: SkippedStop[] = [];
    for (const s of res.skippedShipments ?? []) {
        const index = s.index ?? 0;
        const stop = stops[index];
        if (!Number.isInteger(index) || !stop) {
            throw new SolutionIntegrityError(`Google skipped shipment index ${index}, which is not a stop`);
        }
        if (s.label !== undefined && s.label !== stop.id) {
            throw new SolutionIntegrityError(`Skipped label ${s.label} does not match stop ${stop.id}`);
        }
        if (placed.has(stop.id)) throw new SolutionIntegrityError(`Stop ${stop.id} is both routed and skipped`);
        placed.set(stop.id, null);
        skipped.push({ stopId: stop.id, reasons: (s.reasons ?? []).map((r) => r.code ?? 'UNKNOWN') });
    }

    const missing = stops.filter((s) => !placed.has(s.id)).map((s) => s.id);
    if (missing.length > 0) {
        throw new SolutionIntegrityError(
            `Google's answer leaves out ${missing.length} stop(s): ${missing.join(', ')}`,
        );
    }

    /* One entry per driver, in driver order, INCLUDING the ones with no
       stops. A dispatcher comparing a screen against a rota needs the empty
       rounds to be visibly empty rather than absent. */
    const routes: DriverRoute[] = drivers.map((d, i) => byVehicle.get(i) ?? {
        driverId: d.id,
        driverName: d.name,
        departAt: null,
        finishAt: null,
        stopCount: 0,
        driveMinutes: 0,
        distanceMiles: 0,
        stops: [],
    });
    return { routes, skipped };
}

/** Every stop appears exactly once across every request's answer. */
export function assertEveryStopOnce(
    routes: DriverRoute[],
    skipped: SkippedStop[],
    expected: number,
): void {
    const seen = new Set<string>();
    for (const id of [...routes.flatMap((r) => r.stops.map((s) => s.stopId)), ...skipped.map((s) => s.stopId)]) {
        if (seen.has(id)) throw new SolutionIntegrityError(`Stop ${id} appears more than once in the result`);
        seen.add(id);
    }
    if (seen.size !== expected) {
        throw new SolutionIntegrityError(`Result has ${seen.size} stops but the input had ${expected}`);
    }
}
