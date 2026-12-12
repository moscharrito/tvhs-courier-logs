/* The staff order screen and the detail page.

   Two things matter beyond rendering. The filters have to reach the server
   as a query, because filtering in the browser would only filter the page
   that was already fetched. And the detail page has to show the custody
   signatures rather than summarising them away, since that is the proof of
   delivery Scope 1.2.8 asks for. */

import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { Orders, slaLabel, searchKeyFor, type Sla } from './Orders';
import { OrderDetail } from './OrderDetail';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';

const projects = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'admin' }];
const session = { id: 9, username: 'dispatch', name: 'Dispatcher One', role: 'staff', route: null };

const sites = [
    { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy', type: 'pharmacy', addressLine: '', city: '', state: 'TX', zip: '78229', fullAddress: '', lat: null, lng: null, geocodeStatus: 'pending', releasesList: true, status: 'active', notes: '' },
];

const sla = (over: Partial<Sla> = {}): Sla => ({ state: 'open', minutesToDue: 45, onTime: null, measuredAt: null, measuredFrom: null, ...over });

const row = (over: Record<string, unknown> = {}) => ({
    id: 12, siteId: 7, externalRef: 'RX-1001', serviceType: 'stat', serviceDate: '2026-09-14',
    recipientName: 'Ines Vargas', address: '1100 Broadway St', city: 'San Antonio', zip: '78215',
    zone: 1, status: 'assigned', dueAt: '2026-09-14T19:00:00.000Z', assignedTo: 'sam.courier',
    sla: sla(), ...over,
});

const summary = {
    total: 2, byStatus: { assigned: 1, delivered: 1 }, overdue: 1,
    onTime: { met: 1, missed: 1, measured: 2, rate: 50 },
};

function renderOrders(routes: Record<string, unknown>, initial = '/projects/uh/orders') {
    /* The mock handle comes back as well as the render, so a test can ask
       what was actually sent -- which is the only way to prove a patient's
       name travelled in a body and not in a URL. */
    const mocked = mockFetch(routes);
    render(
        <MemoryRouter initialEntries={[initial]}>
            <AuthProvider>
                <Routes>
                    <Route path="/projects/:code/orders" element={<Orders />} />
                    <Route path="/projects/:code/orders/:orderId" element={<OrderDetail />} />
                </Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

/* The list is paged: it answers with the rows plus how many exist in total,
   so a short page announces itself instead of looking like the whole day. */
const page = (rows: unknown[], over: Record<string, unknown> = {}) => ({
    orders: rows, total: rows.length, returned: rows.length, nextCursor: null, ...over,
});

const baseRoutes = {
    'GET /api/session': session,
    'GET /api/me/projects': projects,
    'GET /api/projects/uh/uh/sites*': sites,
    'GET /api/projects/uh/uh/orders': page([row(), row({ id: 13, status: 'delivered', sla: sla({ state: 'overdue', minutesToDue: -22 }) })]),
    'GET /api/projects/uh/uh/orders/summary': summary,
};

/* The POST the name search uses, answering with one row and its own counts
   -- the counts ride with the page because the summary route is a GET and
   cannot be told the name. */
const withSearch = {
    ...baseRoutes,
    'POST /api/projects/uh/uh/orders/search': {
        orders: [row({ id: 21, recipientName: 'Dorothy Ashby' })],
        total: 1, returned: 1, nextCursor: null,
        summary: { ...summary, total: 1 },
    },
};

describe('slaLabel', () => {
    it('says how long is left, or how late it already is', () => {
        expect(slaLabel(sla({ state: 'open', minutesToDue: 45 }))).toEqual({ text: '45 min left', tone: 'muted' });
        expect(slaLabel(sla({ state: 'due_soon', minutesToDue: 12 }))).toEqual({ text: '12 min left', tone: 'warn' });
        expect(slaLabel(sla({ state: 'overdue', minutesToDue: -22 }))).toEqual({ text: '22 min late', tone: 'off' });
        expect(slaLabel(sla({ state: 'met', minutesToDue: 5 }))).toEqual({ text: 'on time', tone: 'ok' });
        expect(slaLabel(sla({ state: 'missed', minutesToDue: -7 }))).toEqual({ text: 'late by 7 min', tone: 'off' });
        expect(slaLabel(sla({ state: 'not_applicable' })).text).toBe('');
    });
});

describe('Orders', () => {
    it('lists orders with the time remaining first, and the counts above them', async () => {
        renderOrders(baseRoutes);
        expect(await screen.findByRole('heading', { name: 'Orders' })).toBeInTheDocument();
        expect(await screen.findByText('45 min left')).toBeInTheDocument();
        expect(screen.getByText('22 min late')).toBeInTheDocument();
        // Scope the counts to the summary line: bare numbers like "1" also
        // appear as zones in the table.
        const stats = document.querySelector('.izy-statline') as HTMLElement;
        expect(within(stats).getByText('2')).toBeInTheDocument();          // total
        expect(stats.textContent).toContain('2 orders');
        expect(within(stats).getByText(/overdue/)).toHaveTextContent('1 overdue');
        expect(within(stats).getByText('50%')).toBeInTheDocument();
        expect(within(stats).getByText(/1 of 2/)).toBeInTheDocument();
    });

    /* ─────────────────────────────────────────────────────────────────
       WHICH DAY, asked for on 11 December 2026.

       A search by recipient or address returns their whole history, and the
       Due column carries a time with no date on it. Four rows reading 1:02
       PM, 1:43 PM, 10:38 PM and 9:27 PM read as one chaotic afternoon
       rather than four deliveries on four different days.

       THE DATE IS PRINTED, NOT CONVERTED. serviceDate is already a
       YYYY-MM-DD contract day. Running it through the zone-aware formatter
       would parse it as midnight UTC and show the day before it in Chicago,
       which is the invoice bug dateFor's own comment records. So the test
       asserts the exact string, and a future conversion breaks it. */
    it('says which day each order is for', async () => {
        renderOrders({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': {
                orders: [
                    row({ id: 1980, serviceDate: '2026-12-08' }),
                    row({ id: 3016, serviceDate: '2026-12-09' }),
                ],
                summary,
            },
        });
        expect(await screen.findByRole('columnheader', { name: 'Date' })).toBeInTheDocument();
        expect(screen.getByText('2026-12-08')).toBeInTheDocument();
        expect(screen.getByText('2026-12-09')).toBeInTheDocument();
        /* The day before each, which is what a UTC parse would print. */
        expect(screen.queryByText('2026-12-07')).toBeNull();
    });

    it('sends a filter to the server rather than filtering the page it already has', async () => {
        const { calls } = mockFetch(baseRoutes);
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        fireEvent.change(await screen.findByLabelText('Status'), { target: { value: 'delivered' } });

        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('status=delivered'))).toBe(true);
        });
        // And the summary is refetched with the same filter, so the header
        // cannot disagree with the table.
        expect(calls.some((c) => c.includes('/uh/orders/summary?') && c.includes('status=delivered'))).toBe(true);
    });

    it('reads its filters back out of the URL, so a view can be shared', async () => {
        renderOrders(baseRoutes, '/projects/uh/orders?status=delivered&overdue=true&ref=RX-1001');
        await screen.findByRole('heading', { name: 'Orders' });
        expect((await screen.findByLabelText('Status')).getAttribute('value') ?? (screen.getByLabelText('Status') as HTMLSelectElement).value).toBe('delivered');
        expect((screen.getByLabelText('Reference') as HTMLInputElement).value).toBe('RX-1001');
        /* NAMED, not "the checkbox". There are two on this bar since
           18 November and getByRole('checkbox') throws on more than one --
           which is the test telling the truth about an ambiguous query
           rather than a thing to work around. */
        expect(screen.getByRole('checkbox', { name: /past due/ })).toBeChecked();
        expect(screen.getByRole('checkbox', { name: /no photo/ })).not.toBeChecked();
    });

    /* ── THE DELIVERIES WITH NOTHING TO SHOW FOR THEMSELVES ──────────────
     *
     * A courier whose upload will not go at the door may carry on rather
     * than stand there holding medication, so a delivered order can end up
     * with no picture behind it. Nothing listed those: the only thing that
     * found one was University Health asking for that proof of delivery.
     */
    it('asks the server for the deliveries with no proof photograph', async () => {
        const { calls } = mockFetch(baseRoutes);
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        fireEvent.click(screen.getByRole('checkbox', { name: /no photo/ }));

        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('noPhoto=true'))).toBe(true);
        });
        /* The summary goes with it, or the count above the table describes
           a different set of orders from the one underneath it. */
        expect(calls.some((c) => c.includes('/uh/orders/summary?') && c.includes('noPhoto=true'))).toBe(true);
    });

    it('names all three situations on the control, so an empty result is readable', async () => {
        /* The first question anybody asks of an empty result is which rows
           it was looking at. A pending order has no photograph because it
           has not happened yet, and that belongs on the control rather than
           in a note underneath it.

           WHAT THIS TEST CANNOT DO, written down so nobody trusts it to.
           The same label lost the space between its two halves in the real
           browser: Chrome read out "Proof of deliverydelivered, no photo",
           because the JSX transform drops a space at the start of a
           wrapped line. jsdom renders that space whether or not it is
           written, so EVERY form of this assertion passes against the
           broken markup -- textContent, innerText and the accessible name
           alike, all three checked on 18 November 2026. A guard that
           cannot fail is worse than none, because it gets read as one.

           So this asserts what jsdom can genuinely see, which is that the
           word is on the control. The spacing is held by a comment in
           Orders.tsx and by somebody having looked at the page. */
        renderOrders(baseRoutes);
        await screen.findByRole('heading', { name: 'Orders' });
        const box = screen.getByRole('checkbox', { name: /no photo/ });
        expect(box).toHaveAccessibleName(expect.stringContaining('delivered'));
        /* Both, since 18 November: a failed stop with no picture of the door
           is as unevidenced as a delivery with no signed form. */
        expect(box).toHaveAccessibleName(expect.stringContaining('failed'));
        /* And since 22 November the stops that never reached either ending.
           Reported from production as the filter catching nothing: a day's
           orders sat at assigned, long past due, and the control said it
           was only looking at deliveries. The label has to say otherwise or
           the next person reads an empty result as an all-clear. */
        expect(box).toHaveAccessibleName(expect.stringContaining('never finished'));
    });

    /* ── SEARCHING BY PATIENT NAME, WITHOUT PUTTING ONE IN THE URL ────────
     *
     * This screen refused the feature outright until 10 November, and the
     * test here asserted the refusal. Dispatch take calls from patients who
     * give a name and not a prescription number, so the filter was built --
     * but the reason for the refusal did not stop being true, so the name
     * goes in a POST body and never into the address bar.
     *
     * What follows is that fence, which is the part worth testing: the
     * other filters are in the URL by design and this one may never join
     * them. The server has the matching test (uh-orders-search.test.mjs),
     * where a ?recipientName= on the GET is ignored outright. */
    it('keeps a patient name out of the address bar', async () => {
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy Ashby' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            expect(mocked.calls.some((c) => c.startsWith('POST') && c.includes('/orders/search'))).toBe(true);
        });
        /* Not in the address bar, and not in any URL that was requested. */
        expect(window.location.search).not.toContain('Dorothy');
        for (const call of mocked.calls) expect(call).not.toContain('Dorothy');
    });

    it('sends the name in the body of the POST instead', async () => {
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            const sent = mocked.bodies['POST /api/projects/uh/uh/orders/search'] as { recipientName?: string };
            expect(sent?.recipientName).toBe('Dorothy');
        });
    });

    /* The export is a plain link carrying the query string, which is what
       lets it claim to be the list on screen. A name is deliberately not in
       that query string, so during a name search the link would hand
       somebody the whole day under the wrong label. */
    /* ── THE BOX AND THE LIVE SEARCH ARE TWO DIFFERENT THINGS ────────────
     *
     * Typing changes the box; pressing Find changes the search. Emptying the
     * box therefore does not stop the search -- and the first time that
     * happened on production it looked like the COURIER filter was broken: a
     * courier typed beside a forgotten name returns nothing, and nothing on
     * screen said a name was still in play. */
    it('says which name it is still matching', async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        expect(await screen.findByText(/also matching/)).toHaveTextContent('Dorothy');
    });

    it('warns when the box has been emptied but a name is still applied', async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));
        await screen.findByText(/also matching/);

        /* The box is cleared WITHOUT pressing Find, which is exactly what
           was done on production. */
        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: '' } });

        expect(await screen.findByText(/is still being matched/)).toBeInTheDocument();
        /* And the term stays visible, so the empty box cannot be read as
           "no name filter". */
        expect(screen.getByText(/also matching/)).toHaveTextContent('Dorothy');
    });

    it('says when a typed name has not been applied yet', async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Alice' } });
        expect(await screen.findByText(/Not applied yet/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Find' }));
        await waitFor(() => expect(screen.queryByText(/Not applied yet/)).toBeNull());
    });

    it('turns the export off while searching by name', async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });
        expect(screen.getByRole('link', { name: 'Export to Excel' })).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            expect(screen.queryByRole('link', { name: 'Export to Excel' })).toBeNull();
        });
        expect(screen.getByText(/Export is off while searching by name/)).toBeInTheDocument();
    });

    it('says so when nothing matches', async () => {
        renderOrders({ ...baseRoutes, 'GET /api/projects/uh/uh/orders': page([]) });
        expect(await screen.findByText('No orders match these filters.')).toBeInTheDocument();
    });

    it('counts one order as an order, not as "1 orders"', async () => {
        renderOrders({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([row()]),
            'GET /api/projects/uh/uh/orders/summary': { ...summary, total: 1, byStatus: { assigned: 1 } },
        });
        await screen.findByRole('heading', { name: 'Orders' });
        await waitFor(() => expect(document.querySelector('.izy-statline')?.textContent).toContain('1 order'));
        expect(document.querySelector('.izy-statline')?.textContent).not.toContain('1 orders');
    });

    /* THE FAILURE THIS REPLACES. The request asked for 200 rows and the
       screen warned only above 500, so a day of 875 deliveries showed 200 and
       said nothing at all. The client-side pager made it worse: it offered
       page numbers over the subset, which reads as the whole day. */
    it('says how much of the day it is actually showing', async () => {
        renderOrders({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([row()], { total: 875, nextCursor: 'abc' }),
            'GET /api/projects/uh/uh/orders/summary': { ...summary, total: 875 },
        });
        expect(await screen.findByText(/1 of 875 loaded/)).toBeInTheDocument();
        expect(screen.getByText(/874 more match these filters/)).toBeInTheDocument();
    });

    it('fetches the next page from the cursor rather than refetching the first', async () => {
        const { calls } = mockFetch({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([row()], { total: 2, nextCursor: 'CURSOR1' }),
        });
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        const more = await screen.findByRole('button', { name: /Load the next/ });
        fireEvent.click(more);
        await waitFor(() => expect(calls.some((c) => c.includes('cursor=CURSOR1'))).toBe(true));
    });

    it('says nothing about loading more when it already has everything', async () => {
        renderOrders(baseRoutes);
        await screen.findByRole('heading', { name: 'Orders' });
        expect(screen.queryByRole('button', { name: /Load the next/ })).toBeNull();
        expect(screen.queryByText(/loaded/)).toBeNull();
    });

    it('flags an out-of-area order in the list rather than leaving the zone blank', async () => {
        renderOrders({ ...baseRoutes, 'GET /api/projects/uh/uh/orders': page([row({ zone: null })]) });
        expect(await screen.findByText('out of area')).toBeInTheDocument();
    });

    it('shows a flat-billing counter at the band it bills, not its ZIP band', async () => {
        /* This is the column somebody reconciles an invoice against, so
           "out of area" here beside an invoice line reading Zone 1 is the
           column disagreeing with the bill it is being checked against. */
        renderOrders({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([row({
                zone: null,
                billingZone: { zone: 1, flat: true, zipZone: null, because: 'Carried by FedEx.' },
            })]),
        });

        expect(await screen.findByText('flat')).toBeInTheDocument();
        expect(screen.queryByText('out of area')).toBeNull();
    });
});

