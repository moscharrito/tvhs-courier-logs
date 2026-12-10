/* The replies screen.
 *
 * WHAT MATTERS HERE is not that it renders a list. It is that the three
 * things which would quietly make it useless are held:
 *
 *   the reply we cannot match to a delivery is still on the page -- it is
 *   the one most likely to need somebody to ring back, and the easiest to
 *   drop because it has no order to hang off;
 *
 *   a pharmacy is told why it sees nothing, rather than shown an empty
 *   list that reads as "no patient has ever replied";
 *
 *   Done is reversible, because it is one click and the alternative is a
 *   patient's message that looks dealt with for ever.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { PatientReplies } from './PatientReplies';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';

const BASE = '/api/projects/uh/uh/patient-replies';
const session = { id: 4, username: 'lead.one', name: 'Lead One', role: 'staff', route: null };
const asRole = (role: string) => [{
    id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role,
}];

const order = (over = {}) => ({
    id: 51, reference: 'RX-912345671', patient: 'Wendell Fairbrass',
    serviceDate: '2026-11-27', status: 'delivered',
    pharmacy: 'University Hospital Discharge Pharmacy', ...over,
});

const reply = (over = {}) => ({
    id: 9, phone: '2105559876', body: 'not home till 6', kind: 'message',
    receivedAt: '2026-11-27T22:10:00.000Z', handled: false, handledAt: null, handledBy: '',
    order: order(), ...over,
});

/* The three sentences the server would serve. Trimmed to three so a label
   assertion below cannot pass by accident on a list of five. */
const STILL_COMING = {
    id: 'still_coming',
    label: 'Still coming today',
    body: 'Yes, your delivery is still coming today. The driver will call you before they arrive.',
};
const CANNED = [
    STILL_COMING,
    { id: 'on_the_way', label: 'On the way now', body: 'The driver is on the way to you now and will call you shortly.' },
    { id: 'rearrange', label: 'Arrange another time', body: 'Thanks for letting us know. We will try again and someone will call you to arrange a time.' },
];

const PHARMACIES = [
    { id: 1, name: 'Rehearsal Street Pharmacy' },
    { id: 2, name: 'Second Counter Pharmacy' },
];

const list = (over = {}) => ({
    replies: [reply()], outstanding: 1,
    total: 1, returned: 1, limit: 50, offset: 0,
    pharmacies: PHARMACIES,
    canned: CANNED, repliesEnabled: false, texting: '', ...over,
});

const routes = (over = {}, role = 'lead') => ({
    'GET /api/session': session,
    'GET /api/me/projects': asRole(role),
    [`GET ${BASE}*`]: list(),
    ...over,
});

/** The screen as a dispatcher sees it once answering is switched on.
 *  `extra` goes through `routes` rather than being spread over the result:
 *  a computed key added to an already-inferred literal is an excess
 *  property, and the POST route is always one. */
const answering = (over = {}, extra: Record<string, unknown> = {}) => routes({
    [`GET ${BASE}*`]: list({ repliesEnabled: true, ...over }),
    ...extra,
});

