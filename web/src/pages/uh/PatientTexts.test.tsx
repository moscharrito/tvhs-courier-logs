/* The outbound screen.
 *
 * WHAT MATTERS HERE is not that it renders a table. It is the handful of
 * things that would make it quietly reassuring instead of true:
 *
 *   a message Twilio accepted and the carrier then refused must not read as
 *   "sent" -- it is both at once in the data, and the comforting half is
 *   the one a careless reading picks;
 *
 *   the totals above the table must survive the table being narrowed or cut
 *   short, because a summary that shrinks with its list under-reports on
 *   exactly the day somebody is looking at it;
 *
 *   a pharmacy is told why it sees nothing, rather than shown an empty page
 *   that reads as "nobody was texted";
 *
 *   and the day picker must ask the server for a day rather than filtering
 *   what it already has.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { PatientTexts } from './PatientTexts';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';

const BASE = '/api/projects/uh/uh/patient-texts';
const session = { id: 4, username: 'lead.one', name: 'Lead One', role: 'staff', route: null };
const asRole = (role: string) => [{
    id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role,
}];

const order = (over = {}) => ({
    id: 51, reference: 'RX-912345671', patient: 'Wendell Fairbrass',
    serviceDate: '2026-11-30', status: 'delivered',
    pharmacy: 'University Hospital Discharge Pharmacy', ...over,
});

const sent = (over = {}) => ({
    id: 9, phone: '2105550111', kind: 'delivery_today',
    body: 'Izy Global has a delivery for you today, arriving in 2-4 hours.',
    queuedAt: '2026-11-30T13:02:00.000Z', sentAt: '2026-11-30T13:04:00.000Z',
    deliveredAt: '2026-11-30T13:04:30.000Z', outcome: 'delivered',
    providerStatus: 'delivered', problem: '', order: order(), ...over,
});

const payload = (over = {}) => ({
    day: '2026-11-30',
    timezone: 'America/Chicago',
    texts: [sent()],
    summary: { total: 1, delivered: 1, sent: 0, waiting: 0, failed: 0, people: 1 },
    byKind: [{ kind: 'delivery_today', count: 1, sample: 'A delivery is coming today.' }],
    onlyProblems: false,
    from: '2026-11-30',
    to: '2026-11-30',
    total: 1,
    returned: 1,
    limit: 50,
    offset: 0,
    siteId: null,
    pharmacies: [
        { id: 1, name: 'Rehearsal Street Pharmacy' },
        { id: 2, name: 'Second Counter Pharmacy' },
    ],
    ...over,
});

const routes = (over = {}, role = 'lead') => ({
    'GET /api/session': session,
    'GET /api/me/projects': asRole(role),
    [`GET ${BASE}*`]: payload(),
    ...over,
});

function open(r = routes()) {
    const mocked = mockFetch(r);
    render(
        <MemoryRouter initialEntries={['/projects/uh/patient-texts']}>
            <AuthProvider>
                <Routes>
                    <Route path="/projects/:code/patient-texts" element={<PatientTexts />} />
                </Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

const settled = () => screen.findByRole('heading', { name: 'Patient texts' });

describe('reading what we sent', () => {
    it('shows the patient, the number and what became of the message', async () => {
        open();
        await settled();
        /* SCOPED TO THE TABLE throughout this file. Every outcome word
           appears twice on a healthy page -- once as a tile in the day's
           summary and once as a pill on the row -- and an unscoped query
           cannot tell which it found, so it would pass on a page where the
           tile was right and the row was wrong. */
        const table = await screen.findByRole('table');
        expect(within(table).getByText('Wendell Fairbrass')).toBeTruthy();
        expect(within(table).getByText('210-555-0111')).toBeTruthy();
        expect(within(table).getByText('delivered')).toBeTruthy();
    });

    it('shows one example of the words a patient receives at each stage', async () => {
        open();
        await settled();
        expect(await screen.findByText('A delivery is coming today.')).toBeTruthy();
    });

    it('keeps the exact words of a row behind a press, because they differ by driver', async () => {
        open();
        await settled();
        const quote = 'Izy Global has a delivery for you today, arriving in 2-4 hours.';
        expect(screen.queryByText(quote)).toBeNull();
        fireEvent.click(await screen.findByRole('button', { name: 'The message' }));
        expect(await screen.findByText(quote)).toBeTruthy();
    });

    it('points at the other page, which is the one people find first', async () => {
        open();
        await settled();
        const link = screen.getByRole('link', { name: 'patient replies' });
        expect(link.getAttribute('href')).toBe('/projects/uh/patient-replies');
    });
});

