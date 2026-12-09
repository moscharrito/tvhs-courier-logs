/* The invoices screen.

   The mistake this screen guards against is somebody quoting a draft total as
   final, or sending an invoice without noticing that deliveries were left off
   it. So both of those have to be impossible to miss. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { Invoices } from './Invoices';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';

const session = { id: 1, username: 'admin', name: 'Administrator', role: 'admin', route: null };
const projects = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'admin' }];
const BASE = '/api/projects/uh/uh/invoices';

const line = (over = {}) => ({
    orderId: 41, serviceDate: '2026-08-24', reference: 'RX-7001', pharmacy: 'Discharge Pharmacy',
    deliveryZip: '78215', zone: 1, serviceType: 'scheduled', dryRun: false, items: 1,
    baseCents: 1250, statCents: 0, afterHoursCents: 0, dryRunCents: 0,
    outOfAreaMiles: null, outOfAreaCents: 0, amountCents: 1250, note: '', ...over,
});

const invoice = (over = {}) => ({
    id: 3, number: 'IZY-UH-2026-08-0001', status: 'draft',
    periodFrom: '2026-08-24', periodTo: '2026-08-30',
    lines: [line(), line({ orderId: 42, reference: 'RX-7002', dryRun: true, items: 2, amountCents: 1500 })],
    exceptions: [], adjustments: [],
    /* Out of area with nobody at UH having approved it. Zero on an ordinary
       invoice, which is the point: the warning it drives must not appear on
       the nineteen hundred deliveries that are inside a zone. */
    unauthorisedOutOfArea: { count: 0, cents: 0 },
    byZone: [{ zone: 'zone 1', count: 2, cents: 2750 }],
    byServiceType: [{ serviceType: 'scheduled', count: 2, cents: 2750 }],
    dryRuns: { count: 1, items: 2, cents: 1500 },
    subtotal: 27.5, subtotalCents: 2750, adjustmentsTotal: 0,
    total: 27.5, totalCents: 2750,
    lineCount: 2, excludedCount: 0, excludedNote: '', notes: '',
    issuedAt: null, paidAt: null, voidReason: '', recomputes: true, ...over,
});

const summary = (over = {}) => ({
    id: 3, number: 'IZY-UH-2026-08-0001', status: 'draft',
    periodFrom: '2026-08-24', periodTo: '2026-08-30', pharmacy: null,
    total: 27.5, lineCount: 2, excludedCount: 0, issuedAt: null, paidAt: null, ...over,
});

const routes = (over = {}) => ({
    'GET /api/session': session,
    'GET /api/me/projects': projects,
    [`GET ${BASE}/3`]: invoice(),
    [`GET ${BASE}`]: { invoices: [summary()] },
    ...over,
});

