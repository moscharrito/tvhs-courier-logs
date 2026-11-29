import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { loadConfig, describeConfig, describeKeyShape, ConfigError } from '../src/config.ts';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');

const base = { SESSION_SECRET: 'a-test-secret-that-is-long-enough-1234' };

function problemsOf(env) {
    try {
        loadConfig(env);
    } catch (err) {
        if (err instanceof ConfigError) return err.problems;
        throw err;
    }
    return [];
}

describe('loadConfig defaults', () => {
    it('builds a development config with sensible defaults from a minimal env', () => {
        const c = loadConfig(base);
        expect(c.nodeEnv).toBe('development');
        expect(c.isProduction).toBe(false);
        expect(c.port).toBe(3000);
        expect(c.timezone).toBe('America/Chicago');
        expect(c.sessionSecret).toBe(base.SESSION_SECRET);
        expect(c.db.kind).toBe('file');
        expect(c.db.url).toBe(`file:${path.join(SERVER_DIR, 'courier_logs.db')}`);
        expect(c.db.authToken).toBeUndefined();
        expect(c.files).toEqual({ enabled: false, s3: undefined });
        expect(c.legacyUsers.admin).toEqual({ user: undefined, pass: undefined });
    });

    it('resolves DB_FILE relative to the server dir, like the legacy server', () => {
        const c = loadConfig({ ...base, DB_FILE: 'test/.tmp/x/test.db' });
        expect(c.db.url).toBe(`file:${path.join(SERVER_DIR, 'test/.tmp/x/test.db')}`);
    });

    it('treats empty strings as unset', () => {
        const c = loadConfig({ ...base, TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '   ', PORT: '' });
        expect(c.db.kind).toBe('file');
        expect(c.port).toBe(3000);
    });

    it('coerces PORT and parses truthy FILES_ENABLED spellings', () => {
        expect(loadConfig({ ...base, PORT: '8080' }).port).toBe(8080);
        for (const v of ['1', 'true', 'YES', 'on']) {
            expect(problemsOf({ ...base, FILES_ENABLED: v })).toEqual([
                'FILES_ENABLED is on but missing: S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY',
            ]);
        }
        expect(loadConfig({ ...base, FILES_ENABLED: 'false' }).files.enabled).toBe(false);
    });

    it('passes the bootstrap account variables through', () => {
        const c = loadConfig({ ...base, ADMIN_USER: 'Admin', ADMIN_PASS: 'p', DRIVER2_USER: 'd2' });
        expect(c.legacyUsers.admin).toEqual({ user: 'Admin', pass: 'p' });
        expect(c.legacyUsers.driver2).toEqual({ user: 'd2', pass: undefined });
    });
});