const detail = {
    ...row(),
    recipientPhone: '2105550190', addressLine: '1100 Broadway St', addressLine2: '', state: 'TX',
    deliveryNotes: 'Leave with front desk', signatureRequired: true, geocodeStatus: 'pending',
    receivedAt: '2026-09-14T17:00:00.000Z', pickupDueAt: '2026-09-14T18:40:00.000Z',
    pickupAt: '2026-09-14T17:40:00.000Z', arrivedAt: '2026-09-14T18:20:00.000Z',
    deliveredAt: '2026-09-14T18:25:00.000Z', returnedAt: null, assignedAt: '2026-09-14T17:10:00.000Z',
    pickedUpBy: 'Pharmacy Tech', receivedBy: 'Ines Vargas', failureReason: '', dailyListId: 3,
    status: 'delivered', sla: sla({ state: 'met', minutesToDue: 40, onTime: true, measuredFrom: 'arrived', measuredAt: '2026-09-14T18:20:00.000Z' }),
    packages: [{ id: 5, description: 'Cold pack', quantity: 2, signatureRequired: true, outcome: 'delivered' }],
    custody: [
        { id: 1, packageId: null, type: 'created', at: '2026-09-14T17:00:00.000Z', actor: 'admin', from: '', to: 'pending', signedName: '', signatureKey: '', reason: '', lat: null, lng: null, describes: 'The order entered the system.' },
        { id: 2, packageId: null, type: 'picked_up', at: '2026-09-14T17:40:00.000Z', actor: 'sam.courier', from: 'assigned', to: 'picked_up', signedName: 'Pharmacy Tech', signatureKey: '', reason: '', lat: 29.5, lng: -98.6, describes: 'Took custody.' },
        { id: 3, packageId: null, type: 'delivered', at: '2026-09-14T18:25:00.000Z', actor: 'sam.courier', from: 'picked_up', to: 'delivered', signedName: 'Ines Vargas', signatureKey: '', reason: '', lat: null, lng: null, describes: 'Handed over.' },
    ],
    pricing: {
        available: true, zone: 1, base: 12.5, statSurcharge: 22, afterHoursSurcharge: 0, dryRunFee: 0,
        outOfArea: { miles: 0, perMile: 1.95, amount: 0 }, total: 34.5, effectiveFrom: '2026-05-18',
        notes: [], afterHours: false, measuredAt: '2026-09-14T18:25:00.000Z', measuredFrom: 'delivered',
        provisional: false, currency: 'USD',
    },
    allowed: ['note'],
};