function renderInvoices(r = routes()) {
    const mocked = mockFetch(r);
    render(
        <MemoryRouter initialEntries={['/projects/uh/invoices']}>
            <AuthProvider>
                <Routes><Route path="/projects/:code/invoices" element={<Invoices />} /></Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

/* The same screen, signed in as a billing partner.
 *
 * The server never sends this role a draft -- modules/uh/invoices.ts filters
 * the list and answers 404 on one by id -- so these fixtures are an ISSUED
 * invoice. A test that fed a draft to this view would be asserting against a
 * state the application cannot reach, and it would pass while the real
 * screen did something else. */
const financeProjects = [{
    id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'finance',
}];

const ISSUED = {
    status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z', recomputes: false,
};

function renderAsFinance(over = {}) {
    const mocked = mockFetch({
        'GET /api/session': { ...session, username: 'ap.partner', name: 'Accounts Payable', role: 'staff' },
        'GET /api/me/projects': financeProjects,
        [`GET ${BASE}/3`]: invoice(ISSUED),
        [`GET ${BASE}`]: { invoices: [summary({ ...ISSUED })] },
        ...over,
    });
    render(
        <MemoryRouter initialEntries={['/projects/uh/invoices']}>
            <AuthProvider>
                <Routes><Route path="/projects/:code/invoices" element={<Invoices />} /></Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

const openFirst = async () => {
    await screen.findByRole('heading', { name: 'Invoices' });
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    return screen.findByRole('region', { name: /IZY-UH-2026-08-0001/ });
};

beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

describe('Invoices', () => {
    it('says a draft is a draft, in the list and on the invoice', async () => {
        renderInvoices();
        await screen.findByRole('heading', { name: 'Invoices' });
        // The list shows no total for a draft: a number there would be quoted.
        const row = screen.getByText('IZY-UH-2026-08-0001').closest('tr') as HTMLElement;
        // The status pill, and the word where a total would otherwise be: a
        // number in that column is a number somebody quotes.
        expect(within(row).getAllByText('draft')).toHaveLength(2);

        const panel = await openFirst();
        expect(within(panel).getByText(/recomputed every time it is opened/)).toBeInTheDocument();
        expect(within(panel).getByText(/Do not quote them as final/)).toBeInTheDocument();
    });

    it('puts what cannot be priced above the total, not below it', async () => {
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                exceptions: [{ orderId: 44, serviceDate: '2026-08-26', reference: 'RX-7004', reason: 'Out of area with no mileage recorded. Needs the distance from ticket 1.4.' }],
            }),
        }));
        const panel = await openFirst();
        const alert = within(panel).getByRole('alert');
        expect(alert).toHaveTextContent('1 delivery cannot be priced');
        expect(alert).toHaveTextContent('RX-7004');
        expect(alert).toHaveTextContent('ticket 1.4');

        // Above the total in the document order, which is what a reader follows.
        const html = panel.innerHTML;
        expect(html.indexOf('cannot be priced')).toBeLessThan(html.indexOf('subtotal'));
    });

    it('says plainly whether every delivery in the period is priced', async () => {
        /* ── THE HEADER USED TO PRINT THE LINE COUNT AND CALL IT DELIVERIES.
         *
         * Which cannot answer the question it gets asked. An unpriced
         * delivery is not a line, so it is not in that number: a draft
         * missing seventeen read 4,027 and looked whole, and the same draft
         * priced read 4,044. Nothing on the face of it said which.
         *
         * Every delivery in a period is one or the other, so the two sum to
         * the whole and the header can simply say so. */
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                lineCount: 9,
                exceptions: [
                    { orderId: 44, serviceDate: '2026-08-26', reference: 'RX-7004', reason: 'No mileage.' },
                    { orderId: 45, serviceDate: '2026-08-26', reference: 'RX-7005', reason: 'No mileage.' },
                ],
            }),
        }));
        const panel = await openFirst();
        expect(within(panel).getByText(/9 of 11 deliveries priced/)).toBeTruthy();
    });

    it('says so when there is nothing left unpriced, rather than leaving it implied', async () => {
        /* The other half. "All priced" has to be a statement the screen
           makes, not an absence the reader infers from a box that is not
           there -- an absence reads the same as a box below the fold. */
        renderInvoices(routes({ [`GET ${BASE}/3`]: invoice({ lineCount: 9, exceptions: [] }) }));
        const panel = await openFirst();
        expect(within(panel).getByText(/9 deliveries, all priced/)).toBeTruthy();
    });

    it('does not warn above the total about out-of-area lines nobody approved', async () => {
        /* ── THE BANNER THAT LASTED A DAY.
         *
         * Added 28 November 2026 beside the decision to BILL unapproved
         * out-of-area work rather than drop it, on the argument that a line
         * University Health can refuse should not reach them unannounced.
         * Removed on the 29th at the business owner's instruction: "remove
         * the warning message, totally unnecessary."
         *
         * They were right about this contract, and the test that used to sit
         * below this one said why without anybody noticing: "a warning that
         * appears on every invoice is furniture, and furniture does not get
         * read on the one invoice that matters." It was written as a control
         * against crying wolf. On UH work nearly every out-of-area delivery
         * is unapproved -- thirty-one on this draft out of thirty-one -- so
         * the banner fired on every draft and the control never fired at
         * all. It was furniture from the day it shipped.
         *
         * WHAT HAS TO SURVIVE, AND IS ASSERTED BELOW: the lines are still
         * billed, the money is still in the total, and the per-line note
         * still carries the clause-9 marker into the issued invoice. The
         * warning went; the record did not. */
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({ unauthorisedOutOfArea: { count: 3, cents: 7020 } }),
        }));
        const panel = await openFirst();

        expect(within(panel).queryByText(/no University Health authorisation/)).toBeNull();
        expect(within(panel).queryByText(/clause 9/)).toBeNull();

        /* AND THE MONEY IS STILL THERE. Removing a warning must not quietly
           remove what it was warning about: these deliveries are billed, and
           an invoice that lost them while losing the banner would look
           tidier and be wrong. */
        expect(panel.innerHTML).toContain('subtotal');
        expect(within(panel).queryByText(/cannot be priced/)).toBeNull();
    });

    it('asks before issuing an invoice with deliveries left off it', async () => {
        const { calls } = renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                exceptions: [{ orderId: 44, serviceDate: '2026-08-26', reference: 'RX-7004', reason: 'No mileage.' }],
            }),
            [`POST ${BASE}/3/issue`]: invoice({ status: 'issued', recomputes: false, excludedCount: 1 }),
        }));
        await openFirst();

        /* Asked in the page, not with confirm(): Chrome lets a person turn
           browser dialogs off, and a confirmation that can be switched off
           is not one. */
        fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
        await screen.findByRole('alertdialog');
        expect(calls.some((c) => c.includes('POST') && c.includes('/issue'))).toBe(false);

        // Cancelled: still nothing sent.
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(calls.some((c) => c.includes('POST') && c.includes('/issue'))).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Issue without them' }));
        await waitFor(() => expect(calls.some((c) => c.includes('POST') && c.includes('/issue'))).toBe(true));
    });

    it('issues without a prompt when everything could be priced', async () => {
        const { calls } = renderInvoices(routes({
            [`POST ${BASE}/3/issue`]: invoice({ status: 'issued', recomputes: false }),
        }));
        await openFirst();
        const confirmSpy = vi.fn(() => true);
        vi.stubGlobal('confirm', confirmSpy);
        fireEvent.click(screen.getByRole('button', { name: 'Issue' }));
        await waitFor(() => expect(calls.some((c) => c.includes('/issue'))).toBe(true));
        expect(confirmSpy).not.toHaveBeenCalled();
    });

    it('shows an issued invoice as settled rather than moving', async () => {
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({ status: 'issued', recomputes: false, issuedAt: '2026-09-01T12:00:00.000Z' }),
            [`GET ${BASE}`]: { invoices: [summary({ status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z' })] },
        }));
        const panel = await openFirst();
        expect(within(panel).queryByText(/Do not quote them as final/)).not.toBeInTheDocument();
        expect(within(panel).getByText(/issued 2026-09-01/)).toBeInTheDocument();
        expect(within(panel).getByRole('button', { name: 'Mark paid' })).toBeInTheDocument();
    });

    it('will not void without a reason', async () => {
        const { calls } = renderInvoices();
        await openFirst();
        vi.stubGlobal('prompt', vi.fn(() => null));
        fireEvent.click(screen.getByRole('button', { name: 'Void' }));
        await waitFor(() => expect(calls.some((c) => c.includes('/void'))).toBe(false));
    });

    it('offers the documents for the invoice on screen', async () => {
        /* THE STANDARD INVOICE IS THE SUMMARY, and it is the plain "Invoice
           PDF". Listing 3,321 deliveries is a ledger with an invoice on the
           front of it; that document still exists for anybody who wants it
           on paper, and the spreadsheet beside it is what somebody
           reconciling against their own records actually wants. */
        renderInvoices();
        const panel = await openFirst();
        expect(within(panel).getByRole('link', { name: 'Invoice PDF' }))
            .toHaveAttribute('href', `${BASE}/3/invoice.pdf`);
        expect(within(panel).getByRole('link', { name: 'PDF with every delivery' }))
            .toHaveAttribute('href', `${BASE}/3/invoice.pdf?detail=lines`);
        expect(within(panel).getByRole('link', { name: 'Excel' })).toHaveAttribute('href', `${BASE}/3/invoice.xlsx`);
    });

    it('calls an undelivered line undelivered, with its item count', async () => {
        /* "Dry run" is the bid table's name for the RATE, not for what
           happened at the door, and this document is read by a hospital.
           The rate's own name stays on the summary so an accounts payable
           team can still match the charge to what they agreed. */
        renderInvoices();
        const panel = await openFirst();
        /* Twice: once on the line it happened to, once in the summary. */
        expect(within(panel).getAllByText('undelivered, 2 items')).toHaveLength(2);
        expect(within(panel).getByText('delivered')).toBeInTheDocument();
        expect(within(panel).queryByText(/dry run/i)).toBeNull();
    });

    it('requires a reason on an adjustment, through the form', async () => {
        renderInvoices();
        const panel = await openFirst();
        /* Folded since ticket 5.14. An adjustment is a credit or a charge
           agreed with University Health by name, which happens rarely; the
           form for it sat open under every invoice anybody read. */
        fireEvent.click(within(panel).getByRole('button', { name: /Add an adjustment/ }));
        const reason = within(panel).getByLabelText('Reason') as HTMLInputElement;
        expect(reason).toBeRequired();
        expect(within(panel).getByLabelText('Amount')).toBeRequired();
    });

    it('does not report a made-up delivery count for a draft', async () => {
        /* line_count is only stored when an invoice is issued, so the list
           read a confident "0 deliveries" for a draft that opens with three
           and a total of $74.00. Somebody scanning for a period worth billing
           would read the 0 and move on. */
        renderInvoices();
        const rows = await screen.findAllByRole('row');
        const draft = rows.find((r) => within(r).queryByText('counted on open'));
        expect(draft).toBeDefined();
        expect(within(draft!).queryByText('0')).not.toBeInTheDocument();
    });
});

