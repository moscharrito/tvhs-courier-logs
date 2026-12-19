/* One delivery, looked up by two different people.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE EXISTS NOW AND NOT BEFORE.
 *
 * This screen had no test at all, which was survivable while it was one
 * console page for everybody. It is not one page any more: a courier opens
 * it from Details on their own stop and gets the phone app's frame, and
 * dispatch opens it at a desk and gets the console. A branch on who is
 * reading, with no test on it, on a screen that shows what a delivery
 * billed at.
 *
 * THE ONE THAT MATTERS IS PRICING. The server withholds it from a courier
 * (modules/uh/orders.ts) rather than the screen hiding it, so the fixture
 * below mirrors that: the courier's response simply has no `pricing` key.
 * The assertion is still worth making here, because the day somebody
 * "helpfully" makes this screen render a pricing panel from something else
 * is the day a driver can read the contract's margin off their own stop.
 *
 * Every name and address here is invented.
 */

import { describe, it, expect } from 'vitest';
import { render, screen, within, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { OrderDetail } from './OrderDetail';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';

const session = { id: 4, username: 'ada.courier', name: 'Ada Courier', role: 'driver', route: null };
const asCourier = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'courier' }];
const asLead = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'lead' }];
const asAdmin = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'admin' }];

const detail = (over = {}) => ({
    id: 4182, siteId: 1, externalRef: 'RX-7001', serviceType: 'scheduled', serviceDate: '2026-10-31',
    recipientName: 'Ines Vargas', address: '1100 Broadway St', city: 'San Antonio', state: 'TX', zip: '78215',
    zone: 1, status: 'delivered', dueAt: '2026-10-31T19:00:00.000Z',
    assignedTo: 'ada.courier', assignedToName: 'Ada Courier',
    sla: { state: 'met', minutesToDue: 12, onTime: true, measuredAt: null, measuredFrom: null },
    recipientPhone: '210-555-0144', addressLine: '1100 Broadway St', addressLine2: '', deliveryNotes: '',
    signatureRequired: true, geocodeStatus: 'ok', receivedAt: '2026-10-31T15:00:00.000Z',
    pickupDueAt: null, pickupAt: null, arrivedAt: null, deliveredAt: '2026-10-31T18:48:00.000Z',
    returnedAt: null, assignedAt: null, pickedUpBy: '', receivedBy: 'Ines Vargas', failureReason: '',
    dailyListId: null, packages: [], custody: [], allowed: [],
    ...over,
});

/* The row labels down the left of the tables.
 *
 * Read off the elements rather than through getByRole('rowheader'): a bare
 * <th> in a tbody row does not reliably map to that role in jsdom, so
 * `queryByRole('rowheader', ...)` returns null whether the row is there or
 * not. An assertion that passes for the wrong reason is worse than none,
 * and this one is about a row being ABSENT. */
const rowLabels = () => [...document.querySelectorAll('.izy-table th')].map((th) => th.textContent);

