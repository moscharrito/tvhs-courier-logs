/* Typed application configuration.
 *
 * One object, built once from the environment, validated up front. Startup
 * fails with a message that names every missing or invalid variable rather
 * than surfacing as an obscure error later.
 *
 * server.js (legacy TVHS) still reads process.env directly; loadConfig() runs
 * before it is required, so a bad environment never reaches the legacy code.
 * Later tickets replace those reads with this object. */

import path from 'node:path';
import { z } from 'zod';

export type NodeEnv = 'development' | 'test' | 'production';

export interface Config {
    /** Wrong but not fatal. An optional integration that is half configured
     *  belongs here: a courier cannot record a handover against a server
     *  that refused to start. Logged at boot. */
    warnings: string[];
    nodeEnv: NodeEnv;
    isProduction: boolean;
    port: number;
    timezone: string;
    sessionSecret: string;
    /**
     * Proxy hops to trust for req.ip and req.protocol.
     *
     * TWO IN PRODUCTION, AND IT WAS ONE, WHICH WAS WRONG BY EXACTLY ONE HOP.
     * The chain is client -> Cloudflare -> Render -> this process. Trusting
     * one hop stops at Cloudflare's edge, so every session row, every audit
     * entry and every throttle bucket was keyed on a Cloudflare address
     * instead of on the person. Two things followed:
     *
     *   The IP shown to somebody on the sign-in screen said Cloudflare on
     *   every row, so the one question it exists to answer, "do I recognise
     *   this", could not be answered.
     *
     *   Password and PIN throttling is keyed per IP. Everybody arriving
     *   through the same Cloudflare edge shared one allowance: a stranger
     *   guessing could spend the allowance of unrelated people, and spreading
     *   guesses across edges bought more attempts.
     *
     * THE CAVEAT, which belongs to the infrastructure rather than to this
     * line: trusting hops means trusting X-Forwarded-For, and a request that
     * reaches the origin WITHOUT going through Cloudflare can put whatever it
     * likes in that header. Closing it means refusing direct traffic to the
     * Render URL (authenticated origin pulls, or a shared secret header).
     * Until that is done this is an improvement on a wrong value rather than
     * a guarantee of a right one. TRUST_PROXY overrides it without a deploy.
     */
    trustProxy: number;
    geo: {
        /** Google Maps key. Sites only: see src/core/geo/provider.ts. */
        googleApiKey: string | undefined;
        /** Amazon Location, when every one of its five values is present. */
        awsLocation: {
            region: string;
            placeIndexName: string;
            routeCalculatorName: string;
            accessKeyId: string;
            secretAccessKey: string;
        } | undefined;
        /** Lookups per provider per day before everything is refused. */
        dailyCeiling: number;
        /** Draw a map of a patient's address inside the courier app.
         *  Deliberately NOT implied by the key: see modules/uh/directions.ts. */
        embedMaps: boolean;
        /**
         * The day the permission to geocode delivery addresses lapses, or
         * undefined when there is none. Granted only while every address in
         * the system is invented; see UH_PATIENT_GEOCODE_UNTIL.
         */
        patientGeocodeUntil: string | undefined;
        /** Whether that permission is live right now. Computed at boot. */
        patientGeocodeAllowed: boolean;
        /** How it is permitted: by a signed agreement, or by the dated grant
         *  that exists for a test phase. The difference is what go-live
         *  reports, and they are not the same thing at all. */
        patientGeocodeBasis: 'baa' | 'temporary grant' | 'none';
    };
    retention: {
        /** Days a courier's shift track is kept. Undefined means nobody has
         *  decided, and tracking refuses to record anything at all. */
        locationTraceDays: number | undefined;
    };
    /** Seconds between unclaimed sweeps. Undefined means it does not run. */
    sweepIntervalSeconds: number | undefined;
    db: {
        /** libsql:// (Turso) or file: URL */
        url: string;
        authToken: string | undefined;
        kind: 'turso' | 'file';
    };
    files: {
        enabled: boolean;
        s3: {
            bucket: string;
            region: string;
            accessKeyId: string;
            secretAccessKey: string;
            kmsKeyId: string | undefined;
        } | undefined;
    };
    /** Outbound email, through SES. Bodies never carry patient data: see
     *  core/notify/ses.ts, which refuses rather than trims. */
    mail: {
        enabled: boolean;
        ses: {
            region: string;
            accessKeyId: string;
            secretAccessKey: string;
            from: string;
        } | undefined;
        /** A second transport, for reset codes only, while SES is in the
         *  sandbox and will not deliver to an unverified recipient. Absent
         *  or disabled means reset codes go through SES like everything
         *  else, which is correct the moment production access lands.
         *  See core/notify/http-mail.ts. */
        http: {
            enabled: boolean;
            endpoint: string | undefined;
            apiKey: string | undefined;
            from: string | undefined;
        } | undefined;
        /** Where every notification tells the reader to go. https only. */
        portalUrl: string;
        /** SNS topic for bounces and complaints. Undefined disables the webhook. */
        snsTopicArn: string | undefined;
    };
    /** Texting patients. The only channel that reaches somebody who is not a
     *  user of this system, which is why it has its own table and its own
     *  refusal to carry anything identifying. */
    sms: {
        enabled: boolean;
        twilio: {
            accountSid: string;
            authToken: string;
            /** The sending number, in E.164. */
            from: string;
        } | undefined;
        /**
         * Where Twilio posts back to, with no trailing slash. Undefined
         * disables both webhooks.
         *
         * ──────────────────────────────────────────────────────────────
         * IT IS CONFIGURED RATHER THAN READ OFF THE REQUEST, AND THAT IS
         * THE SECURITY PROPERTY, NOT A CONVENIENCE.
         *
         * Twilio signs the exact URL it posted to. Rebuilding that from
         * req.protocol and req.host means rebuilding it from headers --
         * behind Cloudflare and Render every one of them is attacker
         * controlled, so the attacker would be choosing the string the
         * HMAC is taken over and a valid signature would prove nothing.
         *
         * So it is stated once, here, and it is the same string pasted
         * into the Twilio console. A mismatch fails closed: every
         * callback is refused and says so, which is noisy and safe, where
         * the alternative silently accepts forged ones.
         */
        publicBaseUrl: string | undefined;
    };
    /**
     * Driving-order routing through Google Route Optimization.
     *
     * SEPARATE FROM `geo` ON PURPOSE. They are different vendors under
     * different agreements doing different jobs, and the geocoder that may
     * hold a patient ADDRESS is not automatically the service that may hold
     * their COORDINATE. Folding this into geo.googleApiKey would have made
     * one switch govern both, which is the shape of mistake the scopes in
     * core/geo/provider.ts exist to prevent.
     *
     * Undefined unless all three values are present. See core/routing.
     */
    routing: {
        google: {
            projectId: string;
            clientEmail: string;
            /** PEM. Never logged. */
            privateKey: string;
        } | undefined;
        /**
         * WHY IT IS OFF, IN A FEW WORDS, OR NULL WHEN IT IS ON.
         *
         * ──────────────────────────────────────────────────────────────
         * BECAUSE "off" WAS A DEAD END, AND IT COST AN EVENING.
         *
         * On 28 November 2026 the three variables were set in the Render
         * dashboard and /health still read `routing: off`. That single word
         * is true of four different situations -- none of the three set, one
         * of them set, two of them set, and all three set with a private key
         * that is not a PEM -- and it distinguishes none of them. Worse, the
         * warning below only fires when SOME are present, so the commonest
         * case of all, a name that does not match and therefore nothing set
         * at all, produces no log line either. There was nothing to read.
         *
         * So the reason travels with the decision, reaches describe(), and
         * comes out of /health. It is the same lesson as `files` saying
         * "configured" against a bucket that refused every upload and `sms`
         * saying "configured" while a paused flag stopped every message,
         * both written up in core/http/health.ts: a status that cannot be
         * acted on is not a status.
         *
         * NAMES ONLY, NEVER VALUES. /health is unauthenticated. The variable
         * names are already public -- they are in render.yaml in a public
         * repository -- and the key, the project id and the service account
         * are not, so none of them appears here.
         */
        off: string | null;
    };
    /** Server-side session lifetimes, in minutes. Staff = admin, ops manager,
     *  dispatcher, client viewer. Courier = drivers on the road all day. */
    sessions: {
        staffIdleMinutes: number;
        staffAbsoluteMinutes: number;
        courierIdleMinutes: number;
        courierAbsoluteMinutes: number;
    };
    /** Built frontend shell (web/dist). Served at / when present. */
    webDist: string;
    log: {
        level: 'debug' | 'info' | 'warn' | 'error';
        /** json in production and test, pretty in development unless overridden */
        format: 'json' | 'pretty';
    };
    /** Bootstrap accounts reconciled on boot by the legacy syncUsers(). */
    legacyUsers: {
        admin: { user: string | undefined; pass: string | undefined };
        driver1: { user: string | undefined; pass: string | undefined };
        driver2: { user: string | undefined; pass: string | undefined };
    };
}