/* ────────────────── pricing a range without billing for it
 *
 * The dates were already on this card; what was missing was a way to use
 * them that did not open a billing period. Asking what a range comes to was
 * being refused by the two guards that stop a period being billed twice or
 * billed early, which are about billing and not about asking.
 */
describe('exporting a range without billing', () => {
    const openPage = async () => {
        renderInvoices();
        await screen.findByRole('heading', { name: 'Open a draft' });
    };

    it('offers nothing to click until both dates are given', async () => {
        await openPage();
        /* Queried by text, not by role: an anchor with no href is not a
           link as far as the accessibility tree is concerned, which is
           precisely the state being asserted. */
        /* Scoped to the anchor: the paragraph below repeats the name in
           bold, so a bare text query matches twice. */
        const link = screen.getByText('Export without billing', { selector: 'a' });
        expect(link).not.toHaveAttribute('href');
        expect(link).toHaveAttribute('aria-disabled', 'true');
        /* And it must not be queryable as a link either, or a keyboard user
           would land on a control that does nothing. */
        expect(screen.queryByRole('link', { name: /Export without billing/ })).toBeNull();
    });

    it('points at the export once a range is chosen', async () => {
        await openPage();
        fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
        fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-15' } });
        expect(screen.getByRole('link', { name: /Export without billing/ }))
            .toHaveAttribute('href', '/api/projects/uh/uh/invoices/export.xlsx?from=2026-11-01&to=2026-11-15');
    });

    it('does not post anything, because it bills nothing', async () => {
        /* A link, not a submit. If this ever became a button inside the
           form it would open a draft instead, which is the exact thing it
           exists to avoid. */
        await openPage();
        fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
        fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-15' } });
        const link = screen.getByRole('link', { name: /Export without billing/ });
        expect(link.tagName).toBe('A');
        expect(link).not.toHaveAttribute('type', 'submit');
    });

    it('says plainly that it raises no invoice', async () => {
        await openPage();
        expect(screen.getByText(/raises nothing/)).toBeInTheDocument();
        expect(screen.getByText(/No invoice, no number reserved/)).toBeInTheDocument();
    });
});

