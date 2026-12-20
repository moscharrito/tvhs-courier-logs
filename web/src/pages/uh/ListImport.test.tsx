/* The import screen. What matters here is that a person cannot import
   without looking: the commit button is unreachable until a preview has been
   fetched, blocked rows cannot be selected, and duplicates start unticked. */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { ListImport, importOutcome } from './ListImport';
import { mockFetch } from '../../test/setup';

const sites = [
    { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy', type: 'pharmacy', addressLine: '4502 Medical Drive', city: 'San Antonio', state: 'TX', zip: '78229', fullAddress: '', lat: null, lng: null, geocodeStatus: 'pending', releasesList: true, status: 'active', notes: '' },
    { id: 9, code: 'green', name: 'University Health Robert B. Green Pharmacy', type: 'pharmacy', addressLine: '903 W. Martin Street', city: 'San Antonio', state: 'TX', zip: '78207', fullAddress: '', lat: null, lng: null, geocodeStatus: 'pending', releasesList: true, status: 'active', notes: '' },
];

const row = (over: Partial<Record<string, unknown>> = {}) => ({
    row: 4, recipientName: 'Dana Whitfield', recipientPhone: '2105550134',
    address: '1100 Broadway St, Apt 4B', city: 'San Antonio', state: 'TX', zip: '78215',
    serviceType: 'scheduled', quantity: 2, description: 'Cold pack', deliveryNotes: '',
    externalRef: 'RX-1001', signatureRequired: true, zone: 1,
    dueAt: '2026-09-14T19:00:00.000Z', issues: [], duplicateOfRow: null,
    duplicateOfOrderId: null, willImport: true, ...over,
});

const preview = {
    site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
    serviceDate: '2026-09-14',
    receivedAt: '2026-09-14T17:00:00.000Z',
    sheetName: 'Manifest',
    headers: ['Rx #', 'Patient Name', 'Address 1', 'Zip Code'],
    mapping: { externalRef: 'Rx #', recipientName: 'Patient Name', addressLine: 'Address 1', zip: 'Zip Code' },
    mappingSource: 'detected',
    missingRequired: [],
    alreadyImportedListId: null,
    summary: { total: 3, willImport: 1, blocked: 1, duplicates: 1, outOfArea: 0, warnings: 1 },
    rows: [
        row(),
        // No ZIP means no zone: the server cannot resolve one, so it sends null.
        row({ row: 5, recipientName: 'Owen Castellanos', externalRef: 'RX-1004', zip: '', zone: null, willImport: false,
            issues: [{ row: 5, field: 'zip', code: 'missing', severity: 'error', message: 'ZIP is empty.' }] }),
        row({ row: 6, externalRef: 'RX-1001', willImport: false, duplicateOfRow: 4,
            issues: [{ row: 6, field: 'row', code: 'duplicate.inFile', severity: 'warning', message: 'Same recipient and address as row 4 in this file.' }] }),
    ],
};

/** The screen sends the file with fetch directly, so stub that call too. */
function stub(
    routes: Record<string, unknown>,
    postResult?: { status: number; body: unknown },
    /* THE COMMIT ANSWERS DIFFERENTLY FROM THE PREVIEW, and until the
       assign-on-import work there was nothing that cared: every commit
       test asserted on a message built from `summary`, which the preview
       body also carries. A test that reads `orderIds` does care, and one
       that silently got the preview back would pass without ever asking
       the thing it claims to ask. */
    commitResult?: { status: number; body: unknown },
) {
    const { fn, calls } = mockFetch(routes);
    const wrapped = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        /* Preview and commit only. A withdraw or restore is an ordinary
           route and answers from the table like everything else. */
        if ((init?.method ?? 'GET').toUpperCase() === 'POST' && url.includes('/uh/imports')
            && !/\/(withdraw|restore)$/.test(url.split('?')[0] ?? '')) {
            calls.push(`POST ${url.split('?')[0]}`);
            const isPreview = url.includes('/preview');
            const r = (isPreview ? postResult : (commitResult ?? postResult))
                ?? { status: 200, body: preview };
            return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
        }
        return fn(input, init);
    });
    vi.stubGlobal('fetch', wrapped);
    return { calls, fn: wrapped };
}

function pickFile(name = 'list.xlsx') {
    const input = screen.getByLabelText(/List file/) as HTMLInputElement;
    const file = new File(['bytes'], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    // jsdom's File has no arrayBuffer in this version; the screen calls it.
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(5) });
    fireEvent.change(input, { target: { files: [file] } });
    return file;
}

const baseRoutes = {
    'GET /api/projects/uh/uh/sites': sites,
    'GET /api/projects/uh/uh/imports': [],
};

const aList = (over: Record<string, unknown> = {}) => ({
    id: 41,
    site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
    serviceDate: '2026-11-02',
    status: 'released',
    receivedAt: '2026-11-02T17:00:00.000Z',
    sourceFilename: 'Courier and fedex 11.02.xlsx',
    rowCount: 79, orderCount: 79, skippedCount: 0,
    importedBy: 'uh.discharge', importedByName: 'Discharge Pharmacy',
    ...over,
});