function renderAs(projects: unknown, over = {}, extra: Record<string, unknown> = {}) {
    const mocked = mockFetch({
        'GET /api/session': session,
        'GET /api/me/projects': projects,
        'GET /api/projects/uh/uh/orders/4182': detail(over),
        'GET /api/projects/uh/uh/orders/4182/messages': { messages: [] },
        ...extra,
    });
    render(
        <MemoryRouter initialEntries={['/projects/uh/orders/4182']}>
            <AuthProvider>
                <Routes><Route path="/projects/:code/orders/:orderId" element={<OrderDetail />} /></Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

describe('a courier looking one up', () => {
    it('gets the phone app\'s frame, with the delivery pinned above the record', async () => {
        renderAs(asCourier);
        await screen.findByRole('heading', { name: 'Order #4182' });

        /* The region that does not scroll away while the tables below do. */
        const panel = screen.getByRole('group', { name: 'This delivery' });
        expect(within(panel).getByText('Ines Vargas')).toBeInTheDocument();
        expect(within(panel).getByText('delivered')).toBeInTheDocument();
        expect(document.querySelector('.izy-screen')).not.toBeNull();
    });

    it('does not print the name and the address twice', async () => {
        /* They are in the panel. The Delivery table used to repeat them four
           rows later, which is the duplication the panel exists to remove. */
        renderAs(asCourier);
        await screen.findByRole('heading', { name: 'Order #4182' });
        expect(screen.getAllByText('Ines Vargas')).toHaveLength(1);
        expect(rowLabels()).not.toContain('Recipient');
        expect(rowLabels()).not.toContain('Address');
        /* The phone is not in the panel, so it keeps a row of its own: it is
           the thing somebody opens this screen to find. */
        expect(screen.getByText('210-555-0144')).toBeInTheDocument();
    });

    it('is sent back to their run, never to the dispatch console', async () => {
        /* Back pointed at the orders list, which is a filter naming every
           counter on the contract and a box for looking up another courier.
           A driver reaches this from their own stop. */
        renderAs(asCourier);
        const back = await screen.findByRole('link', { name: 'Back to today' });
        expect(back).toHaveAttribute('href', '/projects/uh/my-run');
        expect(screen.queryByRole('link', { name: 'Orders' })).toBeNull();
    });

    it('is shown no pricing, because the server sends none', async () => {
        /* Withheld server-side, asserted here anyway: the failure this
           guards against is somebody rebuilding the panel from another
           field, and a driver reading the contract's margin off their own
           stop. */
        renderAs(asCourier);
        await screen.findByRole('heading', { name: 'Order #4182' });
        expect(screen.queryByRole('heading', { name: 'What it bills at' })).toBeNull();
        expect(screen.queryByText(/\$/)).toBeNull();
    });

    it('still offers the proof of delivery, which is why they opened it', async () => {
        renderAs(asCourier);
        const pod = await screen.findByRole('link', { name: 'Proof of delivery (PDF)' });
        expect(pod).toHaveAttribute('href', '/api/projects/uh/uh/orders/4182/pod.pdf');
    });
});

describe('a site lead looking one up', () => {
    it('keeps the console page and the whole record', async () => {
        /* The other half of the branch. A lead reads this at a desk next to
           the orders list, and the frame — a fixed-height sheet pinned to
           the bottom of a 1400px window — would be a shape borrowed past
           the point where it means anything. */
        renderAs(asLead);
        await screen.findByRole('heading', { name: 'Order #4182' });
        await waitFor(() => expect(document.querySelector('.izy-screen')).toBeNull());
        expect(screen.getByRole('link', { name: 'Orders' })).toHaveAttribute('href', '/projects/uh/orders');
        /* Recipient and address keep their rows: there is no panel here.
           Matched loosely, because the Recipient cell carries the phone
           beside the name and the Delivered row carries who signed. */
        expect(rowLabels()).toContain('Recipient');
        expect(rowLabels()).toContain('Address');
        expect(screen.getAllByText(/Ines Vargas/).length).toBeGreaterThan(0);
    });
});

/* ───────────────────────────────── proof that it came back
 *
 * Inline rather than only inside the PDF, because the question it answers
 * -- "did that actually come back?" -- gets asked on the phone while
 * somebody is looking at this screen.
 */
describe('the return form on our own copy', () => {
    const cameBack = (over = {}) => ({
        status: 'failed', deliveredAt: null, receivedBy: '', failureReason: 'nobody_home',
        returnedAt: '2026-10-31T20:10:00.000Z', ...over,
    });

    it('shows the signed sheet when there is one', async () => {
        renderAs(asLead, cameBack({ returnForm: { available: true, reason: '' } }));
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('heading', { name: 'The signed sheet for the return attempt' })).toBeInTheDocument();
        expect(screen.getByAltText(/sheet for the return attempt/i))
            .toHaveAttribute('src', '/api/projects/uh/uh/orders/4182/return-form');
    });

    it('says the sheet may name other patients, because it does', async () => {
        renderAs(asLead, cameBack({ returnForm: { available: true, reason: '' } }));
        await screen.findByRole('heading', { name: 'Order #4182' });
        expect(screen.getByText(/may list other deliveries brought back at the same time/i))
            .toBeInTheDocument();
    });

    it('gives the reason instead of a broken image', async () => {
        renderAs(asLead, cameBack({
            returnForm: {
                available: false,
                reason: 'This came back to a pharmacy, but no photograph of the signed return form was recorded.',
            },
        }));
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('heading', { name: 'The signed sheet for the return attempt' })).toBeInTheDocument();
        expect(screen.getByText(/no photograph of the signed return form/i)).toBeInTheDocument();
        expect(screen.queryByAltText(/sheet for the return attempt/i)).toBeNull();
    });

    it('says nothing at all about a delivery that never came back', async () => {
        /* A return is a custody fact and never an outcome: the card must not
           imply a missing sheet on a delivery that arrived. */
        renderAs(asLead, { returnForm: { available: false, reason: '' } });
        await screen.findByRole('heading', { name: 'Order #4182' });
        expect(screen.queryByRole('heading', { name: 'The signed sheet for the return attempt' })).toBeNull();
    });

    it('renders against a server too old to send the field', async () => {
        renderAs(asLead, cameBack());
        await screen.findByRole('heading', { name: 'Order #4182' });
        expect(screen.queryByRole('heading', { name: 'The signed sheet for the return attempt' })).toBeNull();
        /* That the rest of the page is still there. Asserted on the proof
           of delivery link rather than the patient's name: the name is
           drawn in different places for different roles and outcomes, and
           an assertion that moves with the layout tells you nothing about
           the field this test is actually about. */
        expect(screen.getByText('Proof of delivery (PDF)')).toBeInTheDocument();
    });
});