describe('OrderDetail', () => {
    const routes = { ...baseRoutes, 'GET /api/projects/uh/uh/orders/12': detail };

    it('shows both signatures the proof of delivery needs', async () => {
        renderOrders(routes, '/projects/uh/orders/12');
        await screen.findByRole('heading', { name: 'Order #12' });
        /* Folded since ticket 5.14: it is the longest thing on the page and
           the one read least often. One click, and the header says how many
           events are inside before you spend it. */
        const toggle = await screen.findByRole('button', { name: /Chain of custody/ });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(toggle);

        const custody = toggle.closest('.izy-card') as HTMLElement;
        // Sending personnel at pickup, receiving personnel at the door.
        expect(within(custody).getByText('Pharmacy Tech')).toBeInTheDocument();
        expect(within(custody).getByText('Ines Vargas')).toBeInTheDocument();
    });

    it('says the record cannot be edited, which is what makes it evidence', async () => {
        renderOrders(routes, '/projects/uh/orders/12');
        fireEvent.click(await screen.findByRole('button', { name: /Chain of custody/ }));
        expect(await screen.findByText(/cannot be edited or deleted/)).toBeInTheDocument();
    });

    it('says how many custody events there are without being opened', async () => {
        /* The point of folding: it must cost less information, not all of
           it. A folded panel reading only "Chain of custody" would make you
           open it to find out whether there is anything in it. */
        renderOrders(routes, '/projects/uh/orders/12');
        expect(await screen.findByRole('button', { name: /Chain of custody.*events, append-only/ })).toBeInTheDocument();
    });

    it('breaks the price down and says which instant it was measured at', async () => {
        renderOrders(routes, '/projects/uh/orders/12');
        const card = (await screen.findByRole('button', { name: /What it bills at/ })).closest('.izy-card') as HTMLElement;
        expect(within(card).getByText('Zone 1 delivery')).toBeInTheDocument();
        expect(within(card).getByText('$12.50')).toBeInTheDocument();
        expect(within(card).getByText('$22.00')).toBeInTheDocument();
        expect(within(card).getByText('$34.50')).toBeInTheDocument();
        expect(within(card).getByText(/measured at the delivered time/)).toBeInTheDocument();
    });

    it('marks a price that can still change as provisional', async () => {
        renderOrders({
            ...routes,
            'GET /api/projects/uh/uh/orders/12': { ...detail, status: 'assigned', pricing: { ...detail.pricing, provisional: true } },
        }, '/projects/uh/orders/12');
        const card = (await screen.findByRole('button', { name: /What it bills at/ })).closest('.izy-card') as HTMLElement;
        expect(within(card).getByText('provisional')).toBeInTheDocument();
    });

    it('explains that the deadline is measured at arrival', async () => {
        renderOrders(routes, '/projects/uh/orders/12');
        expect(await screen.findByText(/what the deadline is measured against/)).toBeInTheDocument();
        expect(screen.getByText('on time')).toBeInTheDocument();
    });

    it('shows the STAT pickup clock alongside the overall deadline', async () => {
        renderOrders(routes, '/projects/uh/orders/12');
        expect(await screen.findByText(/within an hour of pickup/)).toBeInTheDocument();
    });

    it('says an out-of-area order still needs a distance', async () => {
        renderOrders({
            ...routes,
            'GET /api/projects/uh/uh/orders/12': {
                ...detail, zone: null,
                pricing: { ...detail.pricing, zone: null, base: 0, total: 22, notes: ['Destination ZIP is outside the published zone list; billed per one-way loaded mile.'] },
            },
        }, '/projects/uh/orders/12');
        expect(await screen.findByText(/out of area, needs a distance/)).toBeInTheDocument();
        expect(screen.getByText(/outside the published zone list/)).toBeInTheDocument();
    });

    it('tells a courier plainly when the order is not theirs', async () => {
        renderOrders({
            ...routes,
            'GET /api/projects/uh/uh/orders/12': { status: 403, body: { error: 'That order is not assigned to you' } },
        }, '/projects/uh/orders/12');
        expect(await screen.findByRole('heading', { name: 'Order not available' })).toBeInTheDocument();
        expect(screen.getByText('That order is not assigned to you')).toBeInTheDocument();
    });
});