describe('a message that did not arrive', () => {
    it('does not call a carrier refusal "sent", although Twilio accepted it', async () => {
        open(routes({
            [`GET ${BASE}*`]: payload({
                texts: [sent({
                    outcome: 'failed', deliveredAt: null, providerStatus: 'undelivered',
                    problem: 'Unreachable destination handset',
                })],
                summary: { total: 1, delivered: 0, sent: 0, waiting: 0, failed: 1, people: 1 },
            }),
        }));
        await settled();
        const table = await screen.findByRole('table');
        expect(within(table).getByText('failed')).toBeTruthy();
        /* THE CARRIER'S REASON, which is the half that decides the fix. */
        expect(within(table).getByText('Unreachable destination handset')).toBeTruthy();
        expect(within(table).queryByText('sent, no receipt')).toBeNull();
    });

    it('does not read an acceptance with no receipt as a success either', async () => {
        open(routes({
            [`GET ${BASE}*`]: payload({
                texts: [sent({ outcome: 'sent', deliveredAt: null, providerStatus: 'sent' })],
                summary: { total: 1, delivered: 0, sent: 1, waiting: 0, failed: 0, people: 1 },
            }),
        }));
        await settled();
        const table = await screen.findByRole('table');
        expect(within(table).getByText('sent, no receipt')).toBeTruthy();
        expect(within(table).queryByText('delivered')).toBeNull();
    });
});

describe('the totals', () => {
    it('reports the whole span even when the page shows a slice of it', async () => {
        open(routes({
            [`GET ${BASE}*`]: payload({
                texts: [sent()],
                summary: { total: 370, delivered: 350, sent: 17, waiting: 3, failed: 0, people: 364 },
                total: 370,
                returned: 1,
                limit: 50,
                offset: 0,
            }),
        }));
        await settled();
        /* One row on screen, three hundred and seventy in the count. The
           tile and the table disagreeing is the thing to say out loud: a
           table of fifty under a tile reading 370 otherwise reads as one of
           the two being broken. */
        expect(await screen.findByText('370')).toBeTruthy();
        expect(screen.getByText(/counts above are for the whole span/i)).toBeTruthy();
    });

    it('pages without losing the pharmacy or the span', async () => {
        const mocked = open(routes({
            [`GET ${BASE}*`]: payload({ total: 370, returned: 50, limit: 50, offset: 0 }),
        }));
        await settled();

        const picker = screen.getByLabelText(/pharmacy/i);
        fireEvent.change(picker, { target: { value: '2' } });
        await waitFor(() => {
            expect(mocked.calls.filter((c) => c.includes('siteId=2')).length).toBeGreaterThan(0);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
        await waitFor(() => {
            /* BOTH, in the one request. A pager that drops the filter when
               it turns the page shows page two of a different list. */
            const asked = mocked.calls.filter(
                (c) => c.includes('offset=50') && c.includes('siteId=2'),
            );
            expect(asked.length).toBeGreaterThan(0);
        });
    });

    it('goes back to the first page when a filter changes', async () => {
        const mocked = open(routes({
            [`GET ${BASE}*`]: payload({ total: 370, returned: 50, limit: 50, offset: 50 }),
        }));
        await settled();

        fireEvent.change(screen.getByLabelText(/pharmacy/i), { target: { value: '2' } });
        await waitFor(() => {
            const asked = mocked.calls.filter((c) => c.includes('siteId=2'));
            expect(asked.length).toBeGreaterThan(0);
            /* Page four of a three-page list reads as "nothing here", which
               is the commonest way a pager lies. */
            expect(asked.every((c) => !c.includes('offset='))).toBe(true);
        });
    });

    it('asks the server to narrow rather than filtering what it already holds', async () => {
        const mocked = open();
        await settled();
        fireEvent.click(screen.getByRole('button', { name: 'Only the ones with a problem' }));
        await waitFor(() => {
            const asked = mocked.calls.filter((c) => c.includes('only=problems'));
            expect(asked.length).toBeGreaterThan(0);
        });
    });

    it('asks the server for another day rather than filtering what it already holds', async () => {
        const mocked = open();
        await settled();
        const picker = document.querySelector('input[type="date"]') as HTMLInputElement;
        fireEvent.change(picker, { target: { value: '2026-11-28' } });
        await waitFor(() => {
            const asked = mocked.calls.filter((c) => c.includes('day=2026-11-28'));
            expect(asked.length).toBeGreaterThan(0);
        });
    });
});

describe('who is shown the page', () => {
    it('tells a pharmacy why it sees nothing, rather than showing an empty day', async () => {
        open(routes({}, 'pharmacy'));
        await settled();
        expect(await screen.findByText(/not shown at a pharmacy counter/i)).toBeTruthy();
        /* AND IT DOES NOT ASK. A 403 on every visit from a counter is noise
           in an audit log for an answer the page already has. */
        expect(screen.queryByRole('table')).toBeNull();
    });

    it('says plainly when a day sent nothing', async () => {
        open(routes({
            [`GET ${BASE}*`]: payload({
                texts: [], byKind: [],
                summary: { total: 0, delivered: 0, sent: 0, waiting: 0, failed: 0, people: 0 },
            }),
        }));
        await settled();
        expect(await screen.findByText('No patient was texted on this day.')).toBeTruthy();
    });
});

describe('the table itself', () => {
    it('links each row to the delivery it belongs to', async () => {
        open();
        await settled();
        const table = await screen.findByRole('table');
        const link = within(table).getByRole('link', { name: '#51' });
        expect(link.getAttribute('href')).toBe('/projects/uh/orders/51');
    });
});
