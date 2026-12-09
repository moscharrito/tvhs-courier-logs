/* The side rail, and collapsing it (ticket 5.14).
 *
 * Most of these are about what collapsing must NOT cost. Two of them are
 * defects this file was written after hitting: a Sign out button that lost
 * its name to a display:none, and a rail that highlighted nothing once it was
 * down to two letters.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from './auth';
import { App } from './App';
import { mockFetch } from '../test/setup';
import { clearOutbox, enqueue, queued, resetOutboxForTests, setOutboxUser } from '../lib/outbox';

const session = { id: 1, username: 'dee.dispatch', name: 'Dee Dispatch', role: 'staff', route: null };
const projects = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'admin' }];

function renderAt(path: string, routes: Record<string, unknown> = {}) {
    /* `calls` comes back alongside the render result so a test can assert
       what was NOT requested -- that a refused sign-out never reached
       /api/logout, for one. Additive: the callers that only want `unmount`
       are untouched. */
    const { calls } = mockFetch({
        'GET /api/session': session,
        'GET /api/me/projects': projects,
        'GET /api/login/device': { enrolled: false },
        ...routes,
    });
    return {
        ...render(
            <MemoryRouter initialEntries={[path]}>
                <AuthProvider><App /></AuthProvider>
            </MemoryRouter>,
        ),
        calls,
    };
}

const rail = () => document.querySelector('.izy') as HTMLElement;
const toggle = () => screen.getByRole('button', { name: /the menu/ });

beforeEach(async () => {
    window.localStorage.clear();
    /* ───── A CLEAN OUTBOX PER TEST, AND WHY IT IS NOT HOUSEKEEPING ──────
     *
     * The two sign-out tests below failed about half the time, and on the CI
     * runner they failed EVERY time. A probe on a branch said why.
     *
     * The record was enqueued, navigator.onLine was false, and it was posted
     * and rejected anyway. So the sender was not a flush of this test's --
     * every one of those bails on the offline check. It was a flush still in
     * flight from an EARLIER TEST IN THIS FILE, which passed that check
     * while the connection was still up and then awaited. cleanup() unmounts
     * the app between tests, and `sending` is module state that survives it,
     * so the loop simply carried on and picked up a record written by a test
     * that had not existed when it started. The route is not in this file's
     * mock table, so it 404'd, and a 4xx is a PERMANENT rejection: the entry
     * is discarded rather than retried.
     *
     * Then confirmSignOut found an empty queue, had nothing to warn about,
     * and signed out without asking -- which is the thing the test exists to
     * prove it does not do.
     *
     * WHETHER IT RACED WAS DECIDED BY NODE. v24 locally finished that flush
     * before the next test; v20 on the runner did not. Hence green on one
     * machine, red on every run of the other, for a file nobody had touched.
     *
     * resetOutboxForTests is the seam that already exists for this -- see
     * SyncStatus.test.tsx, which has needed it since it was written -- and
     * it drops `sending` along with the open database, so no loop crosses a
     * test boundary. Clearing the store as well means each test starts from
     * a queue it put there itself rather than one the file left behind. */
    resetOutboxForTests();
    await clearOutbox().catch(() => { /* no IndexedDB, nothing queued */ });
});