/* ───────────── THE WEEK'S PROOFS, FROM THE SCREEN DISPATCH ALREADY HAS
 *
 * University Health have had this bundle on their own portal since it was
 * built. When they ring about a week's proofs it is dispatch who answer, and
 * until 22 November 2026 the answer was to find an administrator -- for a
 * file the system already makes.
 *
 * It points at the PORTAL's route on purpose. A second bundler on the orders
 * router would be a second answer to "what proves this delivery", and that
 * pair has drifted apart once already: see the note at the top of
 * pod-photos.ts. The server scopes the one bundler to whoever asks.
 */
describe('exporting the proofs from the orders screen', () => {
    it('offers the bundle beside the spreadsheet', async () => {
        renderOrders(baseRoutes);
        await screen.findByRole('heading', { name: 'Orders' });
        expect(screen.getByRole('link', { name: 'Export with proof of delivery' })
            .getAttribute('href')).toContain('/uh/client/orders-with-pod.zip');
    });

    it('carries the range across, which is what the bundler anchors on', async () => {
        /* This screen took a single Service date until 22 November 2026 and
           had to hand the bundler `date`, its shorthand for both ends. It
           has From and To now, which is the route's own vocabulary, so they
           go straight across. `serviceDate` must not: the server honours it
           as a separate narrowing, and sending both would describe the
           bundle twice and disagree with itself if they ever differed. */
        renderOrders(baseRoutes, '/projects/uh/orders?from=2026-09-01&to=2026-09-14');
        await screen.findByRole('heading', { name: 'Orders' });
        const href = screen.getByRole('link', { name: 'Export with proof of delivery' })
            .getAttribute('href') ?? '';
        expect(href).toContain('from=2026-09-01');
        expect(href).toContain('to=2026-09-14');
        expect(href).not.toContain('serviceDate');
    });

    it('still understands a link that carries the old single day', async () => {
        /* A bookmark, or a link somebody pasted into a ticket. The server
           still applies ?serviceDate=, so dropping it from the screen would
           filter the list to a day the boxes did not show -- which reads as
           a broken filter rather than an old link. Both ends take it. */
        renderOrders(baseRoutes, '/projects/uh/orders?serviceDate=2026-09-14');
        await screen.findByRole('heading', { name: 'Orders' });
        expect((screen.getByLabelText('From') as HTMLInputElement).value).toBe('2026-09-14');
        expect((screen.getByLabelText('To') as HTMLInputElement).value).toBe('2026-09-14');

        const href = screen.getByRole('link', { name: 'Export with proof of delivery' })
            .getAttribute('href') ?? '';
        expect(href).toContain('from=2026-09-14');
        expect(href).toContain('to=2026-09-14');
    });

    it('passes on only the filters that route understands', async () => {
        /* The courier box, the one search box and the proof filter mean
           nothing to the bundler. Sending them would read as a narrower
           bundle than the one that arrives. */
        renderOrders(
            baseRoutes,
            '/projects/uh/orders?serviceDate=2026-09-14&status=delivered&assignedTo=ada&noPhoto=true',
        );
        await screen.findByRole('heading', { name: 'Orders' });
        const href = screen.getByRole('link', { name: 'Export with proof of delivery' })
            .getAttribute('href') ?? '';
        expect(href).toContain('status=delivered');
        expect(href).not.toContain('assignedTo');
        expect(href).not.toContain('noPhoto');
    });

    it('goes away while somebody is searching by name, like the other export', async () => {
        /* Same fence, same reason: a name is deliberately not in the query
           string, so neither export can claim to be what is on screen. */
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });
        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Dorothy Ashby' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            expect(screen.queryByRole('link', { name: 'Export with proof of delivery' })).toBeNull();
        });
        expect(mocked).toBeTruthy();
    });
});