export class ConfigError extends Error {
    constructor(public readonly problems: string[]) {
        super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
        this.name = 'ConfigError';
    }
}

const SERVER_DIR = path.resolve(__dirname, '..');

/**
 * What a rejected private key LOOKS like, in words, carrying none of it.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * BECAUSE "is not a PEM private key" WAS THE SECOND DEAD END IN A ROW.
 *
 * The first was `routing: off`, which covered four situations and named
 * none; that is written up on Config['routing'].off. Replacing it said the
 * key was not a PEM, which is better and still not actionable: it was set
 * twice, from a dashboard this process cannot read, and both times the
 * answer was the same sentence. Somebody has to be told what is THERE.
 *
 * SHAPE, NEVER CONTENT. Every branch below reports a category and at most a
 * character count, and the test next to it asserts that no fragment of the
 * input comes back out. A PEM's length is a property of RSA and gives away
 * nothing; its base64 is the key itself.
 *
 * The two guesses it exists to settle, in the order they are likely:
 * `private_key_id` copied instead of `private_key` -- they are adjacent in
 * the service account JSON and the id looks plausibly like a key -- and the
 * key pasted without its BEGIN and END lines.
 */
export function describeKeyShape(raw: string): string {
    const v = raw.trim();
    if (v === '') return 'it is empty';
    if (v.startsWith('{')) {
        return 'it is the whole service-account JSON; the value is only its "private_key" field';
    }
    if (/^[0-9a-f]{20,}$/i.test(v)) {
        return `it is ${v.length} hex characters, which is the "private_key_id" field rather than the key`;
    }
    if (!v.includes('BEGIN')) {
        return `it is ${v.length} characters with no BEGIN line at all`;
    }
    /* Has BEGIN, so it is PEM-shaped, but not a private key: the commonest
       is the certificate or the public half, pasted from the wrong file. */
    return `it has a BEGIN line but does not say PRIVATE KEY (${v.length} characters)`;
}

