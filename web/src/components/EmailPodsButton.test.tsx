/* "Email PODs to UH".
 *
 * The button is one POST, so most of what is worth testing is what happens
 * around it: the two refusals the server can answer with, both of which are
 * recoverable and neither of which is a failure, and the all-sites result
 * list where one pharmacy can fail without the others doing so.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { EmailPodsButton } from './EmailPodsButton';
import { mockFetch } from '../test/setup';

const POD = '/api/projects/uh/uh/pod-email';
const STATUS = `${POD}/status?siteId=3&serviceDate=2026-12-14`;

const ok = {
    siteId: 3, pharmacy: 'Southeast', recipients: ['billing@example.org'], orders: 12,
    missingSheet: [], skipped: [], oversizeOrders: [],
    results: [{ part: 1, parts: 1, messageId: 'g1', bytes: 3_000_000, orders: 12, files: 18, pages: 19, oversize: false, error: null }],
};

const one = (over = {}) => ({
    code: 'uh', siteId: 3, pharmacy: 'Southeast', serviceDate: '2026-12-14', orderCount: 12, ...over,
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('EmailPodsButton', () => {
    it('will not offer to send a day with nothing on it', () => {
        mockFetch({ [`GET ${STATUS}`]: { sends: [] } });
        render(<EmailPodsButton {...one({ orderCount: 0 })} />);
        /* A 404 is a worse way to learn this than a disabled button that
           says why. */
        expect(screen.getByRole('button', { name: 'Email PODs to UH' })).toBeDisabled();
    });

    it('says what will go, and to whom, before it goes', async () => {
        mockFetch({ [`GET ${STATUS}`]: { sends: [] }, [`POST ${POD}`]: ok });
        render(<EmailPodsButton {...one()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        expect(screen.getByText(/12 delivered or undelivered deliveries/)).toBeInTheDocument();
        expect(screen.getByText(/contracts@izyglobalservices.com/)).toBeInTheDocument();
        /* The 16 December decision, on the screen rather than only in a
           comment: whoever presses this is told what is NOT going. */
        expect(screen.getByText(/Identification photographs are not included/)).toBeInTheDocument();
        expect(screen.getByText(/Southeast · 2026-12-14/)).toBeInTheDocument();
    });

    it('sends one pharmacy and one date, and reports what went', async () => {
        const { bodies } = mockFetch({ [`GET ${STATUS}`]: { sends: [] }, [`POST ${POD}`]: ok });
        render(<EmailPodsButton {...one()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getByText(/1 of 1 email sent/)).toBeInTheDocument());
        expect(bodies[`POST ${POD}`]).toEqual({ siteId: 3, serviceDate: '2026-12-14', force: false });
        expect(screen.getByText(/2.9 MB/)).toBeInTheDocument();
    });

    it('offers to send anyway when the server says the day is short of proofs', async () => {
        /* THE 422 IS A QUESTION, NOT AN ERROR. Making somebody press the
           same button twice and hope is how a guard turns into a shrug. */
        let attempt = 0;
        mockFetch({
            [`GET ${STATUS}`]: { sends: [] },
            [`POST ${POD}`]: () => (attempt++ === 0
                ? { status: 422, body: { error: '4 of 12 delivered orders have no signed sheet on file. Send anyway to proceed.' } }
                : ok),
        });
        render(<EmailPodsButton {...one()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getByText(/4 of 12 delivered orders have no signed sheet/)).toBeInTheDocument());
        const again = await screen.findByRole('button', { name: 'Send anyway' });
        fireEvent.click(again);
        await waitFor(() => expect(screen.getByText(/1 of 1 email sent/)).toBeInTheDocument());
    });

    it('treats a repeat inside ten minutes the same way, because it is usually a second tap', async () => {
        let attempt = 0;
        const { bodies } = mockFetch({
            [`GET ${STATUS}`]: { sends: [] },
            [`POST ${POD}`]: () => (attempt++ === 0
                ? { status: 409, body: { error: 'PODs for this pharmacy and date were sent in the last 10 minutes' } }
                : ok),
        });
        render(<EmailPodsButton {...one()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        await waitFor(() => expect(screen.getByText(/last 10 minutes/)).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
        await waitFor(() => expect(bodies[`POST ${POD}`]).toMatchObject({ force: true }));
    });

    it('shows a real failure as a failure, with no second button', async () => {
        mockFetch({
            [`GET ${STATUS}`]: { sends: [] },
            [`POST ${POD}`]: { status: 503, body: { error: 'Emailing proofs is not configured on this server.' } },
        });
        render(<EmailPodsButton {...one()} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
        await waitFor(() => expect(screen.getByText(/not configured on this server/)).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Send anyway' })).toBeNull();
    });

    it('says when it last went, and offers a resend rather than a send', async () => {
        mockFetch({
            [`GET ${STATUS}`]: { sends: [{ sent_at: '2026-12-14T18:00:00.000Z', sent_by: 'a.lead', part: 1, parts: 1, message_id: 'g1', error: null }] },
            [`POST ${POD}`]: ok,
        });
        render(<EmailPodsButton {...one()} />);
        const btn = await screen.findByRole('button', { name: 'Resend PODs to UH' });
        expect(screen.getAllByText(/Last sent .* by a\.lead/).length).toBeGreaterThan(0);
        fireEvent.click(btn);
        /* Said again inside the dialog, where the decision is made. */
        expect(screen.getByText(/Sending again delivers a duplicate/)).toBeInTheDocument();
    });

    it('does not call a failed send the last send', async () => {
        mockFetch({
            [`GET ${STATUS}`]: { sends: [{ sent_at: '2026-12-14T18:00:00.000Z', sent_by: 'a.lead', part: 1, parts: 1, message_id: null, error: 'Gmail send error 403' }] },
        });
        render(<EmailPodsButton {...one()} />);
        /* The row exists, so a naive "is there a row" would say it went. */
        expect(await screen.findByRole('button', { name: 'Email PODs to UH' })).toBeInTheDocument();
        expect(screen.queryByText(/Last sent/)).toBeNull();
    });

    it('lists every pharmacy, including the one that failed', async () => {
        const { bodies } = mockFetch({
            [`POST ${POD}`]: {
                serviceDate: '2026-12-14',
                sites: [
                    { ...ok, siteId: 3, pharmacy: 'Southeast' },
                    { siteId: 4, error: 'no delivered or failed orders for this pharmacy and date', status: 404 },
                    { ...ok, siteId: 5, pharmacy: 'Pavilion', missingSheet: [91, 92], oversizeOrders: [93] },
                ],
            },
        });
        render(<EmailPodsButton code="uh" serviceDate="2026-12-14" orderCount={40} />);
        fireEvent.click(screen.getByRole('button', { name: 'Email every pharmacy to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getByText('Southeast')).toBeInTheDocument());
        /* ONE COUNTER'S FAILURE IS NOT THE DAY'S, and the screen has to show
           both halves of that or dispatch cannot tell which went. */
        expect(screen.getByText(/Site 4:/)).toBeInTheDocument();
        expect(screen.getByText(/no delivered or failed orders/)).toBeInTheDocument();
        expect(screen.getByText('Pavilion')).toBeInTheDocument();
        expect(screen.getByText(/2 with no sheet on file/)).toBeInTheDocument();
        expect(screen.getByText(/1 too large for one email/)).toBeInTheDocument();
        expect(bodies[`POST ${POD}`]).toEqual({ serviceDate: '2026-12-14', allSites: true, force: false });
    });

    /* ── A RANGE, FROM 19 DECEMBER 2026: ONE EMAIL A DAY. */
    it('offers a range, and sends it as one request per day in order', async () => {
        const sent: string[] = [];
        mockFetch({
            [`POST ${POD}`]: (_url: string, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body)).serviceDate); return ok; },
        });
        render(<EmailPodsButton {...one({ serviceDate: '2026-12-14', to: '2026-12-16', orderCount: 30 })} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        expect(screen.getByText(/One email per day, 3 days/)).toBeInTheDocument();
        expect(screen.getByText(/Southeast · 2026-12-14 to 2026-12-16/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getAllByText(/1 of 1 email sent/)).toHaveLength(3));
        expect(sent).toEqual(['2026-12-14', '2026-12-15', '2026-12-16']);
        for (const d of sent) expect(screen.getByText(d)).toBeInTheDocument();
    });

    it('reports a day with nothing to send, and one already sent, without stopping the rest', async () => {
        mockFetch({
            [`POST ${POD}`]: (_url: string, init?: RequestInit) => {
                const day = JSON.parse(String(init?.body)).serviceDate;
                if (day === '2026-12-14') return { status: 404, body: { error: 'no delivered or failed orders for this pharmacy and date' } };
                if (day === '2026-12-15') return { status: 409, body: { error: 'PODs for this pharmacy and date were sent in the last 10 minutes' } };
                return ok;
            },
        });
        render(<EmailPodsButton {...one({ serviceDate: '2026-12-14', to: '2026-12-16', orderCount: 12 })} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getByText(/1 of 1 email sent/)).toBeInTheDocument());
        expect(screen.getByText(/nothing delivered or returned that day/)).toBeInTheDocument();
        expect(screen.getByText(/sent in the last 10 minutes, skipped/)).toBeInTheDocument();
        /* A skipped day is not a question on a range: it is the previous
           run of this loop, not a second tap. No "Send anyway". */
        expect(screen.queryByRole('button', { name: 'Send anyway' })).toBeNull();
    });

    it('asks once about the days short of proofs, and sends only those on Send anyway', async () => {
        const forced: string[] = [];
        mockFetch({
            [`POST ${POD}`]: (_url: string, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body));
                if (body.force) { forced.push(body.serviceDate); return ok; }
                if (body.serviceDate === '2026-12-15') return { status: 422, body: { error: '4 of 12 delivered orders have no signed sheet on file. Send anyway to proceed.' } };
                return ok;
            },
        });
        render(<EmailPodsButton {...one({ serviceDate: '2026-12-14', to: '2026-12-16', orderCount: 36 })} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getByText(/2026-12-15 is short of proofs/)).toBeInTheDocument());
        expect(screen.getByText(/2 days have already gone/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
        await waitFor(() => expect(screen.getAllByText(/1 of 1 email sent/)).toHaveLength(3));
        /* Only the day that asked was re-sent; the two that went are not sent twice. */
        expect(forced).toEqual(['2026-12-15']);
    });

    it('tries a day again when the server did not answer, and only then calls it not sent', async () => {
        /* THE FIRST MONTH. Day one went; the process restarted; nineteen
           days came back "Request failed (502)" in a few seconds. A bare
           502 is the proxy, not the application, and a restart is under a
           minute: the day waits and goes again. A JSON refusal is an
           answer and is not retried. */
        const attempts: Record<string, number> = {};
        mockFetch({
            [`POST ${POD}`]: (_url: string, init?: RequestInit) => {
                const day = JSON.parse(String(init?.body)).serviceDate;
                attempts[day] = (attempts[day] ?? 0) + 1;
                if (day === '2026-12-15' && attempts[day] < 3) return { status: 502, body: '<html>Bad gateway</html>' };
                if (day === '2026-12-16') return { status: 502, body: '' };
                return ok;
            },
        });
        render(<EmailPodsButton {...one({ serviceDate: '2026-12-14', to: '2026-12-16', orderCount: 36, retryDelaysMs: [0, 0, 0] })} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Email PODs to UH' }));
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));

        await waitFor(() => expect(screen.getAllByText(/1 of 1 email sent/)).toHaveLength(2));
        /* The 15th went on its third attempt; the 16th used all four and is
           reported, not hidden. */
        expect(attempts).toEqual({ '2026-12-14': 1, '2026-12-15': 3, '2026-12-16': 4 });
        expect(screen.getByText(/Not sent — Request failed \(502\)/)).toBeInTheDocument();
    });

    it('asks nothing about a last send when it is the whole day', () => {
        const { calls } = mockFetch({ [`POST ${POD}`]: ok });
        render(<EmailPodsButton code="uh" serviceDate="2026-12-14" orderCount={40} />);
        /* There is no one site to ask about, and a status call with
           siteId=undefined would 400 on every render of the board. */
        expect(calls.filter((c) => c.includes('/status'))).toEqual([]);
    });
});