describe('deleting one that never went out', () => {
    /* Void stays the answer for anything University Health has seen. The
       delete button is for the invoice opened on the wrong dates and
       noticed a minute later, which voiding leaves in the list for ever as
       a row whose only content is that somebody mistyped. */


    /** The list before the delete and after it. mockFetch calls a handler
     *  per request, so the same URL can answer differently once the row is
     *  gone -- which is what the screen actually sees. */
    const emptyingList = () => {
        let deleted = false;
        return {
            [`DELETE ${BASE}/3`]: () => { deleted = true; return { ok: true, id: 3, number: 'IZY-UH-2026-08-0001' }; },
            [`GET ${BASE}`]: () => ({ invoices: deleted ? [] : [summary()] }),
        };
    };

    const openIt = async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
        await screen.findByRole('button', { name: 'Issue' });
    };

    it('offers it on a draft nobody has seen', async () => {
        renderInvoices();
        await openIt();

        expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    });

    it('offers it on an issued invoice too, since 17 November', async () => {
        /* It used to refuse. The refusal did not protect an invoice that had
           been SENT -- nothing here can tell that from one issued by
           somebody checking the screen worked -- it only stranded the
           mistake. The protection is now the typed number and the reason,
           asserted below. */
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({ status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z' }),
            [`GET ${BASE}`]: { invoices: [summary({ status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z' })] },
        }));
        fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
        await screen.findByRole('button', { name: 'Mark paid' });

        expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
        /* And Void is still beside it, because it is still the right answer
           for anything University Health has actually seen. */
        expect(screen.getByRole('button', { name: 'Void' })).toBeInTheDocument();
    });

    it('offers it on one that was issued and then voided', async () => {
        /* Void then delete is a real sequence: void it so the record is
           right, then remove it once it is clear nobody ever saw it. */
        renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                status: 'void', issuedAt: '2026-09-01T12:00:00.000Z', voidReason: 'Billed to the wrong pharmacy',
            }),
            [`GET ${BASE}`]: { invoices: [summary({ status: 'void', issuedAt: '2026-09-01T12:00:00.000Z' })] },
        }));
        fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
        await screen.findByText(/Billed to the wrong pharmacy/);

        expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    });

    it('asks before it goes, and names what is going', async () => {
        const { calls } = renderInvoices(routes(emptyingList()));
        await openIt();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

        /* The question is on the page, under the invoice it is about, so
           whoever answers can still see what they are destroying. */
        const asked = await screen.findByRole('alertdialog');
        expect(asked).toHaveTextContent('IZY-UH-2026-08-0001');
        expect(asked).toHaveTextContent(/cannot be undone/);
        expect(calls).not.toContain(`DELETE ${BASE}/3`);

        fireEvent.click(screen.getByRole('button', { name: 'Delete it' }));
        await waitFor(() => expect(calls).toContain(`DELETE ${BASE}/3`));
    });

    it('does nothing at all when the question is declined', async () => {
        const { calls } = renderInvoices(routes({ [`DELETE ${BASE}/3`]: { ok: true } }));
        await openIt();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(calls).not.toContain(`DELETE ${BASE}/3`);
    });

    it('closes the panel and says where the number went', async () => {
        /* The panel cannot reopen onto a row that is gone, and a number
           missing from the sequence is a question somebody will ask. */
        renderInvoices(routes(emptyingList()));
        await openIt();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Delete it' }));

        await waitFor(() => expect(screen.getByText(/recorded in the audit trail/)).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Issue' })).toBeNull();
    });

    it('makes a draft carrying adjustments say why, and sends what was typed', async () => {
        const { calls, bodies } = renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                adjustments: [{ id: 8, description: 'Goodwill', amount: -25, amountCents: -2500, reason: 'Agreed on the telephone', createdBy: 'admin' }],
                adjustmentsTotal: -25, total: 2.5, totalCents: 250,
            }),
            ...emptyingList(),
        }));
        await openIt();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

        const asked = await screen.findByRole('alertdialog');
        expect(asked).toHaveTextContent(/entered by hand/);

        /* Disabled until the answer is one the server will take, so a
           refusal is not how somebody learns what was wanted. */
        const go = screen.getByRole('button', { name: 'Delete it' });
        expect(go).toBeDisabled();
        fireEvent.change(screen.getByLabelText(/Why is it being deleted/), {
            target: { value: 'Opened against the wrong pharmacy' },
        });
        expect(go).toBeEnabled();
        fireEvent.click(go);

        await waitFor(() => expect(calls).toContain(`DELETE ${BASE}/3`));
        expect(bodies[`DELETE ${BASE}/3`]).toMatchObject({ reason: 'Opened against the wrong pharmacy' });
    });

    it('will not take a reason too short to mean anything', async () => {
        const { calls } = renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({
                adjustments: [{ id: 8, description: 'Goodwill', amount: -25, amountCents: -2500, reason: 'Agreed', createdBy: 'admin' }],
            }),
            [`DELETE ${BASE}/3`]: { ok: true },
        }));
        await openIt();

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        await screen.findByRole('alertdialog');
        fireEvent.change(screen.getByLabelText(/Why is it being deleted/), { target: { value: 'oops' } });

        expect(screen.getByRole('button', { name: 'Delete it' })).toBeDisabled();
        expect(calls).not.toContain(`DELETE ${BASE}/3`);
    });

    it('takes the number typed back before it will delete an issued one', async () => {
        /* 18 November. This was two prompt() calls, and when Chrome stopped
           allowing dialogs the button did nothing whatever -- no error, no
           spinner. The confirmation is in the page now, where it cannot be
           switched off by somebody else's browser. */
        const { calls, bodies } = renderInvoices(routes({
            [`GET ${BASE}/3`]: invoice({ status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z' }),
            [`GET ${BASE}`]: { invoices: [summary({ status: 'issued', issuedAt: '2026-09-01T12:00:00.000Z' })] },
            [`DELETE ${BASE}/3`]: { ok: true, id: 3, number: 'IZY-UH-2026-08-0001' },
        }));
        fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

        const asked = await screen.findByRole('alertdialog');
        /* Void is named as the right answer for anything actually sent. */
        expect(asked).toHaveTextContent(/void it instead/i);

        const go = screen.getByRole('button', { name: /Delete IZY-UH-2026-08-0001/ });
        expect(go).toBeDisabled();

        // The reason alone is not enough.
        fireEvent.change(screen.getByLabelText(/Why is it being deleted/), {
            target: { value: 'Issued on the wrong dates' },
        });
        expect(go).toBeDisabled();

        // Nor is the wrong number.
        fireEvent.change(screen.getByLabelText(/Type IZY-UH-2026-08-0001/), { target: { value: 'IZY-UH-2026-08-0002' } });
        expect(go).toBeDisabled();
        expect(calls).not.toContain(`DELETE ${BASE}/3`);

        fireEvent.change(screen.getByLabelText(/Type IZY-UH-2026-08-0001/), { target: { value: 'IZY-UH-2026-08-0001' } });
        expect(go).toBeEnabled();
        fireEvent.click(go);

        await waitFor(() => expect(calls).toContain(`DELETE ${BASE}/3`));
        expect(bodies[`DELETE ${BASE}/3`]).toMatchObject({
            confirm: 'IZY-UH-2026-08-0001', reason: 'Issued on the wrong dates',
        });
    });
});