describe('what the uploader is told afterwards', () => {
    const outcome = (over = {}) => importOutcome({
        id: 57,
        summary: { total: 92, willImport: 1, blocked: 0, duplicates: 91, outOfArea: 0, warnings: 0, imported: 1, ...over },
    });

    it('says how many of how many, not just how many', () => {
        /* THE 2 NOVEMBER REPORT. The message was 'Imported 1 orders as list
           57.' for a ninety-two row file, in green, with no mention of the
           ninety-one that were not on it. It came back as a complaint about
           a capacity limit -- 'approximately 102 entries per upload' --
           because from the counter that is what it looks like. */
        const out = outcome();
        expect(out.text).toMatch(/Imported 1 of 92 rows/);
        expect(out.text).toMatch(/91 rows are not on it/);
    });

    it('stops being green the moment a row is missing', () => {
        /* A success colour is a claim. Ninety-one prescriptions short of a
           courier manifest is not a success. */
        expect(outcome().kind).toBe('warn');
        expect(outcome({ total: 92, imported: 92, duplicates: 0 }).kind).toBe('ok');
    });

    it('names the reason, because the two need opposite actions', () => {
        /* A duplicate is accepted on the preview; a blocked row is fixed in
           the file. '91 rows did not import' invites a guess at which. */
        const dup = outcome();
        expect(dup.details?.join(' ')).toMatch(/already on this pharmacy/);

        const bad = outcome({ total: 10, imported: 7, duplicates: 0, blocked: 3 });
        expect(bad.details?.join(' ')).toMatch(/missing name, street or ZIP/);
    });

    it('admits when the reasons do not add up', () => {
        /* Rather than printing a breakdown that is quietly short. A number
           nobody can explain is the one worth saying out loud. */
        const odd = outcome({ total: 10, imported: 4, duplicates: 1, blocked: 1 });
        expect(odd.details?.join(' ')).toMatch(/4 did not import and the reasons above do not cover/);
    });

    it('says all of them when all of them went', () => {
        const all = outcome({ total: 79, imported: 79, duplicates: 0 });
        expect(all.text).toMatch(/Imported all 79 rows/);
        expect(all.details).toBeUndefined();
    });
});

describe('finding an old list', () => {
    const green = aList({ id: 55, site: { id: 9, code: 'green', name: 'University Health Robert B. Green Pharmacy' }, serviceDate: '2026-09-14', sourceFilename: 'RBG 09.14.xlsx' });
    const discharge = aList({ id: 41, sourceFilename: 'Courier and fedex 11.02.xlsx' });

    it('asks the server rather than sifting the rows it already has', async () => {
        /* THE WHOLE POINT. Unfiltered, the endpoint answers with the hundred
           most recent lists. "Where is the one we sent on the 14th" is a
           question about a list that may be past that edge, and a filter
           applied in the browser could never find it. */
        const { calls } = stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [discharge],
            'GET /api/projects/uh/uh/imports?siteId=9': [green],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');

        fireEvent.change(screen.getByLabelText('Find pharmacy'), { target: { value: '9' } });

        await screen.findByText('RBG 09.14.xlsx');
        expect(calls).toContain('GET /api/projects/uh/uh/imports?siteId=9');
        expect(screen.queryByText('Courier and fedex 11.02.xlsx')).not.toBeInTheDocument();
    });

    it('filters by service date', async () => {
        const { calls } = stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [discharge],
            'GET /api/projects/uh/uh/imports?serviceDate=2026-09-14': [green],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');

        fireEvent.change(screen.getByLabelText('Find date'), { target: { value: '2026-09-14' } });

        await screen.findByText('RBG 09.14.xlsx');
        expect(calls).toContain('GET /api/projects/uh/uh/imports?serviceDate=2026-09-14');
    });

    it('sends both together when both are chosen', async () => {
        const { calls } = stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [discharge],
            'GET /api/projects/uh/uh/imports?siteId=9': [green],
            'GET /api/projects/uh/uh/imports?siteId=9&serviceDate=2026-09-14': [green],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');

        fireEvent.change(screen.getByLabelText('Find pharmacy'), { target: { value: '9' } });
        await screen.findByText('RBG 09.14.xlsx');
        fireEvent.change(screen.getByLabelText('Find date'), { target: { value: '2026-09-14' } });

        await waitFor(() => {
            expect(calls).toContain('GET /api/projects/uh/uh/imports?siteId=9&serviceDate=2026-09-14');
        });
    });

    it('does not say "nothing imported yet" when a filter simply matched nothing', async () => {
        /* Under a filter that sentence reads as "this pharmacy has never sent
           one", which is a different and much more alarming claim than "not
           on that day". */
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [discharge],
            'GET /api/projects/uh/uh/imports?serviceDate=2026-01-01': [],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');

        fireEvent.change(screen.getByLabelText('Find date'), { target: { value: '2026-01-01' } });

        await screen.findByText(/No lists match that/);
        expect(screen.queryByText('Nothing imported yet.')).not.toBeInTheDocument();
    });

    it('offers Show all only once something is filtered, and it clears both', async () => {
        const { calls } = stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [discharge],
            'GET /api/projects/uh/uh/imports?siteId=9': [green],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('button', { name: 'Show all' })).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Find pharmacy'), { target: { value: '9' } });
        await screen.findByText('RBG 09.14.xlsx');

        fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('button', { name: 'Show all' })).not.toBeInTheDocument();
        /* Back to the unfiltered URL, not to siteId= with an empty value. */
        expect(calls.filter((c) => c === 'GET /api/projects/uh/uh/imports').length).toBeGreaterThan(1);
    });

    it('offers a pharmacy that has closed, because its old lists are still there', async () => {
        /* The upload select hides inactive counters; this one must not. The
           day somebody goes looking for a closed pharmacy's list is the day
           after it closed. */
        const withClosed = [...sites, { ...sites[0], id: 12, code: 'shut', name: 'Closed Counter', status: 'inactive' }];
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/sites': withClosed,
            'GET /api/projects/uh/uh/imports': [discharge],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');

        const find = screen.getByLabelText('Find pharmacy');
        expect(within(find).getByRole('option', { name: 'Closed Counter' })).toBeInTheDocument();
    });
});