function open(r = routes()) {
    const mocked = mockFetch(r);
    render(
        <MemoryRouter initialEntries={['/projects/uh/patient-replies']}>
            <AuthProvider>
                <Routes>
                    <Route path="/projects/:code/patient-replies" element={<PatientReplies />} />
                </Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

const settled = () => screen.findByRole('heading', { name: 'Patient replies' });

describe('reading what a patient said', () => {
    it('puts their words on the page with the delivery they answer', async () => {
        open();
        await settled();
        /* findBy, not getBy: the role decides whether the fetch happens at
           all, and the role arrives with the membership -- so the list is
           always one tick behind the heading. */
        expect(await screen.findByText('not home till 6')).toBeInTheDocument();
        expect(screen.getByText('Wendell Fairbrass')).toBeInTheDocument();
        expect(screen.getByText('210-555-9876')).toBeInTheDocument();
    });

    it('offers the number as something to ring, because that is what happens next', async () => {
        open();
        await settled();
        expect(await screen.findByRole('link', { name: '210-555-9876' }))
            .toHaveAttribute('href', 'tel:2105559876');
    });

    it('keeps a reply it cannot match, and says why there is no delivery on it', async () => {
        /* THE ONE MOST LIKELY TO BE DROPPED and the one most likely to need
           a person: the number matched nothing we ever sent. */
        open(routes({
            [`GET ${BASE}*`]: {
                replies: [reply({ order: null, body: 'who is this' })],
                outstanding: 1, total: 1, returned: 1, limit: 50, offset: 0, pharmacies: PHARMACIES,
            },
        }));
        await settled();
        expect(await screen.findByText('who is this')).toBeInTheDocument();
        expect(screen.getByText(/No delivery matches this number/)).toBeInTheDocument();
    });

    it('marks an opt-out as one, since it is not an ordinary message', async () => {
        open(routes({
            [`GET ${BASE}*`]: {
                replies: [reply({ kind: 'stop', body: 'STOP' })], outstanding: 1, total: 1, returned: 1, limit: 50, offset: 0, pharmacies: PHARMACIES,
            },
        }));
        await settled();
        expect(await screen.findByText('opted out')).toBeInTheDocument();
    });

    it('says how many are waiting, and says so plainly when none are', async () => {
        open(routes({
            [`GET ${BASE}*`]: { replies: [], outstanding: 0, total: 0, returned: 0, limit: 50, offset: 0, pharmacies: PHARMACIES },
        }));
        await settled();
        expect(await screen.findByText(/Nothing is waiting/)).toBeInTheDocument();
    });
});

describe('dealing with one', () => {
    it('marks it done and reloads', async () => {
        const { bodies, calls } = open();
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }));
        await waitFor(() => {
            expect(calls.some((c) => c.includes(`${BASE}/9/handled`))).toBe(true);
        });
        expect(bodies[`POST ${BASE}/9/handled`]).toEqual({ handled: true });
    });

    it('can undo it, and the button says so rather than vanishing', async () => {
        const { bodies } = open(routes({
            [`GET ${BASE}*`]: {
                replies: [reply({ handled: true, handledBy: 'lead.one', handledAt: '2026-11-27T22:30:00.000Z' })],
                outstanding: 0, total: 0, returned: 0, limit: 50, offset: 0, pharmacies: PHARMACIES,
            },
        }));
        await settled();
        const button = await screen.findByRole('button', { name: 'Not done after all' });
        fireEvent.click(button);
        await waitFor(() => {
            expect(bodies[`POST ${BASE}/9/handled`]).toEqual({ handled: false });
        });
    });

    it('names who dealt with it, so two dispatchers do not both ring back', async () => {
        open(routes({
            [`GET ${BASE}*`]: {
                replies: [reply({ handled: true, handledBy: 'lead.one', handledAt: '2026-11-27T22:30:00.000Z' })],
                outstanding: 0, total: 0, returned: 0, limit: 50, offset: 0, pharmacies: PHARMACIES,
            },
        }));
        await settled();
        expect(await screen.findByText(/Done by lead\.one/)).toBeInTheDocument();
    });
});

describe('narrowing a backlog of them', () => {
    /* WHY THIS SCREEN NEEDED A PAGER AT ALL. On 9 December 2026 there were
       127 outstanding replies, 126 of them never answered, because
       answering by text had been switched off for a fortnight. The screen
       showed all of them at once with no way to take a pharmacy or a day
       at a time, which is not a list anybody works through. */

    it('asks the server for one pharmacy rather than filtering what it holds', async () => {
        const { calls } = open();
        await settled();
        fireEvent.change(screen.getByLabelText(/pharmacy/i), { target: { value: '2' } });
        await waitFor(() => {
            expect(calls.filter((c) => c.includes('siteId=2')).length).toBeGreaterThan(0);
        });
    });

    it('says that choosing a pharmacy hides the unmatched ones', async () => {
        /* A reply we could not match to a delivery has no pharmacy, so
           naming one hides it. A reply that silently stops appearing is
           the one nobody ever answers. */
        open();
        await settled();
        fireEvent.change(screen.getByLabelText(/pharmacy/i), { target: { value: '2' } });
        expect(await screen.findByText(/could not match to a delivery are not shown/i))
            .toBeInTheDocument();
    });

    it('keeps the filters when it turns the page', async () => {
        const { calls } = open(routes({
            [`GET ${BASE}*`]: list({ total: 127, returned: 50, limit: 50, offset: 0 }),
        }));
        await settled();
        fireEvent.change(screen.getByLabelText(/pharmacy/i), { target: { value: '2' } });
        await waitFor(() => {
            expect(calls.filter((c) => c.includes('siteId=2')).length).toBeGreaterThan(0);
        });

        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
        await waitFor(() => {
            const asked = calls.filter(
                (c) => c.includes('offset=50') && c.includes('siteId=2'),
            );
            expect(asked.length).toBeGreaterThan(0);
        });
    });

    it('returns to the first page when a filter changes', async () => {
        const { calls } = open(routes({
            [`GET ${BASE}*`]: list({ total: 127, returned: 50, limit: 50, offset: 50 }),
        }));
        await settled();
        fireEvent.change(screen.getByLabelText(/pharmacy/i), { target: { value: '2' } });
        await waitFor(() => {
            const asked = calls.filter((c) => c.includes('siteId=2'));
            expect(asked.length).toBeGreaterThan(0);
            expect(asked.every((c) => !c.includes('offset='))).toBe(true);
        });
    });

    it('shows no pager at all when everything fits on one page', async () => {
        open();
        await settled();
        await screen.findByText(/waiting\./);
        expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    });
});

describe('which ones are shown', () => {
    it('asks for the outstanding ones and not everything', async () => {
        const { calls } = open();
        await settled();
        expect(calls.some((c) => c === `GET ${BASE}`)).toBe(true);
        expect(calls.some((c) => c.includes('all=1'))).toBe(false);
    });

    it('widens to the handled ones on request', async () => {
        const { calls } = open();
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Show the handled ones too' }));
        await waitFor(() => {
            expect(calls.some((c) => c.includes('all=1'))).toBe(true);
        });
    });
});