describe('the side rail', () => {
    it('collapses and expands, and says which the button will do', async () => {
        renderAt('/');
        const button = await screen.findByRole('button', { name: 'Collapse the menu' });
        expect(button).toHaveAttribute('aria-expanded', 'true');
        expect(rail()).not.toHaveClass('is-collapsed');

        fireEvent.click(button);
        expect(rail()).toHaveClass('is-collapsed');
        expect(toggle()).toHaveAccessibleName('Expand the menu');
        expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    });

    it('remembers, so it is not a choice you make every morning', async () => {
        const { unmount } = renderAt('/');
        fireEvent.click(await screen.findByRole('button', { name: 'Collapse the menu' }));
        unmount();

        renderAt('/');
        expect(await screen.findByRole('button', { name: 'Expand the menu' })).toBeInTheDocument();
        expect(rail()).toHaveClass('is-collapsed');
    });

    it('keeps every link reachable and named while collapsed', async () => {
        /* A rail that hides itself entirely takes the navigation with it, so
           reaching Home costs opening a menu first. It collapses to initials,
           and the words stay in the document for anybody who cannot see the
           initials: "UP" is not a project name.

           Same caveat as the Sign out case below: css:false here, so this
           pins the markup and the browser pins the clipping. */
        renderAt('/');
        fireEvent.click(await screen.findByRole('button', { name: 'Collapse the menu' }));

        const nav = screen.getByRole('navigation', { name: 'Main' });
        /* "Your account" rather than "This phone": dee.dispatch is staff, and
           the account link is only called This phone for a driver, who is the
           only role that can put a phone behind a PIN. The name here is
           incidental to what this test is about; it has to be the one this
           user actually gets. */
        for (const name of ['Home', 'UH Pharmacy Courier', 'Your account']) {
            expect(within(nav).getByRole('link', { name })).toBeInTheDocument();
        }
    });

    it('keeps the word Sign out in the document when the eye cannot see it', async () => {
        /* The first rule written for this hid every span in the footer, which
           caught the button's own label as well as the username and left an
           icon button with no accessible name at all.

           BE HONEST ABOUT WHAT THIS COVERS. vitest runs with css:false, so no
           stylesheet is applied here and this cannot fail the way the real
           bug failed. It pins the half that lives in the markup: the word is
           rendered rather than swapped for the icon. The other half, that the
           collapsed rules clip the label instead of display:none-ing it out
           of the accessibility tree, was checked in a browser and can only be
           checked in one. */
        renderAt('/');
        fireEvent.click(await screen.findByRole('button', { name: 'Collapse the menu' }));
        expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    });

    it('lights the project anywhere inside it, not only on its own page', async () => {
        /* A project's link points at the project's own page, so standing on
           the board lit nothing in this rail. Survivable while every item was
           spelled out; with the rail down to two letters, nothing highlighted
           means nothing telling you which project you are in. */
        renderAt('/projects/uh/board', {
            'GET /api/projects/uh/uh/board*': {
                serviceDate: '2026-09-15',
                /* `summary`, not `stats`, and `total`, not `orders`. This
                   fixture had never matched the endpoint, so Board rendered
                   against undefined and threw on every run of this file. The
                   assertion below is about the rail and passed anyway, which
                   is how an unhandled error sat in a green-looking suite:
                   242 tests passing and `npm test -w web` exiting 1. */
                summary: { total: 0, unassigned: 0, assigned: 0, inTransit: 0, delivered: 0, failed: 0, dueSoon: 0, overdue: 0 },
                pool: [], lanes: [], activity: [], idleCouriers: [], sites: [],
            },
        });
        const link = await screen.findByRole('link', { name: 'UH Pharmacy Courier' });
        expect(link).toHaveClass('active');
    });

    it('does not light a project you are merely near', async () => {
        // /users is nobody's project.
        renderAt('/users', { 'GET /api/users': [] });
        const link = await screen.findByRole('link', { name: 'UH Pharmacy Courier' });
        expect(link).not.toHaveClass('active');
    });
});