/* ─────────────── A RANGE ON THE ORDERS SCREEN, NOT A DAY
 *
 * Asked for on 22 November 2026. One "Service date" box answers "what
 * happened on the second" and cannot answer "what have we not evidenced
 * this month" -- which is the question the two exports beside it exist
 * for. The server has taken from/to on this endpoint all along; only the
 * screen was missing them.
 */
describe('filtering the orders screen by a range', () => {
    it('opens on today at both ends, like every other date filter', async () => {
        /* todayRange in lib/when.ts, which is the rule the whole system
           follows since this morning. Asserted as "the same date in both"
           rather than against a literal, so the test does not expire. */
        renderOrders(baseRoutes);
        await screen.findByRole('heading', { name: 'Orders' });
        const from = (screen.getByLabelText('From') as HTMLInputElement).value;
        const to = (screen.getByLabelText('To') as HTMLInputElement).value;
        expect(from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(to).toBe(from);
    });

    it('asks the server for the range, under the names it reads', async () => {
        const { calls } = mockFetch(baseRoutes);
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders?from=2026-09-01&to=2026-09-30']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?')
                && c.includes('from=2026-09-01') && c.includes('to=2026-09-30'))).toBe(true);
        });
        /* The count above the table has to describe the same rows as the
           table, so the summary takes the range too. */
        expect(calls.some((c) => c.includes('/uh/orders/summary?')
            && c.includes('from=2026-09-01'))).toBe(true);
    });

    it('puts a changed date in the URL, so the view can be sent to somebody', async () => {
        renderOrders(baseRoutes);
        await screen.findByRole('heading', { name: 'Orders' });
        fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-09-01' } });
        await waitFor(() => {
            expect((screen.getByLabelText('From') as HTMLInputElement).value).toBe('2026-09-01');
        });
        /* And the Excel export follows the boxes rather than the default,
           because it is a plain link carrying the same query string. */
        expect(screen.getByRole('link', { name: 'Export to Excel' }).getAttribute('href'))
            .toContain('from=2026-09-01');
    });
});