describe('loadConfig validation', () => {
    it('requires SESSION_SECRET', () => {
        expect(problemsOf({})).toEqual([
            'SESSION_SECRET is required (a long random string; sessions are invalidated if it changes)',
        ]);
    });

    it('requires a long SESSION_SECRET in production', () => {
        const p = problemsOf({ NODE_ENV: 'production', SESSION_SECRET: 'short', TURSO_DATABASE_URL: 'libsql://x.turso.io', TURSO_AUTH_TOKEN: 't' });
        expect(p).toEqual(['SESSION_SECRET must be at least 32 characters in production']);
    });

    it('requires TURSO_DATABASE_URL in production', () => {
        const p = problemsOf({ NODE_ENV: 'production', SESSION_SECRET: base.SESSION_SECRET });
        expect(p).toEqual(['TURSO_DATABASE_URL is required in production (a local file would be lost on redeploy)']);
    });

    it('requires TURSO_AUTH_TOKEN and a proper scheme when a Turso URL is set', () => {
        // Deliberately pointing a local process at Turso, so the guard below is off.
        const turso = { ...base, ALLOW_TURSO_OUTSIDE_PRODUCTION: 'true' };
        expect(problemsOf({ ...turso, TURSO_DATABASE_URL: 'libsql://x.turso.io' })).toEqual([
            'TURSO_AUTH_TOKEN is required when TURSO_DATABASE_URL is set',
        ]);
        expect(problemsOf({ ...turso, TURSO_DATABASE_URL: 'x.turso.io', TURSO_AUTH_TOKEN: 't' })).toEqual([
            'TURSO_DATABASE_URL must start with libsql://, https://, or wss://',
        ]);
        const c = loadConfig({ ...turso, TURSO_DATABASE_URL: 'libsql://x.turso.io', TURSO_AUTH_TOKEN: 't' });
        expect(c.db).toEqual({ kind: 'turso', url: 'libsql://x.turso.io', authToken: 't' });
    });

    it('refuses a real database with NODE_ENV unset, which is a deploy that forgot', () => {
        /* The failure this stops is silent: Secure cookies off, no HSTS, no
           proxy trust, and a health check that says ok. */
        const p = problemsOf({ ...base, TURSO_DATABASE_URL: 'libsql://x.turso.io', TURSO_AUTH_TOKEN: 't' });
        expect(p).toHaveLength(1);
        expect(p[0]).toMatch(/NODE_ENV is "development"/);
        expect(p[0]).toMatch(/ALLOW_TURSO_OUTSIDE_PRODUCTION/);
    });

    it('rejects an invalid timezone, port and NODE_ENV', () => {
        expect(problemsOf({ ...base, APP_TIMEZONE: 'Mars/Olympus' })).toEqual([
            'APP_TIMEZONE "Mars/Olympus" is not a valid IANA timezone',
        ]);
        expect(problemsOf({ ...base, PORT: 'abc' })[0]).toMatch(/^PORT: /);
        expect(problemsOf({ ...base, PORT: '70000' })[0]).toMatch(/^PORT: /);
        expect(problemsOf({ ...base, NODE_ENV: 'staging' })[0]).toMatch(/^NODE_ENV: /);
    });

    it('reports every problem at once, not just the first', () => {
        const p = problemsOf({ NODE_ENV: 'production', APP_TIMEZONE: 'Nowhere', FILES_ENABLED: 'true', S3_BUCKET: 'b' });
        expect(p).toHaveLength(4);
        expect(p.join('\n')).toMatch(/SESSION_SECRET/);
        expect(p.join('\n')).toMatch(/APP_TIMEZONE/);
        expect(p.join('\n')).toMatch(/TURSO_DATABASE_URL/);
        expect(p.join('\n')).toMatch(/missing: S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/);
    });

    it('the error message lists each problem on its own line', () => {
        expect(() => loadConfig({})).toThrow(/^Invalid configuration:\n  - SESSION_SECRET/);
    });

    it('builds the S3 block when files are enabled and complete', () => {
        const c = loadConfig({
            ...base, FILES_ENABLED: 'true', S3_BUCKET: 'izy-pod', S3_REGION: 'us-east-2',
            S3_ACCESS_KEY_ID: 'AKIA', S3_SECRET_ACCESS_KEY: 'shh', S3_KMS_KEY_ID: 'kms-1',
        });
        expect(c.files).toEqual({
            enabled: true,
            s3: { bucket: 'izy-pod', region: 'us-east-2', accessKeyId: 'AKIA', secretAccessKey: 'shh', kmsKeyId: 'kms-1' },
        });
    });
});

describe('trusting a proxy', () => {
    /* Getting this wrong is quiet and consequential: too low and every audit
     * row records Render's address instead of the courier's, and the
     * per-address throttle counts the whole internet as one caller; too high
     * and a caller sets X-Forwarded-For and chooses both for themselves. */
    it('trusts nothing when the connection is direct', () => {
        expect(loadConfig(base).trustProxy).toBe(0);
    });

    it('trusts two hops in production, because Cloudflare sits in front of Render', () => {
        /* IT WAS ONE, AND ONE WAS SHORT BY EXACTLY THE HOP THAT MATTERS. The
           chain is client -> Cloudflare -> Render -> this process, so
           trusting a single hop stopped at Cloudflare's edge: every session
           row and every audit entry recorded a Cloudflare address, and the
           per-address throttle counted everybody arriving through one edge
           as the same caller. The page that shows somebody where they are
           signed in said Cloudflare on every line.

           Observed rather than reasoned: a portal session on production
           recorded 172.71.146.145, which is inside Cloudflare's 172.64.0.0/13.

           The comment above this block still applies in both directions, and
           the "too high" half is now the live risk: this trusts
           X-Forwarded-For two deep, so a request that reaches the origin
           without passing through Cloudflare can choose its own address.
           Closing that is an infrastructure job (authenticated origin pulls,
           or a secret header), and TRUST_PROXY exists to correct the count
           without a deploy if the chain ever changes. */
        const c = loadConfig({ ...base, NODE_ENV: 'production', TURSO_DATABASE_URL: 'libsql://x.turso.io', TURSO_AUTH_TOKEN: 't' });
        expect(c.trustProxy).toBe(2);
    });

    it('can be set explicitly, and refuses a value that is not a hop count', () => {
        expect(loadConfig({ ...base, TRUST_PROXY: '2' }).trustProxy).toBe(2);
        expect(problemsOf({ ...base, TRUST_PROXY: 'true' }).join(' ')).toMatch(/TRUST_PROXY/);
        expect(problemsOf({ ...base, TRUST_PROXY: '-1' }).join(' ')).toMatch(/TRUST_PROXY/);
    });
});

