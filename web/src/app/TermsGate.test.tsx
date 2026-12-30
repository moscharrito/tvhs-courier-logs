/* The Driver Terms dialog (30 December 2026).
 *
 * What is being proved: the boxes are dead until the end of the text has
 * been seen; accept is dead until every box is ticked and a name typed;
 * what is posted is exactly what the server will check -- the version, the
 * hash, every box, the typed name; a decline is confirmed, recorded and
 * leaves the person signed in but blocked; and the gate in the shell shows
 * the dialog only when the server says it is required.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TermsDialog, TermsGate, termsBlocks, type DriverTerms } from './TermsGate';
import { AuthProvider } from './auth';
import { mockFetch } from '../test/setup';

const TERMS: DriverTerms = {
    id: 9, version: '1.2', title: 'Driver Terms of Service',
    body: 'These terms are between you and us.\n\n1. On Shift\n- Going On Shift says you are available.\n- It is not a route.\n\n2. Custody\nYou are responsible for every package.',
    boxes: ['I have read the terms.', 'I AGREE TO ARBITRATION.'],
    textHash: 'a'.repeat(64),
    publishedAt: '2026-12-30T12:00:00.000Z',
};
const MINE = '/api/projects/uh/uh/terms/mine';
const ACCEPT = 'POST /api/projects/uh/uh/terms/accept';
const DECLINE = 'POST /api/projects/uh/uh/terms/decline';

/* jsdom lays nothing out, so every box is "at the end" the moment it
   mounts. These two make the text tall and the box short, so the dialog
   has something to wait for; `scrollTop` is set by hand before a scroll
   event, which is what a thumb does. */
function tallText() {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
}
afterEach(() => { vi.restoreAllMocks(); });

function renderDialog(routes: Record<string, unknown> = {}, props: Partial<React.ComponentProps<typeof TermsDialog>> = {}) {
    const mocked = mockFetch({ 'GET /api/session': { id: 4, username: 'ada', name: 'Ada', role: 'driver', route: null }, 'GET /api/me/projects': [], ...routes });
    const onAccepted = vi.fn();
    const onStale = vi.fn();
    render(
        <MemoryRouter>
            <AuthProvider>
                <TermsDialog code="uh" terms={TERMS} status="none" onAccepted={onAccepted} onStale={onStale} {...props} />
            </AuthProvider>
        </MemoryRouter>,
    );
    return { ...mocked, onAccepted, onStale };
}

const scrollToEnd = () => {
    const box = screen.getByLabelText('The terms');
    box.scrollTop = 1600;
    fireEvent.scroll(box);
};

describe('reading the text', () => {
    it('turns the published convention into headings, bullets and paragraphs', () => {
        expect(termsBlocks(TERMS.body)).toEqual([
            { kind: 'text', text: 'These terms are between you and us.' },
            { kind: 'heading', text: '1. On Shift' },
            { kind: 'bullets', items: ['Going On Shift says you are available.', 'It is not a route.'] },
            { kind: 'heading', text: '2. Custody' },
            { kind: 'text', text: 'You are responsible for every package.' },
        ]);
    });

    it('keeps the boxes and the name dead until the end has been seen', async () => {
        tallText();
        renderDialog();
        expect(screen.getByRole('heading', { name: 'Driver Terms of Service' })).toBeTruthy();
        expect(screen.getByText('Scroll to the end of the terms to continue.')).toBeTruthy();
        for (const box of screen.getAllByRole('checkbox')) expect((box as HTMLInputElement).disabled).toBe(true);
        expect((screen.getByLabelText(/Full legal name/) as HTMLInputElement).disabled).toBe(true);
        expect((screen.getByRole('button', { name: 'I ACCEPT' }) as HTMLButtonElement).disabled).toBe(true);

        scrollToEnd();
        await waitFor(() => expect(screen.queryByText('Scroll to the end of the terms to continue.')).toBeNull());
        for (const box of screen.getAllByRole('checkbox')) expect((box as HTMLInputElement).disabled).toBe(false);
    });

    it('needs no scrolling when the whole text fits on the screen', async () => {
        renderDialog();
        await waitFor(() => expect(screen.queryByText('Scroll to the end of the terms to continue.')).toBeNull());
    });
});