/* ──────────────────────── AND NO WAY TO FIX A MISSING ONE
 *
 * There was a describe here covering an upload on this page: a return
 * recorded without its photograph could be given one from the order, which
 * was the only route to it. Setting `returned_at` is exactly what takes an
 * order out of the "still in the van" query the return screen is built
 * from, so once a hand-back is recorded there is no other screen that can
 * supply the picture.
 *
 * It came off on 9 November at the operator's instruction -- photographs
 * are taken by the courier, on the courier's screen, and this page reports.
 * The consequence is above and is deliberate; the server route still exists
 * and still refuses a return form on a delivery that never came back.
 *
 * The tests below are what remains: this page SAYS the photograph is
 * missing, and offers nothing to do about it.
 */

/* ── THE TWO ZONES ────────────────────────────────────────────────────────
 *
 * This screen showed one row labelled "Zone" holding University Health's
 * billing band. A courier delivering fourteen road miles out to 78247 was
 * paid the bottom rate because that ZIP is zone 1 on the bid table, and this
 * is the page somebody opens to argue about exactly that -- where it showed
 * them "Zone 1" with nothing to say which zone it meant.
 *
 * The fixture's numbers are the real shape of the fault: billing zone 1,
 * pay zone 2, fourteen miles.
 */
describe('billing zone and pay zone, which are different numbers', () => {
    const fourteenMiles = { zone: 1, payZone: 2, payMiles: 14.2, payBasis: 'road' };

    it('labels each row with whose zone it is', async () => {
        renderAs(asLead, fourteenMiles);
        await screen.findByRole('heading', { name: 'Order #4182' });

        /* Neither row may be labelled the bare word that caused this. */
        expect(rowLabels()).toContain('Zone (billing)');
        expect(rowLabels()).toContain('Zone (pay)');
        expect(rowLabels()).not.toContain('Zone');
    });

    it('shows the pay band with the miles, so it can be checked', async () => {
        renderAs(asLead, fourteenMiles);
        await screen.findByRole('heading', { name: 'Order #4182' });

        /* The miles are the point: a band on its own cannot be argued with
           by the person being paid. */
        expect(screen.getByText(/Zone 2/)).toBeInTheDocument();
        expect(screen.getByText(/14\.2 mi/)).toBeInTheDocument();
        expect(screen.getByText(/Distance from the pickup pharmacy/)).toBeInTheDocument();
    });

    it('says a straight line is not a road route', async () => {
        renderAs(asLead, { ...fourteenMiles, payBasis: 'straight-line' });
        await screen.findByRole('heading', { name: 'Order #4182' });

        /* A straight line understates a drive, so it understates the band.
           Quoting the miles without saying which kind invites an argument
           nobody can settle. */
        expect(screen.getByText(/straight line, not a road route/)).toBeInTheDocument();
    });

    /* ── AND THE STATE EVERY ORDER IS IN TODAY. No pharmacy has coordinates,
     * so nothing is measured and the billing band is standing in. That must
     * read as a stand-in rather than as the courier's band, or the screen
     * repeats the original mistake in a new place. */
    it('says plainly when the distance has not been measured', async () => {
        renderAs(asLead, { zone: 1, payZone: null, payMiles: null, payBasis: null });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText('not measured')).toBeInTheDocument();
        expect(screen.getByText(/Paying the billing band \(Zone 1\)/)).toBeInTheDocument();
        /* It must NOT claim a pay zone it does not have. */
        expect(screen.queryByText(/Distance from the pickup pharmacy/)).toBeNull();
    });

    it('does not invent a band for a stop outside every zone', async () => {
        renderAs(asLead, { zone: null, payZone: null, payMiles: null, payBasis: null });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText(/Outside every zone, so there is no distance to band/)).toBeInTheDocument();
    });

    /* A server older than this build sends no pay fields at all. The screen
       must degrade to "not measured", never to zone 1. */
    it('treats a missing field as unmeasured, never as the bottom band', async () => {
        renderAs(asLead, { zone: 3 });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText('not measured')).toBeInTheDocument();
        expect(screen.getByText(/Paying the billing band \(Zone 3\)/)).toBeInTheDocument();
    });
});

