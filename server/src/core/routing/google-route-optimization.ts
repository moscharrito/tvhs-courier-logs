/* Talking to Google's Route Optimization API, by hand.
 *
 * Ticket 7.14. The legal basis, and what may be sent, are in the header of
 * route-plan.ts beside the rules they constrain. This file is the wire.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * NO SDK, for the same reason core/files, core/notify/ses and
 * core/notify/twilio have none. google-auth-library is a large dependency
 * tree reached for two things: an RS256 signature over a 90-byte JSON
 * document, and one POST. On a system holding PHI, dependency surface is a
 * security property rather than a packaging preference.
 *
 * What it replaces is below and is about forty lines: build a JWT asserting
 * "this service account would like a token for this scope", sign it with
 * the account's private key, exchange it at Google's token endpoint. That
 * is the whole of the two-legged OAuth flow for a service account.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE TOKEN IS CACHED AND THE KEY IS NOT LOGGED, EVER.
 *
 * A token lasts an hour. Fetching one per request would triple the latency
 * of a sequencing click and rate-limit a noon wave, so it is held until a
 * minute before it expires. The private key is read once from the
 * environment, lives in this closure, and appears in no log line, no error
 * message and no thrown stack -- `signJwt` takes it as an argument rather
 * than reading config, so that nothing can accidentally serialise the
 * config object with it inside.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * RETRIES ARE NARROW ON PURPOSE.
 *
 * 429 and 503 only, twice, with a fixed backoff. A paid API with an open
 * retry loop is how a bill becomes a surprise, and every other status means
 * the request was wrong and will be wrong again. 403 in particular is
 * almost always the API not being enabled or the service account missing
 * roles/routeoptimization.editor, and saying that is more use than trying
 * four more times.
 */

import { createSign } from 'node:crypto';
import type { Logger } from '../http/logger';
import type { OptimizeToursBody } from './route-plan';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ENDPOINT = 'https://routeoptimization.googleapis.com/v1';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

/** Only these come back later. Anything else was wrong and stays wrong. */
const RETRY_STATUSES = [429, 503];
const RETRY_DELAYS_MS = [2000, 5000];
/** Renew a minute early rather than discover expiry mid-wave. */
const TOKEN_SKEW_MS = 60_000;

export class RouteOptimizationError extends Error {
    constructor(message: string, readonly status: number, readonly body: string) {
        super(message);
        this.name = 'RouteOptimizationError';
    }
}

export interface RouteOptimizationConfig {
    projectId: string;
    clientEmail: string;
    /** PEM. Never logged, never put in an error. */
    privateKey: string;
}