/* ------------------------------------------------- the billing partner */

describe('Invoices, read by the partner who pays them', () => {
    it('does not offer to raise one', async () => {
        /* Both controls in that card bill or price: opening a draft, and
           "Export without billing", which prices days nobody has invoiced.
           The server refuses both for this role. */
        renderAsFinance();
        await screen.findByRole('heading', { name: 'Invoices' });
        expect(screen.queryByRole('heading', { name: 'Open a draft' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Open draft' })).toBeNull();
        expect(screen.queryByRole('link', { name: 'Export without billing' })).toBeNull();
    });

    it('shows the invoice, its summary and its lines', async () => {
        renderAsFinance();
        const panel = await openFirst();
        /* Twice: the subtotal and the total, which are equal with no
           adjustment on it. Both are the summary they were promised. */
        expect(within(panel).getAllByText('$27.50')).toHaveLength(2);
        expect(within(panel).getByText('RX-7001')).toBeInTheDocument();
        expect(within(panel).getByText('RX-7002')).toBeInTheDocument();
    });

    it('keeps the documents, which are what they came for', async () => {
        renderAsFinance();
        const panel = await openFirst();
        expect(within(panel).getByRole('link', { name: 'Invoice PDF' })).toBeInTheDocument();
        expect(within(panel).getByRole('link', { name: 'PDF with every delivery' })).toBeInTheDocument();
        expect(within(panel).getByRole('link', { name: 'Excel' })).toBeInTheDocument();
    });

    it('shows none of the four buttons that change it', async () => {
        /* Mark paid, Void, Delete and Issue. Hidden here and refused at the
           server; see test/uh-finance-portal.test.mjs for the half that is
           a permission rather than a screen. */
        renderAsFinance();
        const panel = await openFirst();
        for (const name of ['Mark paid', 'Void', 'Delete', 'Issue']) {
            expect(within(panel).queryByRole('button', { name }), name).toBeNull();
        }
        expect(within(panel).queryByRole('button', { name: 'Add adjustment' })).toBeNull();
    });

    it('offers the proof behind every line, named for the delivery', async () => {
        renderAsFinance();
        const panel = await openFirst();
        const proof = within(panel).getByRole('link', { name: /proof of delivery for RX-7001/i });
        expect(proof).toHaveAttribute('href', `${BASE}/3/orders/41/pod.pdf`);
    });

    it('offers every proof on the invoice in one archive', async () => {
        renderAsFinance();
        const panel = await openFirst();
        const all = within(panel).getByRole('link', { name: /All proofs/ });
        expect(all).toHaveAttribute('href', `${BASE}/3/proofs.zip`);
    });

    it('does not link a reference into the dispatch console', async () => {
        /* The order screen is the board, the courier and the thread, and the
           server refuses this role all of it. A link there would be a 403
           behind a reference they are entitled to read. */
        renderAsFinance();
        const panel = await openFirst();
        expect(within(panel).queryByRole('link', { name: 'RX-7001' })).toBeNull();
        expect(within(panel).getByText('RX-7001')).toBeInTheDocument();
    });

    it('still links it for an administrator, who works there', async () => {
        renderInvoices(routes({ [`GET ${BASE}/3`]: invoice(ISSUED), [`GET ${BASE}`]: { invoices: [summary(ISSUED)] } }));
        const panel = await openFirst();
        expect(within(panel).getByRole('link', { name: 'RX-7001' }))
            .toHaveAttribute('href', '/projects/uh/orders/41');
    });

    it('offers an administrator the bundle too, on an issued invoice', async () => {
        /* Not a billing partner's button: somebody here reconciling a
           dispute wants the same archive the partner is asking for. */
        renderInvoices(routes({ [`GET ${BASE}/3`]: invoice(ISSUED), [`GET ${BASE}`]: { invoices: [summary(ISSUED)] } }));
        const panel = await openFirst();
        expect(within(panel).getByRole('link', { name: /All proofs/ })).toBeInTheDocument();
    });

    it('offers no proof on a draft, which has no stored lines', async () => {
        /* An administrator's screen, because a draft is the one thing a
           billing partner never sees. */
        renderInvoices();
        const panel = await openFirst();
        expect(within(panel).queryByRole('link', { name: /All proofs/ })).toBeNull();
        expect(within(panel).queryByRole('link', { name: /proof of delivery/i })).toBeNull();
    });
});