/* ── DISPATCH RECORDING A DELIVERY SOMEBODY ELSE DROVE ────────────────────
 *
 * Asked for on 10 November as "a page that shows each driver's password, so
 * our dispatcher can log in as them and upload the backlog of proofs".
 * Passwords are bcrypt hashes and no such page can exist, but the thing
 * underneath it is ordinary and was already built: a lead may operate any
 * stop in the project, because a site manager covering a route is part of
 * that job. It simply had no link outside a courier's own run.
 *
 * THE REASON TO PREFER IT IS NOT SAFETY, IT IS THE RECORD. A delivery filed
 * here stays assigned to the courier -- their pay and their completion bonus
 * do not move -- while the custody event names whoever pressed the button.
 * A borrowed login makes both of those the same person and the proof then
 * says the driver filed it from their phone.
 */
describe('dispatch filing a proof on a courier’s behalf', () => {
    it('offers a lead a way into the stop screen', async () => {
        renderAs(asLead, { status: 'assigned' });
        await screen.findByRole('heading', { name: 'Order #4182' });

        const link = screen.getByRole('link', { name: /Record this delivery/ });
        expect(link).toHaveAttribute('href', '/projects/uh/orders/4182/stop');
    });

    it('says it is an amendment once the stop is already finished', async () => {
        /* The backlog has both shapes: stops never recorded at all, and
           stops recorded with no photograph attached. */
        renderAs(asLead, { status: 'delivered' });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('link', { name: /add or amend proof/ })).toBeInTheDocument();
    });

    /* ── AND NOT A SECOND ROUTE FOR THE COURIER, who reaches their own stop
     * from their run. Two links to one screen from one person's phone is the
     * duplication the courier frame exists to remove. */
    it('does not add it to the courier’s own view', async () => {
        renderAs(asCourier, { status: 'assigned' });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByRole('link', { name: /Record this delivery/ })).toBeNull();
        expect(screen.queryByRole('link', { name: /add or amend proof/ })).toBeNull();
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * SENDING A FINISHED STOP BACK OUT WITH SOMEBODY ELSE.
 *
 * The screen half of the 2 December 2026 lifecycle change. The link tested
 * above sends the SAME driver back to the stop; this sends it to a
 * different one, and before it existed the only way to say that was to
 * create a second order for the same delivery -- which is how one handover
 * became three rows in November.
 *
 * WHAT THESE PIN IS THE GATE AND THE SENTENCE, in that order. The button is
 * drawn off `allowed` from the server rather than off a copy of the rules
 * kept here, so the test that matters most is the one where `allowed` is
 * empty and nothing is offered: that is the case where this file drifting
 * from the transition table would put a button on screen that 409s.
 */
describe('dispatch sending a finished stop back out with another driver', () => {
    const allowsPool = { allowed: ['note', 'unassigned'] };

    it('offers it on a stop the server says may be pulled back', async () => {
        renderAs(asLead, { status: 'failed', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('button', { name: /Return to the pool/ })).toBeInTheDocument();
    });

    it('does not offer it when the server did not, whatever the status says', async () => {
        /* THE ONE THAT KEEPS THIS FILE HONEST. A delivered stop looks
           exactly like a pullable one from here; only `allowed` knows
           whether this reader may, and a button drawn without it is a
           button that fails on press. */
        renderAs(asLead, { status: 'delivered', allowed: ['note'] });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByRole('button', { name: /Return to the pool/ })).toBeNull();
    });

    it('IS offered on a stop nobody has finished, from 18 December 2026', async () => {
        /* This asserted the opposite: the board had the control for an
           assigned stop, so this page did not. Then the picked_up state --
           which the server has stamped itself since 3 November, on first
           contact -- was found to be refused everywhere, and this page is
           where a dispatcher arrives holding that question. `allowed` from
           the server decides; a filter here that disagreed with it is how
           a button 409s. The sentence changes with the state instead. */
        renderAs(asLead, { status: 'picked_up', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('button', { name: /Return to the pool/ })).toBeInTheDocument();
    });

    it('does not claim pay or billing is undone for a stop in progress', async () => {
        /* The warning that is true of a finished stop would be untrue
           here, which was the original reason for not offering it. The
           fix is the right sentence, not no button. */
        renderAs(asLead, { status: 'picked_up', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.queryByText(/is not paid for the trip/)).toBeNull();
        expect(screen.queryByText(/comes off the invoice/)).toBeNull();
        expect(screen.getByText(/Nobody is paid or billed for a stop in progress/)).toBeInTheDocument();
        /* And says the one physical thing that is true of picked_up. */
        expect(screen.getByText(/come back to the counter/)).toBeInTheDocument();
    });

    it('asks a lead for no reason on a stop in progress', async () => {
        /* The reason rule protects a driver's pay and an invoice line,
           and both attach to a finished stop. Holding a lead here would
           demand an essay for a driver going off shift. */
        renderAs(asLead, { status: 'picked_up', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.getByRole('button', { name: /Return it to the pool/ })).not.toBeDisabled();
    });

    it('says who loses the trip before anybody presses anything', async () => {
        /* The pay consequence was asked for deliberately and is the thing
           a dispatcher is least likely to expect, so it is on the screen
           rather than in an audit log read afterwards. */
        renderAs(asLead, { status: 'failed', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.getByText(/Ada Courier is not paid for the trip/)).toBeInTheDocument();
    });

    it('warns that a delivered stop comes off the invoice, and does not say so otherwise', async () => {
        renderAs(asLead, { status: 'delivered', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));
        expect(screen.getByText(/comes off the invoice/)).toBeInTheDocument();
    });

    it('will not send until a reason is typed', async () => {
        /* The server refuses an empty one with transition.reasonRequired.
           This is the same rule written twice on purpose: the server's copy
           is the one that counts, and this one answers before the trip. */
        renderAs(asLead, { status: 'failed', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        const send = screen.getByRole('button', { name: 'Return it to the pool' });
        expect(send).toBeDisabled();

        fireEvent.change(screen.getByRole('textbox', { name: /Why is it going back/ }), {
            target: { value: '   ' },
        });
        expect(send, 'whitespace is not a reason').toBeDisabled();

        fireEvent.change(screen.getByRole('textbox', { name: /Why is it going back/ }), {
            target: { value: 'Driver went off shift.' },
        });
        expect(send).toBeEnabled();
    });

    it('posts the event the transition table expects, with the reason on it', async () => {
        const mocked = renderAs(asLead, { status: 'failed', ...allowsPool }, {
            'POST /api/projects/uh/uh/orders/4182/events': { ok: true },
        });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));
        fireEvent.change(screen.getByRole('textbox', { name: /Why is it going back/ }), {
            target: { value: 'Reassigning to the southwest round.' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Return it to the pool' }));

        const key = 'POST /api/projects/uh/uh/orders/4182/events';
        await waitFor(() => { expect(mocked.bodies[key], 'nothing was posted').toBeTruthy(); });
        /* `unassigned` and not some screen-specific verb: the server has one
           transition table and this is a row in it. */
        expect(mocked.bodies[key]).toMatchObject({
            type: 'unassigned',
            reason: 'Reassigning to the southwest round.',
        });
    });

    it('keeps the stop on screen and says so when the server refuses', async () => {
        /* A failure that closed the panel would read as success and leave
           a dispatcher believing the stop was back in the pool. */
        const mocked = renderAs(asLead, { status: 'failed', ...allowsPool }, {
            'POST /api/projects/uh/uh/orders/4182/events': {
                status: 409,
                body: { error: 'Somebody has already taken this one.', code: 'transition.illegal' },
            },
        });
        expect(mocked).toBeTruthy();
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));
        fireEvent.change(screen.getByRole('textbox', { name: /Why is it going back/ }), {
            target: { value: 'Reassigning.' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Return it to the pool' }));

        expect(await screen.findByRole('alert')).toHaveTextContent(/already taken/);
        expect(screen.getByRole('button', { name: 'Return it to the pool' })).toBeInTheDocument();
    });

    it('is not offered to the courier at all', async () => {
        renderAs(asCourier, { status: 'failed', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByRole('button', { name: /Return to the pool/ })).toBeNull();
    });
});

/* ─────────────────────────────────────────────────────────────────────────
 * THE ROW HEADED "BILLING" HAS TO AGREE WITH THE BILL.
 *
 * A pharmacy can bill flat whatever the destination ZIP says: BC3 goes out
 * by FedEx, so its addresses identify a patient rather than name somewhere
 * a courier drives. The rule landed on the invoice first, and for a while
 * this page printed the ZIP's band under the heading "Zone (billing)" while
 * the charges table immediately below it -- priced by the function that
 * writes the invoice -- said Zone 1. This is the page somebody opens to
 * argue with a hospital about that exact figure.
 *
 * The server now answers it, so these tests are about the screen showing
 * the answer rather than working the rule out for itself.
 */
describe('a delivery that bills a flat band', () => {
    const flat = {
        zone: 3,
        billingZone: {
            zone: 1, flat: true, zipZone: 3,
            because: 'BC3 despatches by FedEx, so the patient address is identification.',
        },
    };

    it('shows the band it bills, not the band of its ZIP', async () => {
        renderAs(asLead, flat);
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText('Zone 1')).toBeInTheDocument();
        expect(screen.getByText('flat')).toBeInTheDocument();
    });

    it('says why, and names the ZIP band it is not billing', async () => {
        /* Swapping one number for another in silence is how somebody
           concludes the screen is broken and rings about it. */
        renderAs(asLead, flat);
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText(/despatches by FedEx/)).toBeInTheDocument();
        expect(screen.getByText(/This ZIP's own band is zone 3, which is not what it bills/)).toBeInTheDocument();
    });

    it('does not call an unzoned one out of area when it bills a flat band', async () => {
        /* The chip is a claim about the bill. A warning on a delivery that
           bills zone 1 with no mileage sends somebody chasing an
           authorisation that cannot move the figure. */
        renderAs(asLead, {
            zone: null,
            billingZone: { zone: 1, flat: true, zipZone: null, because: 'Carried by FedEx.' },
        });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByText('out of area')).toBeNull();
        expect(screen.queryByText('out of area, needs a distance')).toBeNull();
    });

    it('still warns on one that really is outside every zone', async () => {
        renderAs(asLead, {
            zone: null,
            billingZone: { zone: null, flat: false, zipZone: null, because: '' },
        });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText('out of area, needs a distance')).toBeInTheDocument();
    });

    it('falls back to the ZIP band when an older server sends no answer', async () => {
        /* Same figure that server would have shown. A screen that rendered
           "flat" off a missing field would be inventing a rule. */
        renderAs(asLead, { zone: 3, billingZone: undefined });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText('Zone 3')).toBeInTheDocument();
        expect(screen.queryByText('flat')).toBeNull();
    });

    it('quotes the billed band in the pay row, not one it is not charging', async () => {
        /* The pay row stands in with the BILLING band until a distance is
           measured, so it has to stand in with the one being billed. */
        renderAs(asLead, { ...flat, payZone: null, payMiles: null, payBasis: null });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByText(/Paying the billing band \(Zone 1\)/)).toBeInTheDocument();
        expect(screen.queryByText(/Paying the billing band \(Zone 3\)/)).toBeNull();
    });
});

describe('deleting a stop that should never have existed', () => {
    /* ── WHY THIS CONTROL IS ON THIS PAGE, 18 December 2026.
     *
     * DELETE /orders/:id has always accepted a delivered or failed order
     * -- it reports what went with it rather than refusing. The only
     * control for it was on a BOARD POOL CARD, and a delivered order is
     * not in the pool, so there was no way to reach it from any screen. A
     * driver who marked the wrong stop delivered left a row nobody could
     * remove.
     *
     * ADMIN ONLY, at the owner's direction on 18 December 2026. 694fad1
     * had widened this to dispatch on 7 November, when deleting reached
     * only a waiting row. Both limits went the same day -- the control is
     * on this page now, and the reason the server demands is finally
     * asked for -- so the button destroys a delivered stop from any screen
     * it is on. Dispatch keeps `unassigned`, which is the remedy that made
     * 7 November right and is still theirs.
     */
    const delivered = { status: 'delivered', allowed: ['note'] };

    it('offers an admin the control on a finished stop', async () => {
        renderAs(asAdmin, delivered);
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('button', { name: /delete/i })).toBeInTheDocument();
    });

    it('does NOT offer it to a lead, who the server refuses from 18 December', async () => {
        /* Drawing it for a lead would produce a 403 somebody has to
           interpret. Dispatch keeps `unassigned` -- the control above this
           one -- which is the answer to a mistake about which driver did
           what; deleting is for the row that should never have existed. */
        renderAs(asLead, delivered);
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
    });

    it('never offers it to a courier', async () => {
        renderAs(asCourier, delivered);
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
    });

    it('still offers a lead the pool, which is the answer almost every time', async () => {
        /* The two controls are deliberately different doors: this one is
           reversible, keeps the order and puts the stop back out with
           another driver. Narrowing delete must not have narrowed it. */
        renderAs(asLead, { status: 'delivered', allowed: ['unassigned'] });
        await screen.findByRole('heading', { name: 'Order #4182' });

        expect(screen.getByRole('button', { name: /Return to the pool/ })).toBeInTheDocument();
    });

    it('says what went with it, and does not leave the row on screen', async () => {
        /* The same sentence the board gives, from the same builder. Two
           screens describing a deletion differently is how somebody comes
           to believe the photographs survived on one of them. */
        renderAs(asAdmin, delivered, {
            /* The real shape: describeRemoval reads gone.was.reference, so a
               fixture shaped by guesswork lands in the catch and the test
               passes for the wrong reason. */
            'DELETE /api/projects/uh/uh/orders/4182': {
                id: 4182,
                /* Deliberately unreal. TDI1106M-07 was the shape that came to
                   mind and it matches three rows in backups/ -- this repo is
                   public, and a reference one hyphen off a real patient's is
                   not worth the resemblance. */
                was: { reference: 'ZZ-TEST-04', status: 'delivered' },
                onInvoices: ['IZY-UH-TEST-0001'],
                filesDeleted: 3,
                runsRemoved: 0,
            },
        });
        await screen.findByRole('heading', { name: 'Order #4182' });

        fireEvent.click(screen.getByRole('button', { name: /Delete order 4182/i }));
        /* It asks first, and the question names the status: deleting
           something already delivered is the case this control exists for
           and the one worth saying out loud. */
        expect(screen.getByText(/already delivered/)).toBeInTheDocument();
        /* AND IT ASKS WHY, because the server refuses a driven order
           without one. See DeleteOrder.test.tsx. */
        fireEvent.change(screen.getByRole('textbox', { name: /Why order 4182/i }), {
            target: { value: 'marked delivered by mistake, never left the counter' },
        });
        fireEvent.click(await screen.findByRole('button', { name: /Delete permanently/i }));

        const said = await screen.findByRole('status');
        expect(said.textContent).toMatch(/invoice/i);
        expect(said.textContent, 'the photographs are named too').toMatch(/3 photographs/);
        expect(screen.queryByRole('button', { name: /Delete order 4182/i })).toBeNull();
    });
});

describe('who has to say why a finished stop goes back', () => {
    /* At the owner's direction, 18 December 2026. The field stays for
     * everybody -- a sentence is still worth writing and the custody chain
     * reads better with one -- but it no longer stands between an owner and
     * their own board. The SERVER decides this; the screen only stops
     * demanding what the route would have accepted. */
    const allowsPool = { allowed: ['unassigned'] };

    it('still holds a lead until they explain it', async () => {
        /* What the question protects is not paperwork: undoing a recorded
           delivery takes the pay off the driver who recorded it. */
        renderAs(asLead, { status: 'delivered', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.getByRole('button', { name: /Return it to the pool/ })).toBeDisabled();
    });

    it('lets an administrator go with the box empty', async () => {
        renderAs(asAdmin, { status: 'delivered', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.getByRole('button', { name: /Return it to the pool/ })).not.toBeDisabled();
        /* Still offered, and marked as optional rather than removed. */
        expect(screen.getByText(/Why is it going back\? \(optional\)/)).toBeInTheDocument();
    });

    it('still warns an administrator what it costs the driver', async () => {
        /* The pay consequence is the thing least likely to be expected and
           is not what the reason box was protecting. Dropping the question
           must not drop the warning. */
        renderAs(asAdmin, { status: 'delivered', ...allowsPool });
        await screen.findByRole('heading', { name: 'Order #4182' });
        fireEvent.click(screen.getByRole('button', { name: /Return to the pool/ }));

        expect(screen.getByText(/is not paid for the trip/)).toBeInTheDocument();
        expect(screen.getByText(/comes off the invoice/)).toBeInTheDocument();
    });
});