describe('who is allowed to look', () => {
    it('tells a pharmacy why it sees nothing, rather than showing an empty list', async () => {
        /* AN EMPTY LIST WOULD BE A LIE. It reads as "no patient has ever
           replied", which is the opposite of what is true, and a counter
           would stop asking. */
        open(routes({}, 'pharmacy'));
        await settled();
        expect(screen.getByText(/Only dispatch reads these/)).toBeInTheDocument();
        expect(screen.queryByText('not home till 6')).toBeNull();
    });

    it('does not even ask the server when the account may not read them', async () => {
        const { calls } = open(routes({}, 'pharmacy'));
        await settled();
        expect(calls.some((c) => c.includes('/patient-replies'))).toBe(false);
    });
});


/* ═════════════════════════════════════════════════════════════════════════
 * ANSWERING ONE.
 *
 * THE PROPERTY UNDER TEST IS NOT "A BUTTON POSTS". It is that nothing
 * reaches a patient on one press, and that the words a dispatcher approves
 * are the words that will arrive -- not the shorter label on the button
 * they clicked. A text cannot be recalled; the confirm step is the feature.
 */

describe('answering a patient', () => {
    it('offers nothing until the project is switched on, and says why', async () => {
        open();
        await settled();
        expect(await screen.findByText(/switched off for this project/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Still coming today' })).toBeNull();
    });

    it('offers the wordings the server sent, by their short labels', async () => {
        open(answering());
        await settled();
        for (const c of CANNED) {
            expect(await screen.findByRole('button', { name: c.label })).toBeInTheDocument();
        }
    });

    it('shows the whole sentence on the first press and sends nothing', async () => {
        const { calls } = open(answering());
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Still coming today' }));

        /* WAITED ON A POSITIVE SIGNAL, not on a bare absence: the draft
           appearing is what proves the click was handled, and only then is
           "no request was made" a fact rather than a race. */
        expect(await screen.findByText(STILL_COMING.body)).toBeInTheDocument();
        expect(calls.some((c) => c.includes('/reply'))).toBe(false);
    });

    it('sends the id, not the words, on the second press', async () => {
        const { bodies } = open(answering({}, {
            [`POST ${BASE}/9/reply`]: { sent: true, body: STILL_COMING.body, messageId: 77 },
        }));
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Still coming today' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Send this text' }));

        await waitFor(() => {
            expect(bodies[`POST ${BASE}/9/reply`]).toEqual({ reply: 'still_coming' });
        });
        /* LEFT ON THE SCREEN AFTERWARDS. Answering marks the reply done, so
           the card is about to vanish; a dispatcher who looked away needs
           the page still telling them what went. */
        expect(await screen.findByText(/Sent: /)).toBeInTheDocument();
    });

    it('backs out without sending', async () => {
        const { calls } = open(answering());
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Arrange another time' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

        expect(await screen.findByRole('button', { name: 'Arrange another time' })).toBeInTheDocument();
        expect(calls.some((c) => c.includes('/reply'))).toBe(false);
    });

    it('says so when the send is refused, and does not claim it went', async () => {
        open(answering({}, {
            [`POST ${BASE}/9/reply`]: { status: 502, body: { error: 'The carrier refused it: 30034' } },
        }));
        await settled();
        fireEvent.click(await screen.findByRole('button', { name: 'Still coming today' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Send this text' }));

        expect(await screen.findByRole('alert')).toHaveTextContent(/30034/);
        expect(screen.queryByText(/^Sent: /)).toBeNull();
    });

    it('offers nothing on a reply no delivery matches', async () => {
        /* Every canned sentence asserts something about a delivery, and we
           do not know which one they mean. The tel: link is the answer
           here, and it is already on the card. */
        open(answering({ replies: [reply({ order: null })] }));
        await settled();
        expect(await screen.findByText(/No delivery matches this number/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Still coming today' })).toBeNull();
    });

    it('offers nothing on one already dealt with', async () => {
        open(answering({
            replies: [reply({ handled: true, handledBy: 'lead.one', handledAt: '2026-11-27T22:30:00.000Z' })],
            outstanding: 0,
        }));
        await settled();
        expect(await screen.findByRole('button', { name: 'Not done after all' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Still coming today' })).toBeNull();
    });

    it('offers nothing to somebody who has just said STOP', async () => {
        /* The server refuses it regardless: the webhook writes the opt-out
           before it writes the reply, and the send reads that table before
           it reads Twilio. This is about not showing a button that can only
           ever fail. */
        open(answering({ replies: [reply({ kind: 'stop', body: 'STOP' })] }));
        await settled();
        expect(await screen.findByText(/opted out of texts/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Still coming today' })).toBeNull();
    });

    it('hides the buttons when texting itself is broken, rather than offering a 503', async () => {
        open(answering({ texting: 'Patient texting is not enabled on this server.' }));
        await settled();
        expect(await screen.findByText(/Cannot text right now/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Still coming today' })).toBeNull();
    });
});