const optionalString = z.string().trim().min(1).optional();
const boolish = z
    .string()
    .trim()
    .optional()
    .transform((v) => v !== undefined && ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()));

const EnvSchema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    APP_TIMEZONE: z.string().trim().min(1).default('America/Chicago'),
    SESSION_SECRET: optionalString,
    /* How many reverse proxies sit in front. Render puts exactly one there.
     * Zero means trust nothing, which is right for a direct connection: with a
     * non-zero value a client can set X-Forwarded-For and choose the address
     * that lands in the audit trail and in the throttle's bucket. */
    TRUST_PROXY: z.coerce.number().int().min(0).max(10).optional(),
    /* Address lookup (ticket 1.4). Absent means every lookup is refused with
     * a message saying so, which is the state until somebody buys a key. */
    GOOGLE_MAPS_API_KEY: optionalString,
    GEO_DAILY_CEILING: z.coerce.number().int().min(1).max(100000).optional(),
    /* Whether the courier app may draw a patient's address on an embedded
     * Google map instead of linking out to one. Off unless somebody turns it
     * on, because turning it on makes us the sender of that address to a
     * vendor with no BAA. The reasoning is in modules/uh/directions.ts. */
    UH_MAPS_EMBED: boolish,
    /* Permission to send a DELIVERY address to the geocoder, which is normally
     * refused in code (core/geo/provider.ts).
     *
     * A DATE, NOT A FLAG, and that is the whole point. A boolean switched on
     * for a test phase stays on: turning it off is on nobody's list and
     * nothing breaks when nobody does. A date lapses by itself, so the
     * exemption cannot outlive the invented data it was granted for, and the
     * direction it fails in is the safe one. */
    UH_PATIENT_GEOCODE_UNTIL: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    GEO_BAA_COVERS_PATIENT_ADDRESSES: boolish,
    /* How many days a courier's minute-by-minute track is kept (ticket 6.6).
     * SETTING THIS IS THE DECISION. While it is unset the retention period
     * for location traces is undecided, and the tracking endpoint refuses
     * every point rather than collecting data with no agreed expiry. Days,
     * not years: see core/retention/policy.ts for why this category runs the
     * opposite way to every other one in that table. */
    RETENTION_LOCATION_TRACE_DAYS: z.coerce.number().int().min(1).max(400).optional(),
    /* How often the unclaimed sweep runs (tickets 6.5 and 6.8). Unset means
     * it does not run at all, and the promise that an unclaimed STAT is never
     * nobody's problem holds only if somebody calls the endpoint. Running
     * twice is harmless: the sweep works from the unassigned pool, so an
     * order handed out by one run is not there for the next. */
    SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(15).max(3600).optional(),
    /* Escape hatch for the check below: pointing a local process at a Turso
     * database on purpose, to inspect it or to rehearse a restore. */
    ALLOW_TURSO_OUTSIDE_PRODUCTION: boolish,
    TURSO_DATABASE_URL: optionalString,
    TURSO_AUTH_TOKEN: optionalString,
    DB_FILE: z.string().trim().min(1).default('courier_logs.db'),
    WEB_DIST: z.string().trim().min(1).optional(),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    LOG_FORMAT: z.enum(['json', 'pretty']).optional(),
    FILES_ENABLED: boolish,
    S3_BUCKET: optionalString,
    S3_REGION: optionalString,
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,
    S3_KMS_KEY_ID: optionalString,
    /* Amazon Location. Its own key, not the bucket's: the bucket key wants
       s3:PutObject and kms:GenerateDataKey and nothing else, and widening it
       to geocoding would mean one credential that can read patient
       photographs AND look up patient addresses. */
    AWS_LOCATION_REGION: optionalString,
    AWS_LOCATION_PLACE_INDEX: optionalString,
    AWS_LOCATION_ROUTE_CALCULATOR: optionalString,
    AWS_LOCATION_ACCESS_KEY_ID: optionalString,
    AWS_LOCATION_SECRET_ACCESS_KEY: optionalString,
    /* Google Route Optimization, a service account. The private key is a
       PEM with real newlines in it; Render stores it with the newlines
       escaped, so it is unescaped where it is read rather than here. */
    GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID: optionalString,
    GOOGLE_ROUTE_OPTIMIZATION_CLIENT_EMAIL: optionalString,
    GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY: optionalString,
    /* Email, through SES. Separate credentials from S3 on purpose: the file
       user may write objects and the mail user may send mail, and neither
       should be able to do the other's job with a leaked key. */
    MAIL_ENABLED: boolish,
    MAIL_FROM: optionalString,
    /** Where a notification tells somebody to go. No path, no query. */
    MAIL_PORTAL_URL: optionalString,
    SES_REGION: optionalString,
    SES_ACCESS_KEY_ID: optionalString,
    SES_SECRET_ACCESS_KEY: optionalString,
    /* The SNS topic SES publishes bounces and complaints to. Absent means
     * the webhook refuses every message: with no expected topic the
     * ownership check cannot be made, and a valid AWS signature alone
     * proves only that SOMEBODY's topic sent it. */
    SES_SNS_TOPIC_ARN: optionalString,
    /* THE SANDBOX BRIDGE. Reset codes only, through a provider with no
     * recipient allow-list, because SES in the sandbox will not deliver a
     * code to the gmail address on a courier's account. Off by default and
     * meant to be turned off again once AWS grants production access. */
    MAIL_FALLBACK_ENABLED: boolish,
    MAIL_FALLBACK_ENDPOINT: optionalString,
    MAIL_FALLBACK_API_KEY: optionalString,
    MAIL_FALLBACK_FROM: optionalString,
    /* Texting patients, through Twilio, under their BAA. The message names no
     * pharmacy, medication or prescription: see modules/uh/patient-sms.ts. */
    SMS_ENABLED: boolish,
    TWILIO_ACCOUNT_SID: optionalString,
    TWILIO_AUTH_TOKEN: optionalString,
    TWILIO_FROM: optionalString,
    /* The public origin Twilio posts its callbacks to, e.g.
       https://logs.izyglobalservices.com -- see sms.publicBaseUrl. */
    PUBLIC_BASE_URL: optionalString,
    /* ───────────────────── a shift, not half an hour (14 October) ───────
     *
     * Thirty minutes was the right number for an office and the wrong one
     * for a pharmacy counter. A pharmacist checks their deliveries a few
     * times a day between other work, and was signed out between every
     * check; a dispatcher watching the board was signed out for watching it.
     *
     * The owner asked for the timeout to be removed outright. It is not
     * removed, because automatic logoff is an addressable specification
     * under HIPAA 164.312(a)(2)(iii) -- skippable only with a documented
     * reason and an equivalent control -- and because a counter PC with no
     * timeout shows the last pharmacist's patient list to whoever sits down
     * next. Twelve hours was agreed instead: nobody is signed out during a
     * working day, and an unattended machine still clears overnight.
     *
     * THE ABSOLUTE WENT UP WITH IT, and had to. It was also twelve hours,
     * measured from sign-in rather than from last use, so it would have
     * fired first and the idle window would have been dead config. Worse,
     * it would have reproduced the original complaint for anybody on a long
     * day: sign in at six, signed out at six, mid-shift. Eighteen hours
     * covers the longest realistic shift and still keeps a daily boundary,
     * so a stolen cookie cannot live for a week. */
    SESSION_STAFF_IDLE_MINUTES: z.coerce.number().int().min(1).default(12 * 60),
    SESSION_STAFF_ABSOLUTE_MINUTES: z.coerce.number().int().min(1).default(18 * 60),
    SESSION_COURIER_IDLE_MINUTES: z.coerce.number().int().min(1).default(12 * 60),
    SESSION_COURIER_ABSOLUTE_MINUTES: z.coerce.number().int().min(1).default(30 * 24 * 60),
    ADMIN_USER: optionalString,
    ADMIN_PASS: optionalString,
    DRIVER1_USER: optionalString,
    DRIVER1_PASS: optionalString,
    DRIVER2_USER: optionalString,
    DRIVER2_PASS: optionalString,
});