describe('signing out when the queue is not empty', () => {
    /* The rail's Sign out used to go straight to signOut(), which empties the
       offline queue -- and empties it AFTER /api/logout, so by then nothing
       in it could be sent whatever happened. A courier who worked a run with
       no signal lost the run to one click. These two prove the guard is
       actually wired to the button, against the real queue rather than a
       mock of it: lib/outbox.test.ts already covers the decision itself. */

    const offline = () => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    };

    /* ───── OFFLINE BEFORE THE RENDER, AND THIS WAS A REAL FLAKE ─────────
     *
     * Both tests here used to go offline AFTER renderAt, and both failed
     * perhaps half the time -- on CI, and locally when this file was run
     * with -t so that this was the first render in it.
     *
     * Mounting the app starts the outbox (lib/outbox.ts, startOutbox) and
     * the first thing it does is flush. flush() reads navigator.onLine ONCE
     * at the top, and at that moment the connection was still up, so it took
     * the sending lock and carried on -- then awaited. The enqueue below
     * landed inside that await, so the flush that had already decided it was
     * online picked the new entry up and posted it. The route is not in this
     * file's mock table, so it came back 404, and a 4xx is a PERMANENT
     * rejection: the entry is discarded rather than retried.
     *
     * By the time Sign out was clicked the queue was empty, so
     * confirmSignOut had nothing to warn about and went straight through,
     * and the assertion that it asks first failed. Whether it raced was
     * decided by whether an earlier test in the file had already started the
     * outbox -- which is to say, by the order the tests happened to run in.
     *
     * NOTHING IS WRONG WITH THE PRODUCT HERE. On a phone this is correct
     * behaviour: a flush that began while the signal was there sends what it
     * finds, and real failures come back as network errors and are retried
     * rather than discarded. It is the fixture that was racing, so the
     * fixture is what is fixed -- the connection is down before anything is
     * mounted, so no flush ever passes its own check. */
    const renderOffline = (routes: Record<string, unknown> = {}) => {
        offline();
        return renderAt('/', routes);
    };

    it('asks first, and a refusal signs nobody out', async () => {
        const { calls } = renderOffline({ 'POST /api/logout': { ok: true } });
        await screen.findByRole('button', { name: 'Sign out' });

        setOutboxUser('dee.dispatch');
        await enqueue({ url: '/api/projects/uh/uh/orders/1/arrive', body: {}, label: 'Delivery for Ines Vargas', orderId: 1 });
        /* The whole premise of the test. Asserted rather than assumed,
           because when this raced the queue was silently empty and the
           failure pointed at the confirm instead of at the cause.
        
           NOT a count: the test below runs after this one and the first
           test's record is still there by design -- refusing the sign-out
           is what keeps it. A count here would pass today and fail the day
           somebody adds a third case or reorders the file, which is the
           same class of mistake this assertion exists to catch. */
        expect(await queued(), 'the record must still be waiting').not.toHaveLength(0);

        const asked = vi.spyOn(window, 'confirm').mockReturnValue(false);
        fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

        await waitFor(() => expect(asked).toHaveBeenCalled());
        expect(asked.mock.calls[0]![0]).toContain('1 record is');
        /* The point of the whole change: the session survives a refusal, and
           so does the record. */
        expect(calls).not.toContain('POST /api/logout');
        expect(await queued()).toHaveLength(1);
    });

    it('still signs out when the courier accepts the loss', async () => {
        /* A guard that cannot be got past is a courier stuck in a session on
           a phone they are handing back. */
        const { calls } = renderOffline({ 'POST /api/logout': { ok: true } });
        await screen.findByRole('button', { name: 'Sign out' });

        setOutboxUser('dee.dispatch');
        await enqueue({ url: '/api/projects/uh/uh/orders/2/arrive', body: {}, label: 'Delivery', orderId: 2 });
        expect(await queued(), 'the record must still be waiting').not.toHaveLength(0);

        vi.spyOn(window, 'confirm').mockReturnValue(true);
        fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

        await waitFor(() => expect(calls).toContain('POST /api/logout'));
    });
});

/* ────────────────── THE SORT BENCH, AND WHO HAS NO BENCH
 *
 * The contract manager and the three billing logins are `pharmacy`
 * memberships that name every counter. They are not a counter: there are no
 * packages in front of them. University Health asked on 22 November 2026 for
 * the bench off their screens, having found it there -- the same request,
 * and the same reasoning, as the counter panels taken off on 12 November.
 *
 * The rail decides it from the membership rather than by counting
 * pharmacies: see the note above oversees() in modules/uh/portal-capability.ts
 * for why counting is the test that quietly breaks the day a real counter is
 * given its neighbour's deliveries to watch.
 */