describe('taking a list back off', () => {
    /* 20 DECEMBER 2026. Until now this column deleted, with a typed count in
       front of the lists drivers had worked. On 18 December the count was
       typed sixteen times in eleven minutes. From today nothing on this
       screen destroys driven work: a list is TAKEN OFF (cancelled, kept,
       reversible), an administrator may DELETE an undriven one outright,
       and an administrator may PUT a taken-off list BACK. */
    const withRecent = (lists: unknown[]) => ({
        ...baseRoutes,
        'GET /api/projects/uh/uh/imports': lists,
    });
    const driven = (n: number) => aList({ driverWorkCount: n });
    const bodyOf = (fn: { mock: { calls: unknown[][] } }, method: string, url: string): unknown => {
        const call = fn.mock.calls.find((c) => {
            const init = c[1] as RequestInit | undefined;
            return String(c[0]) === url && (init?.method ?? 'GET').toUpperCase() === method;
        });
        const body = (call?.[1] as RequestInit | undefined)?.body;
        return typeof body === 'string' ? JSON.parse(body) : undefined;
    };
    const WITHDRAW = 'POST /api/projects/uh/uh/imports/41/withdraw';
    const RESTORE = 'POST /api/projects/uh/uh/imports/41/restore';
    const DELETE = 'DELETE /api/projects/uh/uh/imports/41';

    it('offers no way to do it unless the caller is dispatch', async () => {
        /* A pharmacy may send a list and read its own back; taking one off
           is dispatch's. */
        stub(withRecent([aList()]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('columnheader', { name: 'Remove' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Take the .* list off/ })).not.toBeInTheDocument();
    });

    it('asks before it does anything, and does nothing when the answer is no', async () => {
        const { calls } = stub(withRecent([aList()]));
        vi.stubGlobal('confirm', vi.fn(() => false));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Take the 2026-11-02 .* list off/ }));
        await waitFor(() => { expect(confirm).toHaveBeenCalled(); });
        expect(calls.some((c) => c.startsWith('POST') || c.startsWith('DELETE'))).toBe(false);
    });

    it('says how many deliveries come off the board, and that it can be put back', async () => {
        stub(withRecent([aList()]));
        const asked = vi.fn((_text?: string) => false);
        vi.stubGlobal('confirm', asked);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Take the 2026-11-02 .* list off/ }));
        await waitFor(() => { expect(asked).toHaveBeenCalled(); });
        const text = String(asked.mock.calls[0]?.[0] ?? '');
        expect(text).toMatch(/79 deliveries are cancelled and come off the board/);
        expect(text).toMatch(/can put it back/);
        /* The 4 November sentence is gone with the behaviour. */
        expect(text).not.toMatch(/deleted outright/);
        expect(text).not.toMatch(/cannot be undone/);
    });

    it('takes an undriven list off with one confirmation and a fixed reason', async () => {
        /* The wrong-file case, several times a week. One click, as before;
           the reason the server wants is supplied for them. */
        const { calls, fn } = stub({
            ...withRecent([aList()]),
            [WITHDRAW]: { ok: true, id: 41, status: 'cancelled', cancelled: 79, driverWorkKept: 0, permanent: false },
        });
        const asked = vi.fn(() => 'anything');
        vi.stubGlobal('prompt', asked);
        vi.stubGlobal('confirm', vi.fn(() => true));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Take the 2026-11-02 .* list off/ }));
        await screen.findByText(/79 deliveries cancelled\./);
        expect(asked).not.toHaveBeenCalled();
        expect(calls).toContain(WITHDRAW);
        expect(bodyOf(fn, 'POST', '/api/projects/uh/uh/imports/41/withdraw'))
            .toEqual({ reason: 'Taken off before any delivery was driven.' });
        expect(calls.filter((c) => c === 'GET /api/projects/uh/uh/imports').length).toBeGreaterThan(1);
    });

    it('marks the button itself when the list holds driven work', async () => {
        stub(withRecent([driven(7)]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.getByRole('button', { name: /keeping 7 deliveries drivers have already handled/ }))
            .toHaveTextContent('Take off (7 driven kept)');
    });

    it('gives a lead no button on a list with driven work, and says why', async () => {
        stub(withRecent([driven(7)]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('button', { name: /Take the .* list off/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Delete the .* list/ })).not.toBeInTheDocument();
        expect(screen.getByText('7 driven · administrator only')).toBeInTheDocument();
    });

    it('asks an administrator why, says what is kept, and sends nothing when they back out', async () => {
        const { calls } = stub(withRecent([driven(7)]));
        const asked = vi.fn((_text?: string) => null);
        vi.stubGlobal('prompt', asked);
        vi.stubGlobal('confirm', vi.fn(() => true));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /keeping 7 deliveries/ }));
        await waitFor(() => { expect(asked).toHaveBeenCalled(); });
        const text = String(asked.mock.calls[0]?.[0] ?? '');
        expect(text).toMatch(/7 deliveries on this list have already been driven/);
        expect(text).toMatch(/keeps every one of those exactly as it is/);
        expect(text).toMatch(/can be put back/);
        expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    });

    it('sends nothing when the reason is a keystroke', async () => {
        const { calls } = stub(withRecent([driven(7)]));
        vi.stubGlobal('prompt', vi.fn(() => 'x'));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /keeping 7 deliveries/ }));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(/needs to be a sentence/);
        expect(calls.some((c) => c.startsWith('POST'))).toBe(false);
    });

    it('sends the reason and reports what was cancelled and what was kept', async () => {
        const { calls, fn } = stub({
            ...withRecent([driven(7)]),
            [WITHDRAW]: { ok: true, id: 41, status: 'cancelled', cancelled: 72, driverWorkKept: 7, permanent: false },
        });
        vi.stubGlobal('prompt', vi.fn(() => 'the pharmacy sent a corrected file'));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /keeping 7 deliveries/ }));
        await screen.findByText(/72 deliveries cancelled, 7 driven deliveries kept on the record/);
        expect(calls).toContain(WITHDRAW);
        expect(bodyOf(fn, 'POST', '/api/projects/uh/uh/imports/41/withdraw'))
            .toEqual({ reason: 'the pharmacy sent a corrected file' });
    });

    it('survives a count that went stale while the page sat open', async () => {
        /* A lead's page loaded at nine says nothing was driven; a driver
           filed a delivery at ten; the lead presses the one-click button at
           eleven. The server refuses, nothing happens, its own sentence is
           shown, and the table is reloaded so the row now says
           "administrator only". */
        const { calls } = stub({
            ...withRecent([aList()]),
            [WITHDRAW]: {
                status: 403,
                body: { error: '7 deliveries on this list have been driven. Only an administrator may take it off.', code: 'list.hasDriverWork', worked: 7 },
            },
        });
        vi.stubGlobal('confirm', vi.fn(() => true));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Take the 2026-11-02 .* list off/ }));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(/Only an administrator may take it off/);
        expect(alert).toHaveTextContent(/Nothing was taken off/);
        expect(calls.filter((c) => c === 'GET /api/projects/uh/uh/imports').length).toBeGreaterThan(1);
    });

    it('offers Delete only to an administrator, and only on a list nobody has driven', async () => {
        stub(withRecent([aList()]));
        const { unmount } = render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('button', { name: /Delete the .* list outright/ })).not.toBeInTheDocument();
        unmount();

        stub(withRecent([aList()]));
        const admin = render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.getByRole('button', { name: /Delete the 2026-11-02 .* list outright/ })).toBeInTheDocument();
        admin.unmount();

        stub(withRecent([driven(7)]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.queryByRole('button', { name: /Delete the .* list outright/ })).not.toBeInTheDocument();
    });

    it('deletes outright after its own confirmation, and reports what went with it', async () => {
        const { calls } = stub({
            ...withRecent([aList()]),
            [DELETE]: { deleted: 79, filesDeleted: 4, filesLeftInStorage: 0, permanent: true },
        });
        const asked = vi.fn((_text?: string) => true);
        vi.stubGlobal('confirm', asked);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Delete the 2026-11-02 .* list outright/ }));
        await screen.findByText(/79 deliveries removed, 4 photographs/);
        const text = String(asked.mock.calls[0]?.[0] ?? '');
        expect(text).toMatch(/deleted, not cancelled/);
        expect(text).toMatch(/cannot be undone/);
        expect(calls).toContain(DELETE);
    });

    it('shows the server\'s refusal when a delete lands on driven work after all', async () => {
        stub({
            ...withRecent([aList()]),
            [DELETE]: {
                status: 409,
                body: { error: 'This list holds 3 deliveries drivers have already handled, so it cannot be deleted.', code: 'list.hasDriverWork', worked: 3 },
            },
        });
        vi.stubGlobal('confirm', vi.fn(() => true));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Delete the 2026-11-02 .* list outright/ }));
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent(/cannot be deleted/);
        expect(alert).toHaveTextContent(/Nothing was deleted/);
    });

    it('keeps a withdrawn list on the screen, marked, with nothing to cluster', async () => {
        /* Somebody reconciling a day needs to see that a list was sent and
           taken back off. A row that vanished would turn that into a
           mystery, which is the opposite of what this screen is for. */
        stub(withRecent([aList({ status: 'cancelled' })]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        expect(screen.getByText('taken off')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Take the .* list off/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Put the .* list back/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^Cluster the/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument();
    });

    it('lets an administrator put a withdrawn list back, and says what returned', async () => {
        const { calls } = stub({
            ...withRecent([aList({ status: 'cancelled' })]),
            [RESTORE]: { ok: true, id: 41, status: 'released', restored: 79 },
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport canWithdraw canDelete />);
        await screen.findByText('Courier and fedex 11.02.xlsx');
        fireEvent.click(screen.getByRole('button', { name: /Put the 2026-11-02 .* list back/ }));
        await screen.findByText(/79 deliveries returned to the board/);
        expect(calls).toContain(RESTORE);
        expect(calls.filter((c) => c === 'GET /api/projects/uh/uh/imports').length).toBeGreaterThan(1);
    });
});

describe('ListImport', () => {
    it('will not import anything until the file has been reviewed', async () => {
        stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');

        // No commit button exists before a preview.
        expect(screen.queryByRole('button', { name: /^Import \d+ orders$/ })).not.toBeInTheDocument();
        // And the review button is disabled until a site and a file are chosen.
        expect(screen.getByRole('button', { name: 'Review the file' })).toBeDisabled();
    });

    it('previews the file and shows the rows, the counts and the blocking reasons', async () => {
        const { calls } = stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');

        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));

        expect(await screen.findByText('1 of 3 rows will be imported')).toBeInTheDocument();
        expect(calls).toContain('POST /api/projects/uh/uh/imports/preview');
        // Rows 4 and 6 are the same person: that is what makes 6 a duplicate.
        expect(screen.getAllByText('Dana Whitfield')).toHaveLength(2);
        expect(screen.getByText('ZIP is empty.')).toBeInTheDocument();
        expect(screen.getByText('Same recipient and address as row 4 in this file.')).toBeInTheDocument();
        expect(screen.getByText(/1 blocked, 1 duplicate/)).toBeInTheDocument();
    });

    /* ─────────────────────────────────────────────────────────────────────
     * GIVING THE LIST TO A DRIVER AS IT LANDS (4 November 2026).
     *
     * A counter uploads its own round and hands it to the driver standing
     * in front of them. Doing that as two jobs -- import here, find the
     * list on the board, assign it there -- is two screens for one act,
     * and the second one gets forgotten.
     *
     * OPTIONAL, NEVER A GATE. Every test below that does not choose a
     * driver is also a test that the upload still works exactly as it did.
     * ───────────────────────────────────────────────────────────────────── */

    const driver = (over = {}) => ({
        username: 'ada.courier', name: 'Ada Fitzgerald',
        homeSiteId: 7, alsoCovers: [], onShift: true, ...over,
    });
    const withRoster = (drivers: unknown[], extra: Record<string, unknown> = {}) => ({
        ...baseRoutes,
        'GET /api/projects/uh/uh/roster': { drivers },
        ...extra,
    });

    /** Site chosen, file picked, preview on screen. */
    async function reviewed(routes: Record<string, unknown>) {
        stub(routes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');
    }

    it('offers the drivers mapped to that pharmacy who are on shift', async () => {
        await reviewed(withRoster([
            driver(),
            driver({ username: 'bo.courier', name: 'Bo Other', onShift: false }),
            driver({ username: 'far.courier', name: 'Far Away', homeSiteId: 9 }),
        ]));

        const pick = await screen.findByLabelText('Assign to');
        expect(within(pick).getByRole('option', { name: 'Ada Fitzgerald' })).toBeInTheDocument();
        /* Off shift today, and based at another counter: neither can take
           this list, so neither is offered. */
        expect(within(pick).queryByRole('option', { name: 'Bo Other' })).not.toBeInTheDocument();
        expect(within(pick).queryByRole('option', { name: 'Far Away' })).not.toBeInTheDocument();
    });

    it('offers a driver who covers that pharmacy without being based at it', async () => {
        /* Wheatley is nobody's home counter -- it is run from Vida as one
           round -- so without the cover list its lists would have an empty
           dropdown. The board's own assignment control reads the same two
           fields for the same reason. */
        await reviewed(withRoster([driver({ username: 'cov.courier', name: 'Cov Er', homeSiteId: 9, alsoCovers: [7] })]));
        const pick = await screen.findByLabelText('Assign to');
        expect(within(pick).getByRole('option', { name: 'Cov Er' })).toBeInTheDocument();
    });

    it('defaults to nobody, so the upload is still one button', async () => {
        await reviewed(withRoster([driver()]));
        expect(await screen.findByLabelText('Assign to')).toHaveValue('');
        expect(within(screen.getByLabelText('Assign to')).getByRole('option', { name: 'Nobody yet' })).toBeInTheDocument();
    });

    it('imports without a run when nobody is chosen', async () => {
        /* THE NO-REGRESSION TEST. The path a counter has always used must
           not acquire a second request. */
        const { calls } = stub(withRoster([driver()]));
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');

        fireEvent.click(screen.getByRole('button', { name: /^Import 1 orders?$/ }));
        await screen.findByText(/Imported/);
        expect(calls.some((c) => c.includes('/uh/runs'))).toBe(false);
    });

    /** What the server answers a commit with: the list, and what it made. */
    const committed = {
        status: 201,
        body: {
            id: 77,
            site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
            serviceDate: '2026-11-04',
            summary: { total: 3, willImport: 1, blocked: 0, duplicates: 0, outOfArea: 0, warnings: 0, imported: 3 },
            orderIds: [501, 502, 503],
        },
    };

    async function importedWith(driverUsername: string | null, runRoute?: unknown) {
        const { calls, fn } = stub(
            withRoster([driver()], runRoute === undefined ? {} : { 'POST /api/projects/uh/uh/runs': runRoute }),
            undefined,
            committed,
        );
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');
        if (driverUsername !== null) {
            fireEvent.change(await screen.findByLabelText('Assign to'), { target: { value: driverUsername } });
        }
        fireEvent.click(screen.getByRole('button', { name: /^Import 1 orders?$/ }));
        return { calls, fn };
    }

    it('hands the deliveries it just made to the chosen driver', async () => {
        /* THROUGH POST /runs, the call a dispatcher makes by hand. It
           checks membership, refuses an order already on another run and
           writes the custody events; none of that is re-implemented here. */
        const { fn } = await importedWith('ada.courier', { ok: true, id: 9, rejected: [] });
        await screen.findByText(/Given to Ada Fitzgerald/);

        const run = fn.mock.calls.find(([u]) => String(u).includes('/uh/runs'));
        expect(run, 'no run was created').toBeDefined();
        const sent = JSON.parse(String((run as unknown[])[1] ? (run as [unknown, RequestInit])[1].body : '{}'));
        expect(sent.courierUsername).toBe('ada.courier');
        /* The ids the import just returned, not a second lookup. */
        expect(sent.orderIds).toEqual([501, 502, 503]);
        expect(sent.serviceDate).toBe('2026-11-04');
    });

    it('says the list is imported when the assignment is refused', async () => {
        /* THE FAILURE THAT MATTERS. The import is already committed. A
           message that reads as a failure sends somebody back to upload the
           same file again, which is how one round becomes two. */
        await importedWith('ada.courier', { status: 409, body: { error: 'That courier is not on this project.' } });

        const said = await screen.findByText(/The list is imported/);
        expect(said).toBeInTheDocument();
        expect(screen.getByText(/not on this project/)).toBeInTheDocument();
        expect(screen.getByText(/Assign it from the board/)).toBeInTheDocument();
    });

    it('says why there is no dropdown rather than leaving a gap', async () => {
        /* An absent control with no explanation reads as a broken feature.
           The import is unaffected either way. */
        await reviewed(withRoster([driver({ onShift: false })]));
        expect(await screen.findByText(/Nobody mapped to this pharmacy is on shift/)).toBeInTheDocument();
        expect(screen.queryByLabelText('Assign to')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^Import 1 orders?$/ })).toBeEnabled();
    });

    it('still imports when the roster cannot be read at all', async () => {
        /* The dropdown is a convenience hanging off a second endpoint. If
           that endpoint is down, the thing this screen is actually for must
           still work. */
        await reviewed({ ...baseRoutes, 'GET /api/projects/uh/uh/roster': { status: 500, body: { error: 'nope' } } });
        expect(screen.getByRole('button', { name: /^Import 1 orders?$/ })).toBeEnabled();
    });

    it('marks a blocked row as blocked and gives it no checkbox', async () => {
        stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');

        const blockedRow = screen.getByText('Owen Castellanos').closest('tr')!;
        expect(within(blockedRow).getByText('blocked')).toBeInTheDocument();
        expect(within(blockedRow).queryByRole('checkbox')).not.toBeInTheDocument();
        // Its ZIP is missing, so the zone is unknown rather than out of area:
        // calling it out of area would imply we priced it per mile.
        expect(within(blockedRow).getByText('unknown')).toBeInTheDocument();
        expect(within(blockedRow).queryByText('out of area')).not.toBeInTheDocument();
        // The duplicate has a checkbox, but it starts unticked.
        expect(screen.getByLabelText('Import row 6')).not.toBeChecked();
        expect(screen.getByLabelText('Import row 4')).toBeChecked();
    });

    it('commits and reports what was created', async () => {
        const { calls } = stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');

        // Re-stub so the commit POST answers with the created list. The new
        // stub gets its own call log, which is the one the commit lands in.
        const commit = stub(baseRoutes, { status: 201, body: { id: 12, site: preview.site, serviceDate: '2026-09-14', summary: { ...preview.summary, imported: 1 } } });
        fireEvent.click(screen.getByRole('button', { name: 'Import 1 orders' }));

        /* 'Imported 1 orders as list 12.' until 3 November, in green, with
           no mention of the two rows that did not make it. This fixture is
           the same shape as the Southeast file that prompted the report:
           three rows in, one on the list. */
        expect(await screen.findByText(/Imported 1 of 3 rows as list 12/)).toBeInTheDocument();
        expect(screen.getByText(/2 rows are not on it/)).toBeInTheDocument();
        expect(commit.calls).toContain('POST /api/projects/uh/uh/imports');
        expect(calls).toContain('POST /api/projects/uh/uh/imports/preview');
        // The preview is cleared, so the same file cannot be committed twice by accident.
        await waitFor(() => expect(screen.queryByText('1 of 3 rows will be imported')).not.toBeInTheDocument());
    });

    it('shows the server validation details and keeps the preview on screen', async () => {
        stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');

        stub(baseRoutes, { status: 400, body: { error: 'No rows would be imported.', details: ['fix the blocked rows first'] } });
        fireEvent.click(screen.getByRole('button', { name: 'Import 1 orders' }));

        expect(await screen.findByRole('alert')).toHaveTextContent('No rows would be imported.');
        expect(screen.getByText('1 of 3 rows will be imported')).toBeInTheDocument();
    });

    it('warns when a required column is not mapped and blocks the import', async () => {
        stub(baseRoutes, { status: 200, body: { ...preview, missingRequired: ['zip'], summary: { ...preview.summary, willImport: 0 }, rows: [] } });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));

        expect(await screen.findByRole('alert')).toHaveTextContent(/No column is mapped for: ZIP/);
        expect(screen.getByRole('button', { name: /^Import 0 orders$/ })).toBeDisabled();
    });

    /* ONE PHARMACY SENDS NO COLUMN NAMES, so its columns arrive called A, B
       and C. A screen that just shows those looks like the upload failed,
       and an operator who reads it that way re-uploads instead of mapping.
       It also has to say that row 1 is a delivery: that file used to lose
       its first patient on every import, and the person doing the import is
       the only one who can confirm it no longer does. */
    const headerless = {
        ...preview,
        headerless: true,
        headers: ['A', 'B', 'C', 'D'],
        headerSamples: ['ADA LOVELACE', '1 ANALYTICAL WAY', 'SATX', '78207'],
        mapping: {},
        mappingSource: 'detected',
    };

    it('says a file has no column names rather than showing a bare A, B, C', async () => {
        stub(baseRoutes, { status: 200, body: headerless });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));

        const note = await screen.findByRole('status');
        expect(note).toHaveTextContent(/no column names/i);
        expect(note).toHaveTextContent(/Row 1 is a delivery/i);
        // And it must not claim to have guessed from a header row there isn't.
        expect(screen.queryByText(/Guessed from the header row/i)).not.toBeInTheDocument();
    });

    it('shows a value beside each column letter, so the operator can tell them apart', async () => {
        stub(baseRoutes, { status: 200, body: headerless });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByRole('status');

        const zip = screen.getByLabelText(/^ZIP/);
        expect(zip).toHaveTextContent('D — 78207');
        expect(zip).toHaveTextContent('A — ADA LOVELACE');
    });

    it('leaves the column names alone for the sites that send them', async () => {
        stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');

        expect(screen.getByLabelText(/^ZIP/)).toHaveTextContent('Zip Code');
        expect(screen.getByLabelText(/^ZIP/)).not.toHaveTextContent('—');
        expect(screen.queryByText(/no column names/i)).not.toBeInTheDocument();
    });

    it('says the file was already imported', async () => {
        stub(baseRoutes, { status: 200, body: { ...preview, alreadyImportedListId: 5 } });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        expect(await screen.findByText(/already imported as list 5/)).toBeInTheDocument();
    });

    it('tells a member who cannot import why, and offers no controls', async () => {
        stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport={false} />);
        expect(await screen.findByText(/need the admin role/)).toBeInTheDocument();
        expect(screen.queryByLabelText('Pharmacy')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Review the file' })).not.toBeInTheDocument();
    });

    it('lists recent imports', async () => {
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [{
                id: 3, site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
                serviceDate: '2026-09-14', status: 'released', receivedAt: '2026-09-14T17:00:00.000Z',
                sourceFilename: 'manifest.xlsx', rowCount: 8, orderCount: 5, skippedCount: 3, importedBy: 'admin',
            }],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        const row3 = (await screen.findByText('manifest.xlsx')).closest('tr')!;
        expect(within(row3).getByText('2026-09-14')).toBeInTheDocument();
        expect(within(row3).getByText('5')).toBeInTheDocument();
    });

    it('replaces the whole-list download with a cluster, on every row that has deliveries', async () => {
        /* WHAT WENT AND WHY. This used to assert a download link per row,
           keyed on the list id. Download was the first move in the routine
           this feature exists to end: export the day, paste it into an
           outside assistant, ask for ZIP clusters. So the link came off the
           screen rather than sitting next to its replacement.

           Two lists, one pharmacy, one day -- the case that forced the link
           to be keyed on the list id in the first place. A cluster is keyed
           on the pharmacy and the day instead, because that is what it
           divides, so both rows legitimately offer the same one. */
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [{
                id: 3, site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
                serviceDate: '2026-09-14', status: 'released', receivedAt: '2026-09-14T17:00:00.000Z',
                sourceFilename: 'manifest.xlsx', rowCount: 8, orderCount: 5, skippedCount: 3, importedBy: 'admin',
            }, {
                id: 4, site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
                serviceDate: '2026-09-14', status: 'released', receivedAt: '2026-09-14T19:00:00.000Z',
                sourceFilename: 'second-run.xlsx', rowCount: 2, orderCount: 2, skippedCount: 0, importedBy: 'admin',
            }],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);

        const first = (await screen.findByText('manifest.xlsx')).closest('tr')!;
        const second = (await screen.findByText('second-run.xlsx')).closest('tr')!;

        expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument();
        for (const row of [first, second]) {
            expect(within(row).getByRole('button', {
                name: 'Cluster the 2026-09-14 University Hospital Discharge Pharmacy list between drivers',
            })).toBeInTheDocument();
        }
    });

    /* ───────── once it is clustered, the button is done (21 November)
     *
     * Pressing it twice was never dangerous -- the split offers only
     * unassigned orders and the apply re-reads every id -- but the second
     * press opened a dialog that divided nothing and said so in small
     * print. A button that is plainly finished is a better answer than a
     * live one that does nothing.
     */
    const listRow = (over = {}) => ({
        id: 11, site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
        serviceDate: '2026-09-14', status: 'released', receivedAt: '2026-09-14T17:00:00.000Z',
        sourceFilename: 'wave.xlsx', rowCount: 50, orderCount: 50, skippedCount: 0, importedBy: 'admin',
        ...over,
    });

    const rowOf = async (over = {}) => {
        stub({ ...baseRoutes, 'GET /api/projects/uh/uh/imports': [listRow(over)] });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        return (await screen.findByText('wave.xlsx')).closest('tr')!;
    };

    it('says Clustered instead of offering the button, once nothing is left', async () => {
        const row = await rowOf({ unclusteredCount: 0 });
        expect(within(row).getByText('Clustered')).toBeInTheDocument();
        expect(within(row).queryByRole('button', { name: /^Cluster the/ })).not.toBeInTheDocument();
    });

    it('still offers it on a list nobody has touched', async () => {
        const row = await rowOf({ unclusteredCount: 50 });
        expect(within(row).getByRole('button', { name: /^Cluster the/ })).toBeInTheDocument();
        /* No count on an untouched list: "50 left" of 50 is noise. */
        expect(within(row).queryByText(/left/)).not.toBeInTheDocument();
    });

    it('says how many are left on a list that is half done', async () => {
        /* A dispatcher who clustered two drivers' worth and came back needs
           to see there is more, without re-clustering the day to find out.
           An unadorned button looks identical to an untouched list. */
        const row = await rowOf({ unclusteredCount: 12 });
        expect(within(row).getByRole('button', { name: /^Cluster the/ })).toHaveTextContent('12 left');
    });

    it('leaves the button live when the server is too old to say', async () => {
        /* A deployed bundle can be newer than the server for a minute, and
           a missing field is "cannot tell", not "nothing left". Reading
           undefined as zero would grey out every button on the screen. */
        const row = await rowOf({});
        expect(within(row).getByRole('button', { name: /^Cluster the/ })).toBeInTheDocument();
        expect(within(row).queryByText('Clustered')).not.toBeInTheDocument();
    });

    it('offers no cluster on a list that created no deliveries', async () => {
        /* A file can import nothing at all -- every row a duplicate, or
           every row blocked. The row stays, so the morning is on the
           record, but there is nothing behind it to divide. */
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [{
                id: 9, site: { id: 7, code: 'discharge', name: 'University Hospital Discharge Pharmacy' },
                serviceDate: '2026-09-14', status: 'released', receivedAt: '2026-09-14T17:00:00.000Z',
                sourceFilename: 'all-dupes.xlsx', rowCount: 4, orderCount: 0, skippedCount: 4, importedBy: 'admin',
            }],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        const row = (await screen.findByText('all-dupes.xlsx')).closest('tr')!;
        expect(within(row).queryByRole('button', { name: /^Cluster the/ })).not.toBeInTheDocument();
    });
    /* ───────── the preview and the import disagreeing (28 October 2026) */

    const previewed = async () => {
        const r = stub(baseRoutes);
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        await screen.findByText('Daily list import');
        fireEvent.change(screen.getByLabelText('Pharmacy'), { target: { value: '7' } });
        pickFile();
        fireEvent.click(screen.getByRole('button', { name: 'Review the file' }));
        await screen.findByText('1 of 3 rows will be imported');
        return r;
    };

    it('REFUSES TO IMPORT once a column has moved under the preview', async () => {
        /* Changing a column updates what the commit sends but does not
           re-run the preview, so the table on screen stops describing what
           would be created. Confirming one thing and importing another is
           the whole failure: with ZIP or Recipient name pointed at the
           wrong column it is a list of deliveries to the wrong addresses,
           approved against a preview of the right ones. */
        await previewed();
        expect(screen.getByRole('button', { name: /^Import \d+ orders$/ })).toBeEnabled();

        fireEvent.change(screen.getByLabelText(/^ZIP/), { target: { value: 'Address 1' } });

        expect(screen.getByRole('button', { name: /^Import \d+ orders$/ })).toBeDisabled();
        expect(screen.getByText(/columns have changed since this preview was read/i)).toBeInTheDocument();
    });

    it('points at the control that fixes it rather than just refusing', async () => {
        await previewed();
        fireEvent.change(screen.getByLabelText(/^ZIP/), { target: { value: 'Address 1' } });
        /* The warning names the control, and the control is right there.
           Both, because a refusal with no way forward is worse than the
           bug it prevents. */
        expect(screen.getByRole('status')).toHaveTextContent('Re-read with these columns');
        expect(screen.getByRole('button', { name: 'Re-read with these columns' })).toBeEnabled();
    });

    it('lets the import through again once the preview is re-read', async () => {
        await previewed();
        fireEvent.change(screen.getByLabelText(/^ZIP/), { target: { value: 'Address 1' } });
        fireEvent.click(screen.getByRole('button', { name: 'Re-read with these columns' }));

        /* The stub answers with the same preview, whose mapping becomes the
           new baseline -- which is exactly what the server does. */
        await waitFor(() => {
            expect(screen.getByRole('button', { name: /^Import \d+ orders$/ })).toBeEnabled();
        });
        expect(screen.queryByText(/columns have changed/i)).not.toBeInTheDocument();
    });

    it('does not cry change when a column is put back the way it was', async () => {
        /* The fingerprint is sorted for this: JSON.stringify follows
           insertion order, so unmapping and remapping the same column read
           as a change and demanded a re-read that would do nothing. */
        await previewed();
        const zip = screen.getByLabelText(/^ZIP/);
        fireEvent.change(zip, { target: { value: '' } });
        expect(screen.getByRole('button', { name: /^Import \d+ orders$/ })).toBeDisabled();

        fireEvent.change(zip, { target: { value: 'Zip Code' } });
        expect(screen.getByRole('button', { name: /^Import \d+ orders$/ })).toBeEnabled();
    });

    it('names the person who uploaded a list, not their username', async () => {
        /* A pharmacy counter's username is an address. */
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [{
                id: 4, site: { id: 9, code: 'green', name: 'University Health Robert B. Green Pharmacy' },
                serviceDate: '2026-10-28', status: 'released', receivedAt: '2026-10-28T17:00:00.000Z',
                sourceFilename: 'green.csv', rowCount: 8, orderCount: 8, skippedCount: 0,
                importedBy: 'dana.whitfield@example.com', importedByName: 'Dana Whitfield',
            }],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        const row4 = (await screen.findByText('green.csv')).closest('tr')!;
        expect(within(row4).getByText('Dana Whitfield')).toBeInTheDocument();
        expect(within(row4).queryByText('dana.whitfield@example.com')).not.toBeInTheDocument();
    });

    it('falls back to the username when a server sends no name', async () => {
        /* A deployed bundle can be newer than the server for a minute. */
        stub({
            ...baseRoutes,
            'GET /api/projects/uh/uh/imports': [{
                id: 5, site: { id: 9, code: 'green', name: 'University Health Robert B. Green Pharmacy' },
                serviceDate: '2026-10-28', status: 'released', receivedAt: '2026-10-28T17:00:00.000Z',
                sourceFilename: 'older.csv', rowCount: 1, orderCount: 1, skippedCount: 0, importedBy: 'uh.green',
            }],
        });
        render(<ListImport projectCode="uh" timezone="America/Chicago" canImport />);
        const row5 = (await screen.findByText('older.csv')).closest('tr')!;
        expect(within(row5).getByText('uh.green')).toBeInTheDocument();
    });
});