function isValidTimezone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/**
 * Build the config from an environment map. Pure: no side effects, no caching.
 * Throws ConfigError listing every problem found.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    // Treat empty strings as unset so `KEY=` in .env or a blank Render field
    // behaves like a missing variable.
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        if (v !== undefined && v.trim() !== '') cleaned[k] = v;
    }

    const parsed = EnvSchema.safeParse(cleaned);
    const problems: string[] = [];
    /* Things that are wrong but must not stop the service starting. A
       courier cannot record a handover against a server that will not boot,
       so anything optional belongs here rather than in `problems`. Logged at
       boot by index.ts and reported by `describe` below. */
    const warnings: string[] = [];
    if (!parsed.success) {
        for (const issue of parsed.error.issues) {
            problems.push(`${issue.path.join('.') || 'env'}: ${issue.message}`);
        }
        throw new ConfigError(problems);
    }
    const e = parsed.data;
    const isProduction = e.NODE_ENV === 'production';

    if (!e.SESSION_SECRET) {
        problems.push('SESSION_SECRET is required (a long random string; sessions are invalidated if it changes)');
    } else if (isProduction && e.SESSION_SECRET.length < 32) {
        problems.push('SESSION_SECRET must be at least 32 characters in production');
    }

    if (!isValidTimezone(e.APP_TIMEZONE)) {
        problems.push(`APP_TIMEZONE "${e.APP_TIMEZONE}" is not a valid IANA timezone`);
    }

    let dbKind: Config['db']['kind'] = 'file';
    let dbUrl: string;
    if (e.TURSO_DATABASE_URL) {
        dbKind = 'turso';
        dbUrl = e.TURSO_DATABASE_URL;
        if (!/^(libsql|https?|wss?):\/\//.test(dbUrl)) {
            problems.push('TURSO_DATABASE_URL must start with libsql://, https://, or wss://');
        }
        if (!e.TURSO_AUTH_TOKEN) {
            problems.push('TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL is set');
        }
        /* A Turso database is a real deployment, and half of this
         * application's security posture hangs off NODE_ENV: Secure cookies,
         * HSTS and the proxy hop count. A deploy that forgot to set it would
         * serve PHI with every one of those quietly relaxed and nothing to
         * show for it in the logs. Refusing to start is the only honest
         * answer (ticket 4.5). */
        if (!isProduction && !e.ALLOW_TURSO_OUTSIDE_PRODUCTION) {
            problems.push(
                `TURSO_DATABASE_URL is set but NODE_ENV is "${e.NODE_ENV}". A real database with NODE_ENV unset means `
                + 'insecure cookies, no HSTS and no proxy trust. '
                + 'Set NODE_ENV=production, or ALLOW_TURSO_OUTSIDE_PRODUCTION=true if this is deliberate.',
            );
        }
    } else {
        if (isProduction) {
            problems.push('TURSO_DATABASE_URL is required in production (a local file would be lost on redeploy)');
        }
        // Mirrors the legacy server: DB_FILE is joined onto the server dir.
        dbUrl = `file:${path.join(SERVER_DIR, e.DB_FILE)}`;
    }

    let s3: Config['files']['s3'] = undefined;
    if (e.FILES_ENABLED) {
        const missing = (['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const).filter((k) => !e[k]);
        if (missing.length) {
            problems.push(`FILES_ENABLED is on but missing: ${missing.join(', ')}`);
        } else {
            s3 = {
                bucket: e.S3_BUCKET as string,
                region: e.S3_REGION as string,
                accessKeyId: e.S3_ACCESS_KEY_ID as string,
                secretAccessKey: e.S3_SECRET_ACCESS_KEY as string,
                kmsKeyId: e.S3_KMS_KEY_ID,
            };
        }
    }

    /* Permission to send delivery addresses to the geocoder, which lapses.
     *
     * Granted for a test phase in which every address in the system is
     * invented, so nothing disclosed is protected health information. Three
     * things keep it from quietly becoming permanent:
     *
     *   It is a DATE and it expires. Nobody has to remember to revoke it.
     *   It is CAPPED at 90 days, so "until 2099" is not a way around that.
     *   It is REFUSED in production-shaped deployments unless the date is
     *   also in the future, so a stale value in an old environment file does
     *   not silently re-grant it after a redeploy.
     *
     * When real University Health data arrives, this must not be renewed.
     * The go-live check reports it as a blocker while it is live. */
    const MAX_GRANT_DAYS = 90;
    const patientGeocode = (() => {
        /* A SIGNED AGREEMENT, WHICH DOES NOT LAPSE.
         *
         * Everything below this exists because Google's BAA did not cover the
         * Maps APIs and their terms excluded protected health information.
         * With an executed agreement that names the geocoding service, a
         * delivery address is a disclosure to a business associate like any
         * other and needs no expiry.
         *
         * Set this ONLY against a countersigned agreement whose covered
         * services list names the service we call. "Google Cloud" in general
         * is the usual source of this mistake and does not cover Maps. */
        if (e.GEO_BAA_COVERS_PATIENT_ADDRESSES) return { allowed: true, basis: 'baa' };

        const until = e.UH_PATIENT_GEOCODE_UNTIL;
        if (!until) return { allowed: false, basis: 'none' };
        const lapses = Date.parse(`${until}T23:59:59Z`);
        if (!Number.isFinite(lapses)) {
            problems.push('UH_PATIENT_GEOCODE_UNTIL is not a real date');
            return { allowed: false, basis: 'none' };
        }
        const now = Date.now();
        if (lapses < now) {
            /* Not a problem: an expired grant is the system working. Said out
               loud at boot so nobody spends an afternoon on "why did geocoding
               stop". */
            return { allowed: false, lapsed: true, basis: 'none' };
        }
        if (lapses - now > MAX_GRANT_DAYS * 86400000) {
            problems.push(`UH_PATIENT_GEOCODE_UNTIL is more than ${MAX_GRANT_DAYS} days out. This permission exists for a test phase, not for a year.`);
            return { allowed: false, basis: 'none' };
        }
        return { allowed: true, basis: 'temporary grant' };
    })();

    /* Same shape as the mail block, and refused the same way: a server that
       booted with texting on and no credentials would quietly stop telling
       patients a courier was coming, and nobody would notice for a fortnight. */
    let twilio: Config['sms']['twilio'] = undefined;
    if (e.SMS_ENABLED) {
        const missing = (['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM'] as const).filter((k) => !e[k]);
        if (missing.length) {
            problems.push(`SMS_ENABLED is on but missing: ${missing.join(', ')}`);
        } else if (!/^\+[1-9]\d{7,14}$/.test(e.TWILIO_FROM as string)) {
            /* E.164 or Twilio refuses every send, which would look like an
               outage rather than a typo in one setting. */
            problems.push('TWILIO_FROM must be in E.164 form, for example +12105550100');
        } else {
            twilio = {
                accountSid: e.TWILIO_ACCOUNT_SID as string,
                authToken: e.TWILIO_AUTH_TOKEN as string,
                from: e.TWILIO_FROM as string,
            };
        }
    }

    /* ── THE CALLBACK ORIGIN, CHECKED BUT NOT REQUIRED.
     *
     * Not a boot refusal, deliberately, unlike the Twilio values above.
     * Texting works without it -- that is exactly how it has worked since
     * September -- and what is lost is delivery receipts and inbound
     * replies. Refusing to start over a missing callback URL would take
     * production down to add a feature, which is the wrong trade.
     *
     * A malformed one IS refused, because the failure it causes is
     * invisible: every signature would mismatch, every callback would be
     * rejected as forged, and the symptom is "replies stopped arriving"
     * with nothing in the logs tying it to a typo in a setting. */
    let publicBaseUrl: string | undefined;
    if (e.PUBLIC_BASE_URL) {
        const trimmed = (e.PUBLIC_BASE_URL as string).replace(/\/+$/, '');
        if (!/^https:\/\/[^\s/]+$/.test(trimmed)) {
            problems.push(
                'PUBLIC_BASE_URL must be an https origin with no path, '
                + 'for example https://logs.izyglobalservices.com',
            );
        } else {
            publicBaseUrl = trimmed;
        }
    }

    /* Same shape as the file store above, and refused the same way. A server
       that boots with MAIL_ENABLED and no credentials would silently stop
       notifying a hospital, which is the kind of failure nobody notices for a
       fortnight. */
    let ses: Config['mail']['ses'] = undefined;
    if (e.MAIL_ENABLED) {
        const missing = (['MAIL_FROM', 'MAIL_PORTAL_URL', 'SES_REGION', 'SES_ACCESS_KEY_ID', 'SES_SECRET_ACCESS_KEY'] as const)
            .filter((k) => !e[k]);
        if (missing.length) {
            problems.push(`MAIL_ENABLED is on but missing: ${missing.join(', ')}`);
        } else if (!/^https:\/\//i.test(e.MAIL_PORTAL_URL as string)) {
            /* The one link in every notification. Plain http would send a
               hospital to a page where their session cookie crosses the
               network in clear. */
            problems.push('MAIL_PORTAL_URL must be an https URL');
        } else {
            ses = {
                region: e.SES_REGION as string,
                accessKeyId: e.SES_ACCESS_KEY_ID as string,
                secretAccessKey: e.SES_SECRET_ACCESS_KEY as string,
                from: e.MAIL_FROM as string,
            };
        }
    }

    /* ALL FIVE OR NONE, refused the same way S3 and SES are refused. A
       partly configured geocoder is worse than none: it boots, every lookup
       throws at the first real address, and it reads like an outage rather
       than like a setting somebody forgot. */
    let awsLocation: Config['geo']['awsLocation'] = undefined;
    const locationKeys = [
        'AWS_LOCATION_REGION', 'AWS_LOCATION_PLACE_INDEX', 'AWS_LOCATION_ROUTE_CALCULATOR',
        'AWS_LOCATION_ACCESS_KEY_ID', 'AWS_LOCATION_SECRET_ACCESS_KEY',
    ] as const;
    const locationSet = locationKeys.filter((k) => e[k]);
    if (locationSet.length > 0 && locationSet.length < locationKeys.length) {
        /* NOT A ConfigError, AND THE REASON IS A DEPLOY THAT DID NOT HAPPEN.
         *
         * This refused to boot, and that was the wrong severity by a long
         * way. render.yaml carries the region, the index and the calculator
         * as literal values and leaves the two credentials to be typed into
         * Render by hand, so the instant the blueprint applies the service
         * sees three of five and killed itself. Every deploy after that was
         * rejected, Render kept the previous container alive, and a week of
         * work sat in master looking shipped.
         *
         * Three of five is not a contradiction. It is the normal, expected
         * half-hour between a blueprint applying and somebody pasting the
         * keys in. An optional integration being incomplete must never stop
         * the service: deliveries do not need a geocoder, and a courier
         * cannot record a handover against a server that will not start.
         *
         * So it is loud and it is not fatal. The provider stays unavailable,
         * /health says so, and the only thing that does not work is the
         * thing that was never configured. */
        warnings.push(
            `Amazon Location is partly configured and is therefore OFF. Missing: ${locationKeys.filter((k) => !e[k]).join(', ')}`,
        );
    } else if (locationSet.length === locationKeys.length) {
        awsLocation = {
            region: e.AWS_LOCATION_REGION as string,
            placeIndexName: e.AWS_LOCATION_PLACE_INDEX as string,
            routeCalculatorName: e.AWS_LOCATION_ROUTE_CALCULATOR as string,
            accessKeyId: e.AWS_LOCATION_ACCESS_KEY_ID as string,
            secretAccessKey: e.AWS_LOCATION_SECRET_ACCESS_KEY as string,
        };
    }

    /* ALL THREE OR NONE, AND A WARNING RATHER THAN A REFUSAL.
     *
     * The same rule as Amazon Location above and for the same reason, which
     * that block paid for: a blueprint applies the project id, somebody
     * pastes the key in half an hour later, and a service that killed
     * itself over the gap rejects every deploy in between while looking
     * shipped. Routing is an optional convenience -- a dispatcher can order
     * a round by hand -- and nothing optional may stop the server booting. */
    let googleRouting: Config['routing']['google'] = undefined;
    const routingKeys = [
        'GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID',
        'GOOGLE_ROUTE_OPTIMIZATION_CLIENT_EMAIL',
        'GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY',
    ] as const;
    /* A FEW WORDS FOR /health, SET ON EVERY PATH OUT OF THIS BLOCK. See
       Config['routing'].off for why a bare "off" was not enough. */
    let routingOff: string | null = 'not configured: none of '
        + `${routingKeys.join(', ')} is set`;
    const routingSet = routingKeys.filter((k) => e[k]);
    if (routingSet.length > 0 && routingSet.length < routingKeys.length) {
        routingOff = `partly configured, missing ${routingKeys.filter((k) => !e[k]).join(', ')}`;
        warnings.push(
            'Google Route Optimization is partly configured and is therefore OFF. '
            + `Missing: ${routingKeys.filter((k) => !e[k]).join(', ')}`,
        );
    } else if (routingSet.length === routingKeys.length) {
        /* \n IN AN ENVIRONMENT VARIABLE IS TWO CHARACTERS. Render, and
           every other dashboard, stores the PEM with its newlines escaped.
           Signing with the escaped form fails as "error:1E08010C:DECODER
           routines::unsupported", which names nothing a person could act
           on, so it is undone here once. A key that already has real
           newlines passes through unchanged. */
        const pem = (e.GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY as string).replace(/\\n/g, '\n');
        if (!pem.includes('BEGIN') || !pem.includes('PRIVATE KEY')) {
            const shape = describeKeyShape(pem);
            routingOff = `GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY is not a PEM private key: ${shape}`;
            warnings.push(
                'GOOGLE_ROUTE_OPTIMIZATION_PRIVATE_KEY does not look like a PEM private key, so routing is OFF. '
                + `What is set: ${shape}. `
                + 'It is the "private_key" field of the service account JSON, including the BEGIN and END lines.',
            );
        } else {
            routingOff = null;
            googleRouting = {
                projectId: e.GOOGLE_ROUTE_OPTIMIZATION_PROJECT_ID as string,
                clientEmail: e.GOOGLE_ROUTE_OPTIMIZATION_CLIENT_EMAIL as string,
                privateKey: pem,
            };
        }
    }

    /* THE AGREEMENT IS ABOUT A PROVIDER, NOT ABOUT THE IDEA OF GEOCODING.
       
       The hazard is one specific pairing: the BAA flag set while Google is
       the provider that would answer. That sends a delivery address to the
       one vendor whose own terms exclude protected health information,
       which is the exact mistake the flag's comment warns about.

       Narrower than "the flag needs Amazon Location", deliberately. With no
       provider configured at all nothing can be disclosed because no call
       can be made, and refusing to boot there would turn a permission that
       is simply ahead of its plumbing into an outage. */
    if (patientGeocode.basis === 'baa' && !awsLocation && e.GOOGLE_MAPS_API_KEY) {
        problems.push(
            'GEO_BAA_COVERS_PATIENT_ADDRESSES is set and Google is the only geocoder configured. '
            + 'Google Maps Platform is not covered by any BAA and its terms exclude PHI. '
            + 'Configure AWS_LOCATION_* or clear the flag.',
        );
    }

    if (problems.length) throw new ConfigError(problems);

    return {
        /* Said at boot, never thrown. See the Amazon Location block above. */
        warnings,
        nodeEnv: e.NODE_ENV,
        isProduction,
        port: e.PORT,
        timezone: e.APP_TIMEZONE,
        sessionSecret: e.SESSION_SECRET as string,
        trustProxy: e.TRUST_PROXY ?? (isProduction ? 2 : 0),
        geo: {
            googleApiKey: e.GOOGLE_MAPS_API_KEY,
            awsLocation,
            dailyCeiling: e.GEO_DAILY_CEILING ?? 2500,
            embedMaps: e.UH_MAPS_EMBED,
            patientGeocodeUntil: e.UH_PATIENT_GEOCODE_UNTIL,
            patientGeocodeAllowed: patientGeocode.allowed,
            patientGeocodeBasis: patientGeocode.basis as 'baa' | 'temporary grant' | 'none',
        },
        routing: { google: googleRouting, off: routingOff },
        retention: { locationTraceDays: e.RETENTION_LOCATION_TRACE_DAYS },
        sweepIntervalSeconds: e.SWEEP_INTERVAL_SECONDS,
        db: { url: dbUrl, authToken: e.TURSO_AUTH_TOKEN, kind: dbKind },
        files: { enabled: e.FILES_ENABLED, s3 },
        mail: {
            enabled: e.MAIL_ENABLED,
            ses,
            /* Trailing slash trimmed once here rather than at every call site
               that builds a link. */
            http: {
                enabled: e.MAIL_FALLBACK_ENABLED,
                endpoint: e.MAIL_FALLBACK_ENDPOINT,
                apiKey: e.MAIL_FALLBACK_API_KEY,
                from: e.MAIL_FALLBACK_FROM,
            },
            portalUrl: (e.MAIL_PORTAL_URL ?? '').replace(/\/+$/, ''),
            snsTopicArn: e.SES_SNS_TOPIC_ARN,
        },
        sms: { enabled: e.SMS_ENABLED, twilio, publicBaseUrl },
        webDist: e.WEB_DIST ? path.resolve(SERVER_DIR, e.WEB_DIST) : path.resolve(SERVER_DIR, '..', 'web', 'dist'),
        log: {
            level: e.LOG_LEVEL,
            format: e.LOG_FORMAT ?? (e.NODE_ENV === 'development' ? 'pretty' : 'json'),
        },
        sessions: {
            staffIdleMinutes: e.SESSION_STAFF_IDLE_MINUTES,
            staffAbsoluteMinutes: e.SESSION_STAFF_ABSOLUTE_MINUTES,
            courierIdleMinutes: e.SESSION_COURIER_IDLE_MINUTES,
            courierAbsoluteMinutes: e.SESSION_COURIER_ABSOLUTE_MINUTES,
        },
        legacyUsers: {
            admin: { user: e.ADMIN_USER, pass: e.ADMIN_PASS },
            driver1: { user: e.DRIVER1_USER, pass: e.DRIVER1_PASS },
            driver2: { user: e.DRIVER2_USER, pass: e.DRIVER2_PASS },
        },
    };
}

/** Secret-free view for boot logs. */
export function describeConfig(c: Config): Record<string, string | number | boolean> {
    return {
        env: c.nodeEnv,
        port: c.port,
        timezone: c.timezone,
        database: c.db.kind === 'turso' ? 'Turso (remote)' : c.db.url,
        files: c.files.enabled ? `S3 ${c.files.s3?.bucket ?? ''} (${c.files.s3?.region ?? ''})` : 'disabled',
        log: `${c.log.level} ${c.log.format}`,
        trustProxy: c.trustProxy,
        // The key itself never appears here, only whether there is one.
        geo: c.geo.awsLocation
            ? `amazon location (${c.geo.awsLocation.region}), ceiling ${c.geo.dailyCeiling}/day, `
              + `delivery addresses ${c.geo.patientGeocodeAllowed ? `ON by ${c.geo.patientGeocodeBasis}` : 'refused'}`
            : c.geo.googleApiKey
                ? `google, sites only, ceiling ${c.geo.dailyCeiling}/day`
                : 'no address lookup configured',
        /* Printed at every boot on purpose. This one decides whether patient
         * addresses go to Google from our pages, and a setting like that
         * should not be discoverable only by reading the code. */
        mapEmbed: c.geo.embedMaps ? 'ON: patient addresses render on embedded Google maps' : 'off, directions link out',
        /* Printed at boot for the same reason as the map: it decides whether
         * a record of where an employee was all day exists at all. */
        sweep: c.sweepIntervalSeconds === undefined
            ? 'not running: unclaimed work is handed out only when somebody calls the endpoint'
            : `every ${c.sweepIntervalSeconds}s`,
        tracking: c.retention.locationTraceDays === undefined
            ? 'off, no retention period decided'
            : `ON: courier tracks kept ${c.retention.locationTraceDays} days`,
    };
}

let cached: Config | undefined;

/** Process-wide config, built on first use. */
export function getConfig(): Config {
    if (!cached) cached = loadConfig();
    return cached;
}