describe('the sort bench on a counter rail', () => {
    const counter = [{
        id: 2, code: 'uh', name: 'UH Pharmacy Courier',
        timezone: 'America/Chicago', role: 'pharmacy',
    }];

    const railFor = async (project: Record<string, unknown>) => {
        mockFetch({
            'GET /api/session': session,
            'GET /api/me/projects': [project],
            'GET /api/login/device': { enrolled: false },
            /* ENOUGH OF THE PORTAL TO RENDER, even though the rail is
               what is under test: the rail lives inside whatever page is
               open, so a page that throws on a stub takes the rail with it
               and the failure reads as a missing link rather than a broken
               fixture. Trimming these cost a confusing twenty minutes. */
            'GET /api/projects/uh/uh/client/summary': {
                serviceDate: '2026-09-14', timezone: 'America/Chicago',
                pharmacies: [{ id: 7, code: 'discharge', name: 'Discharge Pharmacy' }],
                byStatus: {}, total: 0, outstanding: 0, delivered: 0, notDelivered: 0, notes: [],
            },
            'GET /api/projects/uh/uh/client/orders*': {
                from: '2026-09-14', to: '2026-09-14',
                pharmacies: [{ id: 7, code: 'discharge', name: 'Discharge Pharmacy' }],
                orders: [], truncated: false, notes: [],
            },
            'GET /api/projects/uh/uh/client/drivers*': {
                serviceDate: '2026-09-14', lanes: [],
            },
            'GET /api/projects/uh/uh/list-drops*': {
                drops: [], total: 0, returned: 0, status: 'outstanding',
                pharmacies: [{ id: 7, code: 'discharge', name: 'Discharge Pharmacy' }],
            },
            '*': {},
        });
        render(
            <MemoryRouter initialEntries={['/']}>
                <AuthProvider><App /></AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('link', { name: 'Deliveries' });
    };

    it('offers it to a pharmacy standing at a counter', async () => {
        await railFor(counter[0]!);
        expect(screen.getByRole('link', { name: 'Sort' })).toBeInTheDocument();
    });

    it('does not offer it to an account that oversees the contract', async () => {
        await railFor({ ...counter[0]!, overseesContract: true });
        expect(screen.queryByRole('link', { name: 'Sort' })).toBeNull();
        /* The rest of their rail is untouched: they still read deliveries
           and performance, which is what those accounts are for. */
        expect(screen.getByRole('link', { name: 'Deliveries' })).toBeInTheDocument();
    });

    it('keeps the bench when the server says nothing at all', async () => {
        /* `=== true`, not `!== false`. A phone holds its bundle across a
           deploy, so a client that knows this field can be talking to a
           server that does not send it yet -- and reading absence as
           "oversees" would take the bench from every counter at once for
           the minute a rollout takes. */
        await railFor(counter[0]!);
        expect(screen.getByRole('link', { name: 'Sort' })).toBeInTheDocument();
        expect(counter[0]).not.toHaveProperty('overseesContract');
    });

    it('is not offered on an account that only oversees, even as false', async () => {
        /* The literal-true rule from the other direction: an explicit false
           is a counter, and must keep its bench. */
        await railFor({ ...counter[0]!, overseesContract: false });
        expect(screen.getByRole('link', { name: 'Sort' })).toBeInTheDocument();
    });
});

/* ────────────────── THE BILLING PARTNER'S RAIL
 *
 * A `finance` membership is accounts payable on either side of the contract.
 * They read invoices we have already sent and the proof behind the lines on
 * them, and the server refuses them every other route in the application --
 * server/test/access-matrix.test.mjs calls each one as this principal and
 * proves it.
 *
 * So the rail carries one entry. A second would be a link to a 403, which is
 * the failure the board taught us: a screen offered to somebody who cannot
 * have it is worse than no screen, because they do not find out until they
 * are looking at a spinner.
 */
describe('the rail a billing partner gets', () => {
    const partner = {
        id: 2, code: 'uh', name: 'UH Pharmacy Courier',
        timezone: 'America/Chicago', role: 'finance',
    };

    const railForFinance = async () => {
        mockFetch({
            'GET /api/session': session,
            'GET /api/me/projects': [partner],
            'GET /api/login/device': { enrolled: false },
            'GET /api/projects/uh/uh/invoices': { invoices: [] },
            '*': {},
        });
        render(
            <MemoryRouter initialEntries={['/']}>
                <AuthProvider><App /></AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('link', { name: 'Invoices' });
    };

    it('offers the invoices', async () => {
        await railForFinance();
        expect(screen.getByRole('link', { name: 'Invoices' }))
            .toHaveAttribute('href', '/projects/uh/invoices');
    });

    it('offers nothing else from the console', async () => {
        await railForFinance();
        for (const name of ['Deliveries', 'Sort', 'Performance', 'Board', 'Orders', 'Home']) {
            expect(screen.queryByRole('link', { name }), name).toBeNull();
        }
    });

    it('keeps their own account, which is where a password is changed', async () => {
        /* Not part of the contract and not a screen of ours: everybody who
           can sign in has to be able to change their password and see their
           live sessions. */
        await railForFinance();
        expect(screen.getByRole('link', { name: 'Your account' })).toBeInTheDocument();
    });
});