/* ───────────── ONE DROPDOWN ASKING TWO DIFFERENT QUESTIONS ──────────────
 *
 * Added 2 December 2026. The Service box gained Fridge items and
 * Controlled items beside the three service levels, because dispatch were
 * answering "which fridge items came back" and "which controlled items
 * were not delivered" by exporting a day and reading it by eye.
 *
 * WHAT THESE PIN IS THAT THE BOX IS ONE CONTROL AND NOT ONE PARAMETER.
 * A service level is one value on the order; Fridge and Controlled are two
 * independent booleans a STAT delivery can also carry. They travel as
 * separate query parameters, and the pair of tests about switching between
 * them is the whole reason this is worth testing at all: a stale
 * serviceType left behind a handling would filter on both while the
 * dropdown showed one, which is a screen lying about what it is listing.
 */
describe('the Service box, which also asks what the package is', () => {
    const openOrders = async (initial?: string) => {
        const mocked = mockFetch(baseRoutes);
        render(
            <MemoryRouter initialEntries={[initial ?? '/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        return mocked;
    };

    const service = () => screen.getByLabelText('Service') as HTMLSelectElement;

    it('offers the two handling flags alongside the service levels', async () => {
        await openOrders();
        for (const name of ['scheduled', 'STAT', 'ad hoc', 'Fridge items', 'Controlled items']) {
            expect(screen.getByRole('option', { name }), name).toBeInTheDocument();
        }
    });

    it('asks the server for fridge items, as handling and not as a service level', async () => {
        /* `handling=` and NOT `serviceType=refrigerated`. The service level
           is one column with three legal values; sending a flag as one
           would be a filter the server drops on the floor, which comes
           back as the unfiltered day and reads as "they are all fridge
           items". */
        const { calls } = await openOrders();
        fireEvent.change(service(), { target: { value: 'handling:refrigerated' } });

        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('handling=refrigerated'))).toBe(true);
        });
        expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('serviceType='))).toBe(false);
        /* And the header counts the same set, or it is describing rows
           that are not in the table. */
        expect(calls.some((c) => c.includes('/uh/orders/summary?') && c.includes('handling=refrigerated'))).toBe(true);
    });

    it('asks for controlled items the same way', async () => {
        const { calls } = await openOrders();
        fireEvent.change(service(), { target: { value: 'handling:controlled' } });
        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('handling=controlled'))).toBe(true);
        });
    });

    it('still sends a service level as a service level', async () => {
        const { calls } = await openOrders();
        fireEvent.change(service(), { target: { value: 'stat' } });
        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('serviceType=stat'))).toBe(true);
        });
        expect(calls.some((c) => c.includes('handling='))).toBe(false);
    });

    it('drops the service level when a handling flag is picked', async () => {
        /* THE ONE THAT MATTERS. Two parameters behind one box: whichever is
           not chosen has to go, or the list narrows to the intersection
           while the box shows one of the two. */
        const { calls } = await openOrders('/projects/uh/orders?serviceType=stat');
        fireEvent.change(service(), { target: { value: 'handling:controlled' } });

        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('handling=controlled'))).toBe(true);
        });
        const latest = calls.filter((c) => c.includes('/uh/orders?')).pop() ?? '';
        expect(latest, 'the service level was left behind').not.toContain('serviceType=');
    });

    it('drops the handling flag when a service level is picked', async () => {
        const { calls } = await openOrders('/projects/uh/orders?handling=refrigerated');
        fireEvent.change(service(), { target: { value: 'adhoc' } });

        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('serviceType=adhoc'))).toBe(true);
        });
        const latest = calls.filter((c) => c.includes('/uh/orders?')).pop() ?? '';
        expect(latest, 'the handling flag was left behind').not.toContain('handling=');
    });

    it('reads a handling flag back out of the URL, so the view can be shared', async () => {
        await openOrders('/projects/uh/orders?handling=controlled');
        expect(service().value).toBe('handling:controlled');
    });

    it('clears back to any', async () => {
        const { calls } = await openOrders('/projects/uh/orders?handling=controlled');
        fireEvent.change(service(), { target: { value: '' } });
        await waitFor(() => {
            const latest = calls.filter((c) => c.includes('/uh/orders')).pop() ?? '';
            expect(latest).not.toContain('handling=');
        });
    });

    it('carries the filter into both exports, so a file matches the list it came from', async () => {
        /* The proof bundle is the one that could silently widen: it takes a
           named handful of this screen's parameters and ignores the rest,
           so a parameter added here and not there is a zip of the whole
           day under a heading that says fridge items. */
        await openOrders('/projects/uh/orders?handling=refrigerated');
        expect(screen.getByRole('link', { name: 'Export to Excel' }).getAttribute('href'))
            .toContain('handling=refrigerated');
        expect(screen.getByRole('link', { name: 'Export with proof of delivery' }).getAttribute('href'))
            .toContain('handling=refrigerated');
    });

    it('says on the row what the package is, so a filtered table can be checked', async () => {
        /* A list of fridge items with nothing on it saying which rows are
           fridge items is a filter nobody can verify from the screen. */
        mockFetch({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([
                row({ id: 31, handlingFlags: ['Fridge', 'Controlled'] }),
            ]),
        });
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        const cell = (await screen.findByText('Fridge')).closest('td');
        expect(cell).not.toBeNull();
        expect(within(cell as HTMLElement).getByText('Controlled')).toBeInTheDocument();
    });

    it('renders a row from a server that sends no flags at all', async () => {
        /* handlingFlags is optional on the row: the screen deploys before
           the server on a bad day, and a map over undefined is a blank
           page rather than a missing pill. */
        mockFetch({ ...baseRoutes, 'GET /api/projects/uh/uh/orders': page([row({ id: 32 })]) });
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        expect(await screen.findByText('#32')).toBeInTheDocument();
    });
});