describe('accepting', () => {
    it('is possible only with every box ticked and a name typed, and posts exactly that', async () => {
        const { bodies, onAccepted } = renderDialog({ [ACCEPT]: { status: 201, body: { id: 1, outcome: 'accepted', emailed: 'sent' } } });
        await waitFor(() => expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(false));
        const accept = () => screen.getByRole('button', { name: 'I ACCEPT' }) as HTMLButtonElement;

        const [first, second] = screen.getAllByRole('checkbox');
        fireEvent.click(first!);
        fireEvent.change(screen.getByLabelText(/Full legal name/), { target: { value: 'Ada Courier' } });
        expect(accept().disabled).toBe(true);
        fireEvent.click(second!);
        expect(accept().disabled).toBe(false);

        fireEvent.click(accept());
        await waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
        expect(bodies[ACCEPT]).toEqual({ version: '1.2', fullName: 'Ada Courier', boxes: [true, true], textHash: 'a'.repeat(64) });
    });

    it('asks the shell to read again when the server says the text moved', async () => {
        const { onStale, onAccepted } = renderDialog({ [ACCEPT]: { status: 409, body: { error: 'Reload.', code: 'terms.stale' } } });
        await waitFor(() => expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(false));
        for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
        fireEvent.change(screen.getByLabelText(/Full legal name/), { target: { value: 'Ada Courier' } });
        fireEvent.click(screen.getByRole('button', { name: 'I ACCEPT' }));
        await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1));
        expect(onAccepted).not.toHaveBeenCalled();
    });

    it('shows the server\'s words when it refuses', async () => {
        renderDialog({ [ACCEPT]: { status: 400, body: { error: 'Every box must be ticked before accepting.', code: 'terms.boxes' } } });
        await waitFor(() => expect((screen.getAllByRole('checkbox')[0] as HTMLInputElement).disabled).toBe(false));
        for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
        fireEvent.change(screen.getByLabelText(/Full legal name/), { target: { value: 'Ada Courier' } });
        fireEvent.click(screen.getByRole('button', { name: 'I ACCEPT' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Every box must be ticked');
    });
});

describe('declining', () => {
    it('asks once, records, and leaves the person blocked with the way back offered', async () => {
        const { bodies, calls } = renderDialog({ [DECLINE]: { status: 201, body: { id: 2, outcome: 'declined' } } });
        fireEvent.click(screen.getByRole('button', { name: 'DECLINE' }));
        expect(calls.filter((c) => c === DECLINE)).toHaveLength(0);
        expect(screen.getByText(/Press Decline again to confirm/)).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Decline — confirm' }));
        expect(await screen.findByRole('heading', { name: 'You declined the Driver Terms of Service' })).toBeTruthy();
        expect(bodies[DECLINE]).toEqual({ version: '1.2' });
        expect(screen.getByText(/cannot go on shift or be given a route/)).toBeTruthy();

        fireEvent.click(screen.getByRole('button', { name: 'Read and accept instead' }));
        expect(screen.getByRole('button', { name: 'I ACCEPT' })).toBeTruthy();
    });

    it('opens on the blocked screen for somebody who declined earlier', () => {
        renderDialog({}, { status: 'declined' });
        expect(screen.getByRole('heading', { name: 'You declined the Driver Terms of Service' })).toBeTruthy();
    });
});

describe('the gate in the shell', () => {
    const session = { id: 4, username: 'ada', name: 'Ada Courier', role: 'driver', route: null };
    const projects = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'courier' }];
    const renderGate = (mine: unknown) => {
        mockFetch({ 'GET /api/session': session, 'GET /api/me/projects': projects, [`GET ${MINE}`]: mine });
        render(<MemoryRouter><AuthProvider><TermsGate /></AuthProvider></MemoryRouter>);
    };

    it('shows the dialog when the server says the terms are waiting', async () => {
        renderGate({ terms: TERMS, status: 'none', acceptance: null, required: true });
        expect(await screen.findByRole('dialog')).toBeTruthy();
    });

    it('shows nothing once accepted, and nothing on a contract with no terms', async () => {
        renderGate({ terms: TERMS, status: 'accepted', acceptance: { fullName: 'Ada Courier' }, required: false });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        /* And a second look at the same answer stays quiet. */
        window.dispatchEvent(new CustomEvent('izy:terms-required'));
        await new Promise((r) => setTimeout(r, 20));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('fails open when the read fails: the stop in front of the driver comes first', async () => {
        renderGate({ status: 500, body: { error: 'boom' } });
        await new Promise((r) => setTimeout(r, 30));
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});