export interface Optimizer {
    readonly available: boolean;
    readonly reason: string | null;
    optimize(body: OptimizeToursBody): Promise<unknown>;
    /**
     * One line for /health, and it reports what has HAPPENED rather than
     * what is configured.
     *
     * The distinction is this codebase's most expensive lesson, learned
     * twice. `files` said "configured" for weeks against a bucket that
     * refused every upload. `sms` said "configured" throughout the first
     * real test, meaning only that three Twilio values were present while
     * a paused flag in the database stopped every message. Both are
     * written up in core/http/health.ts. "Three environment variables are
     * filled in" is a weaker fact than anybody reads it as, so this says
     * whether a request has actually been answered.
     *
     * Never a key, a project id, a coordinate or an order id: this
     * endpoint is unauthenticated.
     */
    describe(): string;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const b64url = (buf: Buffer | string): string =>
    Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * The signed assertion Google swaps for an access token.
 *
 * Exported so the test can verify the signature against the public half of
 * a throwaway key rather than trusting that this function did anything --
 * a JWT with a broken signature looks exactly like a working one until
 * Google says 401, which is a credential round trip away from here.
 */
export function signJwt(
    clientEmail: string, privateKey: string, nowSeconds: number, scope: string = SCOPE,
): string {
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({
        iss: clientEmail,
        scope,
        aud: TOKEN_URL,
        iat: nowSeconds,
        /* An hour is Google's maximum; anything longer is refused outright. */
        exp: nowSeconds + 3600,
    }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    return `${header}.${claims}.${b64url(signer.sign(privateKey))}`;
}

/** Refuses everything, and says why. Mirrors unavailableProvider in core/geo. */
/**
 * The stand-in used when routing is not configured.
 *
 * `reason` is the sentence a dispatcher sees when they press the button, and
 * is as long as it needs to be. `summary` is the few words /health prints,
 * and defaults to a bare "off" only so that a caller with nothing useful to
 * say is not forced to invent something: legacy.ts always passes one, built
 * by config.ts, because "off" alone describes four different situations and
 * tells you which of them you are in. Config['routing'].off has that story.
 *
 * NEITHER MAY CARRY A VALUE. /health needs no login, so variable names are
 * as far as this goes -- never a key, a project id or an account.
 */
export function unavailableOptimizer(reason: string, summary = 'off'): Optimizer {
    return {
        available: false,
        reason,
        optimize: () => Promise.reject(new RouteOptimizationError(reason, 0, '')),
        describe: () => summary,
    };
}

export function createOptimizer(
    config: RouteOptimizationConfig,
    deps: { logger: Logger; fetchImpl?: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Optimizer {
    const fetchImpl: FetchLike = deps.fetchImpl ?? ((u, i) => fetch(u, i));
    const now = deps.now ?? (() => Date.now());
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
    const { logger } = deps;

    let token: string | null = null;
    let tokenExpiresMs = 0;

    /* WHAT HAS ACTUALLY HAPPENED, for describe() below. Counters rather
       than a log scrape, because the question "is routing working" is
       asked by somebody who cannot see the logs -- which is everybody not
       holding the Render dashboard. */
    let answered = 0;
    let failed = 0;
    let lastFailure = '';

    async function accessToken(): Promise<string> {
        if (token !== null && now() < tokenExpiresMs - TOKEN_SKEW_MS) return token;

        const assertion = signJwt(config.clientEmail, config.privateKey, Math.floor(now() / 1000));
        const res = await fetchImpl(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                assertion,
            }).toString(),
        });
        const text = await res.text();
        if (!res.ok) {
            /* THE BODY OF A TOKEN FAILURE IS SAFE TO LOG and the assertion is
               not, so only this is passed on. Google's wording here is
               usually the actual fault ("invalid_grant" for a clock skew or
               a deleted key), which beats anything inventable. */
            throw new RouteOptimizationError(
                `Could not get a Google access token (HTTP ${res.status}). `
                + 'Check the service account key is current and the clock is right.',
                res.status,
                text.slice(0, 500),
            );
        }
        let parsed: { access_token?: string; expires_in?: number };
        try {
            parsed = JSON.parse(text) as { access_token?: string; expires_in?: number };
        } catch {
            throw new RouteOptimizationError('Google returned a token response that is not JSON', res.status, '');
        }
        if (typeof parsed.access_token !== 'string' || parsed.access_token === '') {
            throw new RouteOptimizationError('Google returned no access token', res.status, '');
        }
        token = parsed.access_token;
        tokenExpiresMs = now() + (typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600) * 1000;
        return token;
    }

    return {
        available: true,
        reason: null,
        describe(): string {
            if (failed === 0 && answered === 0) return 'configured, nothing routed yet';
            if (failed === 0) return `working: ${answered} routed`;
            if (answered === 0) return `FAILING: ${failed} refused -- last: ${lastFailure}`;
            return `working: ${answered} routed, ${failed} refused -- last: ${lastFailure}`;
        },

        async optimize(body: OptimizeToursBody): Promise<unknown> {
            const url = `${ENDPOINT}/projects/${encodeURIComponent(config.projectId)}:optimizeTours`;
            /* Google is told how long it may spend; this is that plus slack,
               so a hung socket cannot hold a dispatcher's click open. */
            const httpTimeoutMs = (Number(body.timeout.replace(/s$/, '')) + 30) * 1000;

            for (let attempt = 0; ; attempt += 1) {
                const res = await fetchImpl(url, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${await accessToken()}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(httpTimeoutMs),
                });
                const text = await res.text();

                if (res.ok) {
                    try {
                        const parsed = JSON.parse(text) as unknown;
                        answered += 1;
                        return parsed;
                    } catch {
                        failed += 1;
                        lastFailure = 'a response that is not JSON';
                        throw new RouteOptimizationError('Google returned a response that is not JSON', res.status, '');
                    }
                }

                if (RETRY_STATUSES.includes(res.status) && attempt < RETRY_DELAYS_MS.length) {
                    logger.warn('route optimization: retrying', { status: res.status, attempt: attempt + 1 });
                    await sleep(RETRY_DELAYS_MS[attempt]!);
                    continue;
                }

                let message = text.slice(0, 300);
                try {
                    message = String((JSON.parse(text) as { error?: { message?: string } })?.error?.message ?? message);
                } catch { /* keep the raw text */ }
                /* NO BODY IN THE LOG LINE. The request that failed holds
                   patient coordinates; the status and Google's own sentence
                   do not, and they are what a person needs. */
                logger.error('route optimization: refused', { status: res.status, message });
                failed += 1;
                /* Google's own sentence, trimmed. It names the fault -- the
                   API not enabled, the role missing -- and contains nothing
                   about the request, which held patient coordinates. */
                lastFailure = `HTTP ${res.status}: ${message.slice(0, 120)}`;
                throw new RouteOptimizationError(
                    res.status === 403
                        ? 'Google refused the routing request (403). Usually the Route Optimization API is not '
                          + 'enabled on the project, or the service account lacks roles/routeoptimization.editor. '
                          + `Google said: ${message}`
                        : `Google Route Optimization error ${res.status}: ${message}`,
                    res.status,
                    '',
                );
            }
        },
    };
}