/* ───────────── THE DELIVERIES OUTSIDE EVERY PRICED ZONE ────────────────
 *
 * Asked for on 3 December 2026. Addendum 2 clause 9 makes an unzoned
 * delivery one that needs prior University Health authorisation before it
 * can be billed, so "which ones are they" is a question with money behind
 * it, and the screen could not ask it.
 *
 * IT REUSES `zone=out_of_area`, which the board has always sent and the
 * server has always read as `o.zone IS NULL`. The test that guards that
 * is the last one here: with the box off this screen's request must be
 * the request it made before the box existed, because a filter that
 * leaves an empty parameter behind is one the server has to decide to
 * ignore.
 */
describe('the Out of zone box', () => {
    const openOrders = async (initial?: string) => {
        const mocked = mockFetch(baseRoutes);
        render(
            <MemoryRouter initialEntries={[initial ?? '/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        return mocked;
    };

    const box = () => screen.getByLabelText(/Out of zone/);
    const listCalls = (calls: string[]) => calls.filter((c) => c.includes('/uh/orders?') || c.endsWith('/uh/orders'));

    it('asks the server for the unzoned deliveries when it is ticked', async () => {
        const { calls } = await openOrders();
        fireEvent.click(box());
        await waitFor(() => {
            expect(calls.some((c) => c.includes('/uh/orders?') && c.includes('zone=out_of_area'))).toBe(true);
        });
        /* The header has to count the same set, or it is describing rows
           that are not in the table. */
        expect(calls.some((c) => c.includes('/uh/orders/summary?') && c.includes('zone=out_of_area'))).toBe(true);
    });

    it('sends no zone parameter at all when it is unticked again', async () => {
        /* Not `zone=`. An empty parameter is a filter the server has to
           decide to ignore, and a request carrying one is not the request
           this screen made before the box existed. */
        const { calls } = await openOrders('/projects/uh/orders?zone=out_of_area');
        fireEvent.click(box());
        await waitFor(() => {
            const latest = listCalls(calls).pop() ?? '';
            expect(latest).not.toContain('zone');
        });
    });

    it('is ticked when the URL says so, so the view can be shared', async () => {
        await openOrders('/projects/uh/orders?zone=out_of_area');
        expect((box() as HTMLInputElement).checked).toBe(true);
    });

    it('is cleared by Clear, along with everything else', async () => {
        const { calls } = await openOrders('/projects/uh/orders?zone=out_of_area&status=failed');
        fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
        await waitFor(() => expect((box() as HTMLInputElement).checked).toBe(false));
        const latest = listCalls(calls).pop() ?? '';
        expect(latest).not.toContain('zone');
        expect(latest).not.toContain('status');
    });

    it('carries the filter into both exports, so a file matches the list it came from', async () => {
        /* The proof bundle is the one that could silently widen: it takes
           a named handful of this screen's parameters and ignores the
           rest, so a zip of the whole day arrives under a heading that
           says thirty-nine deliveries. */
        await openOrders('/projects/uh/orders?zone=out_of_area');
        expect(screen.getByRole('link', { name: 'Export to Excel' }).getAttribute('href'))
            .toContain('zone=out_of_area');
        expect(screen.getByRole('link', { name: 'Export with proof of delivery' }).getAttribute('href'))
            .toContain('zone=out_of_area');
    });

    it('narrows rather than replaces what is already filtered', async () => {
        /* A pharmacy and the box together is "which of this counter's
           deliveries are out of area", which is the question somebody
           reconciling one pharmacy's authorisations actually has. */
        const { calls } = await openOrders('/projects/uh/orders?siteId=7');
        fireEvent.click(box());
        await waitFor(() => {
            const latest = listCalls(calls).pop() ?? '';
            expect(latest).toContain('zone=out_of_area');
            expect(latest, 'the pharmacy was dropped').toContain('siteId=7');
        });
    });

    it('prints how far outside the zones each one is, to one decimal', async () => {
        /* With the box on every row is unzoned, so the distance is the one
           thing left that tells them apart -- and it is what clause 9
           prices. */
        mockFetch({
            ...baseRoutes,
            /* THE SUMMARY WILDCARD GOES FIRST. mockFetch takes the first
               key that matches, and `.../orders*` matches
               `.../orders/summary?...` too -- which hands the header a
               page of rows and renders nothing at all. */
            'GET /api/projects/uh/uh/orders/summary*': summary,
            'GET /api/projects/uh/uh/orders*': page([
                row({ id: 41, zone: null, outOfAreaMiles: 14.23 }),
                row({ id: 42, zone: null, outOfAreaMiles: null }),
            ]),
        });
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders?zone=out_of_area']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        const table = await screen.findByRole('table');
        expect(within(table).getByText('Out of zone · 14.2 mi')).toBeInTheDocument();
        /* THE ONE WITH NO DISTANCE says so by saying nothing, rather than
           printing a zero. A nought here would read as a stop next door
           and it is the state that blocks the invoice line. */
        expect(within(table).getByText('Out of zone')).toBeInTheDocument();
    });

    it('leaves the Zone column alone when the box is off', async () => {
        mockFetch({
            ...baseRoutes,
            'GET /api/projects/uh/uh/orders': page([row({ id: 43, zone: null, outOfAreaMiles: 14.23 })]),
        });
        render(
            <MemoryRouter initialEntries={['/projects/uh/orders']}>
                <AuthProvider>
                    <Routes><Route path="/projects/:code/orders" element={<Orders />} /></Routes>
                </AuthProvider>
            </MemoryRouter>,
        );
        await screen.findByRole('heading', { name: 'Orders' });
        /* SCOPED TO THE TABLE, because the checkbox's own label says
           "Out of zone" and is on screen whether or not it is ticked. An
           unscoped query here passes for the wrong reason. */
        const table = await screen.findByRole('table');
        expect(within(table).getByText('out of area')).toBeInTheDocument();
        expect(within(table).queryByText(/Out of zone/)).toBeNull();
    });

    it('asks for exactly what it asked for before the box existed', async () => {
        /* THE REGRESSION THAT MATTERS. This screen is polled and its query
           string is what every other filter rides on; a box that leaves a
           trace when it is off changes the request for everybody who never
           touches it. */
        const { calls } = await openOrders();
        const first = listCalls(calls)[0] ?? '';
        expect(first).not.toContain('zone');
    });
});

/* ───────────────────────────── THE SAME BOX, TAKING A TELEPHONE NUMBER */

/**
 * One box for a name or a number, and which one it decided on.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE PART THAT CAN GO WRONG QUIETLY.
 *
 * The screen decides, from what was typed, whether the term is a patient's
 * name or their telephone number, and sends it under one key or the other.
 * Pick wrong and nothing breaks: the request succeeds, the table is empty,
 * and the dispatcher -- with the patient still on the line -- concludes we
 * have no delivery for them.
 *
 * So the decision is asserted directly, and then the fence around it: a
 * number is no more allowed in the address bar than a name is.
 */
describe('finding a delivery by the number a caller is ringing from', () => {
    it('reads letters as a name and digits as a number', () => {
        for (const name of ['Dorothy', "O'Brien", 'Mary Lou Williams', 'Jean-Luc', 'Ines Vargas']) {
            expect(searchKeyFor(name), name).toBe('recipientName');
        }
        /* Every way a dispatcher might copy what the phone showed them. */
        for (const number of ['2105550147', '210-555-0147', '(210) 555-0147', '+1 210 555 0147', '0147']) {
            expect(searchKeyFor(number), number).toBe('recipientPhone');
        }
    });

    it('sends a number under recipientPhone, not as a name', async () => {
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: '(210) 555-0147' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            const sent = mocked.bodies['POST /api/projects/uh/uh/orders/search'] as {
                recipientPhone?: string; recipientName?: string;
            };
            expect(sent?.recipientPhone).toBe('(210) 555-0147');
            /* NEVER BOTH. The server ANDs its filters, so a term sent as a
               name as well would ask for a patient whose name is their
               telephone number and answer with nothing, every time. */
            expect(sent?.recipientName).toBeUndefined();
        });
    });

    it('keeps a telephone number out of the address bar too', async () => {
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: '2105550147' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        await waitFor(() => {
            expect(mocked.calls.some((c) => c.startsWith('POST') && c.includes('/orders/search'))).toBe(true);
        });
        /* A number identifies a patient as surely as a name does, and a URL
           reaches browser history, proxies and every log on the way. */
        expect(window.location.search).not.toContain('2105550147');
        for (const call of mocked.calls) expect(call).not.toContain('5550147');
    });

    it('says which of the two it took the term as', async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: '2105550147' } });
        fireEvent.click(screen.getByRole('button', { name: 'Find' }));

        /* A dispatcher who gets nothing back has to be able to see that
           their digits were read as a number and not as a name. */
        expect(await screen.findByText(/also matching the number/)).toHaveTextContent('2105550147');
    });

    it('refuses too few digits rather than asking with them', async () => {
        const mocked = renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: '55' } });
        expect(await screen.findByText(/That is 2 digits/)).toBeInTheDocument();

        const find = screen.getByRole('button', { name: 'Find' });
        expect(find).toBeDisabled();
        fireEvent.click(find);

        /* AND NOTHING WAS ASKED. The server answers a short number with an
           empty list, which is safe but reads as "no such patient" -- and
           the dispatcher retypes the same two digits. */
        await waitFor(() => {
            expect(mocked.calls.some((c) => c.includes('/orders/search'))).toBe(false);
        });
    });

    it("does not count a name's letters against it", async () => {
        renderOrders(withSearch);
        await screen.findByRole('heading', { name: 'Orders' });

        /* Short, and not a number. The digit floor applies to numbers only;
           a two-letter name is a search somebody may legitimately run. */
        fireEvent.change(screen.getByLabelText('Recipient name or phone'), { target: { value: 'Li' } });
        /* Scoped to the refusal's own wording. A bare /digits/ matches the
           standing note under the box, which explains the rule and is on
           screen the whole time -- so it passed while asserting nothing. */
        expect(screen.queryByText(/That is \d+ digits?/)).toBeNull();
        expect(screen.getByRole('button', { name: 'Find' })).toBeEnabled();
    });
});