describe('describeConfig', () => {
    it('never includes secrets', () => {
        const c = loadConfig({
            ...base, ALLOW_TURSO_OUTSIDE_PRODUCTION: 'true',
            TURSO_DATABASE_URL: 'libsql://x.turso.io', TURSO_AUTH_TOKEN: 'tok-secret',
            FILES_ENABLED: 'true', S3_BUCKET: 'izy-pod', S3_REGION: 'us-east-2', S3_ACCESS_KEY_ID: 'AKIA-secret', S3_SECRET_ACCESS_KEY: 'shh-secret',
            ADMIN_PASS: 'admin-secret',
        });
        const text = JSON.stringify(describeConfig(c));
        expect(text).not.toMatch(/secret/);
        expect(text).not.toMatch(/tok-/);
        expect(text).toMatch(/Turso \(remote\)/);
        expect(text).toMatch(/S3 izy-pod \(us-east-2\)/);
    });
});

/* ───────────────── WHAT IS IN THAT VARIABLE, WHEN IT IS NOT A KEY
 *
 * Two dead ends in a row got us here, and the shape of the mistake is the
 * same one twice. `routing: off` covered four situations and named none of
 * them. Replacing it with "is not a PEM private key" was better and still
 * not actionable: the value was set twice from a dashboard this process
 * cannot read, and both times production answered with that same sentence.
 *
 * A status nobody can act on is not a status. See Config['routing'].off and
 * the note on describeKeyShape itself.
 */
describe('describing a private key that is not one, without quoting it', () => {
    it('spots the whole service-account JSON', () => {
        const json = JSON.stringify({ type: 'service_account', private_key: 'secret-material' });
        const said = describeKeyShape(json);
        expect(said).toContain('whole service-account JSON');
        expect(said).toContain('private_key');
        /* AND NOT THE KEY INSIDE IT. The JSON branch is the one where the
           real key is actually present in the input, so it is the branch
           where echoing the input would publish it. */
        expect(said).not.toContain('secret-material');
    });

    it('spots a key id pasted instead of a key, which is the likely one', () => {
        /* THE TWO FIELDS ARE ADJACENT IN THAT FILE and the id looks
           plausibly like a key: 40 hex characters. This is a made-up one. */
        const said = describeKeyShape('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
        expect(said).toContain('private_key_id');
        expect(said).toContain('40 hex characters');
    });

    it('says so when there is no BEGIN line, and counts rather than quotes', () => {
        /* INVENTED, NOT A PREFIX OFF A REAL KEY. The first draft used the
           opening characters of a genuine PKCS#8 key, on the reasoning that
           they are structural and identical for every 2048-bit key. That
           reasoning is correct and was still the wrong call: this is a
           PUBLIC repository, the fragment came from a real service
           account's key, and "the first forty characters are fixed anyway"
           is a judgement nobody reviewing this file should have to re-make. */
        const body = 'bm90LWEtcmVhbC1rZXktanVzdC1iYXNlNjQtc2hhcGVkLXRleHQ';
        const said = describeKeyShape(body);
        expect(said).toContain('no BEGIN line');
        expect(said).toContain(`${body.length} characters`);
        /* The base64 IS the key. A count is a property of RSA; a fragment
           is key material, and the obvious "helpful" edit is to show the
           first few characters so somebody can recognise it. */
        expect(said).not.toContain('bm90LWEt');
    });

    it('tells a public half or a certificate from a private key', () => {
        const said = describeKeyShape('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----');
        expect(said).toContain('BEGIN line');
        expect(said).toContain('PRIVATE KEY');
        expect(said).not.toContain('AAAA');
    });

    it('says empty rather than "0 characters with no BEGIN line"', () => {
        /* Reachable only through a caller that checked truthiness first, so
           it should not happen -- which is exactly why it should read as a
           sentence rather than as a measurement of nothing. */
        expect(describeKeyShape('   ')).toBe('it is empty');
    });

    it('carries no fragment of any input, whatever the input', () => {
        /* THE PROPERTY, ASSERTED OVER ALL THE BRANCHES AT ONCE rather than
           one at a time, because the risk is a branch added later. /health
           is unauthenticated: this string reaches anybody who asks. */
        const inputs = [
            '{"private_key":"ZZZQQQ"}',
            'deadbeefdeadbeefdeadbeefdeadbeef0123',
            'ZZZQQQnotbase64atall',
            '-----BEGIN CERTIFICATE-----ZZZQQQ-----END CERTIFICATE-----',
        ];
        for (const input of inputs) {
            expect(describeKeyShape(input), input).not.toContain('ZZZQQQ');
            expect(describeKeyShape(input), input).not.toContain('deadbeef');
        }
    });
});
