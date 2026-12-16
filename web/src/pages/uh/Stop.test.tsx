/* The stop screen.

   What is worth testing here is not the layout, it is the small set of rules
   that decide whether a delivery record is worth anything in a dispute:
   a doorstep drop is not offered at all when the medication needs a signature,
   a delivery cannot be recorded without both a name and a signature, a dry run
   needs a reason for every item, and the photo reaches the bucket before the
   delivery is claimed. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, createEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { Stop } from './Stop';
import { AuthProvider } from '../../app/auth';
import { mockFetch } from '../../test/setup';
import { IDBFactory } from 'fake-indexeddb';
import { enqueue, queued, rejections, resetOutboxForTests } from '../../lib/outbox';

const session = { id: 4, username: 'ada.courier', name: 'Ada Courier', role: 'driver', route: null };
const projects = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'courier' }];

const ORDER = '/api/projects/uh/uh/orders/21';

const order = (over: Record<string, unknown> = {}) => ({
    id: 21,
    recipientName: 'Ines Vargas',
    recipientPhone: '210-555-0134',
    address: '1200 Encanto Street',
    city: 'San Antonio',
    zip: '78215',
    status: 'picked_up',
    serviceType: 'stat',
    dueAt: '2026-09-12T18:00:00.000Z',
    arrivedAt: null,
    deliveryNotes: '',
    signatureRequired: false,
    packages: [
        { id: 51, description: 'Oral solids', quantity: 2, signatureRequired: false, outcome: 'pending' },
    ],
    ...over,
});

/* A contract that allows a doorstep drop, for the tests about the mechanism
   rather than about the prohibition. */
const DOORSTEP_ALLOWED = {
    'GET /api/projects/uh/settings': { settings: { delivery: { personalHandoverOnly: false } } },
};

const routes = (over: Record<string, unknown> = {}) => ({
    'GET /api/session': session,
    'GET /api/me/projects': projects,
    'GET /api/projects/uh/uh/files/status/check': { available: true, reason: '' },
    /* Addendum 2 clause 4: University Health forbid leaving a package
       unattended, so the default here is the contract the product actually
       runs under. The tests that exercise the doorstep flow turn it off,
       because the capability still exists for a contract that permits one. */
    'GET /api/projects/uh/settings': { settings: { delivery: { personalHandoverOnly: true } } },
    [`GET ${ORDER}`]: order(),
    /* ── THE TAP RECORDS, SO EVERY RENDER NEEDS THESE (16 December 2026).
     *
     * "Handed over" and "Could not deliver" post the outcome before the
     * form opens. Without a default here every test that opens a form would
     * be exercising the failure path instead, and no form would appear.
     * Tests that care what was sent override them. */
    [`POST ${ORDER}/deliver`]: { status: 201, body: { status: 'delivered' } },
    [`POST ${ORDER}/attempt`]: { status: 201, body: { status: 'failed' } },
    [`POST ${ORDER}/doorstep`]: { status: 201, body: { status: 'delivered' } },
    [`POST ${ORDER}/proof`]: { status: 201, body: { status: 'delivered', filled: [] } },
    ...over,
});

/* ── OPENING A FORM IS ASYNCHRONOUS NOW, and absorbing that is the whole
 * job of these two helpers.
 *
 * The tap sends the outcome and the form appears when the answer comes
 * back, so a `fireEvent.click` followed immediately by `getByLabelText`
 * reads the menu it has just left. Waiting on the heading is the honest
 * signal: that heading is rendered by the branch under test and by nothing
 * else on this screen.
 */
async function openHandover() {
    fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));
    await screen.findByRole('heading', { name: 'Handed over' });
}

async function openCouldNotDeliver() {
    fireEvent.click(screen.getByRole('button', { name: 'Could not deliver' }));
    await screen.findByRole('heading', { name: 'Could not deliver' });
}

async function openLeftAtTheDoor() {
    fireEvent.click(await screen.findByRole('button', { name: 'Left at the door' }));
    await screen.findByLabelText(/Photo of where you left it/);
}

/* Where the router thinks we are. The screen navigates on its own now --
   a second attempt lands on the delivery it created -- and "did it go
   there" is the assertion, not "did it call something". */
function LocationProbe() {
    const at = useLocation();
    return (
        <>
            <span data-testid="location">{at.pathname}</span>
            <span data-testid="search">{at.search}</span>
        </>
    );
}

function renderStop(r: Record<string, unknown> = routes()) {
    const mocked = mockFetch(r);
    render(
        <MemoryRouter initialEntries={['/projects/uh/orders/21/stop']}>
            <AuthProvider>
                <LocationProbe />
                <Routes><Route path="/projects/:code/orders/:orderId/stop" element={<Stop />} /></Routes>
            </AuthProvider>
        </MemoryRouter>,
    );
    return mocked;
}

/** Draw on the pad. jsdom has no layout and no PointerEvent, so the box is
 *  given a size and the coordinates are put on the event by hand. */
/* THE RECIPIENT'S PAD IS GONE from the deliver screen (17 October): the
   pharmacy's form is signed on paper and photographed, so asking for a
   scrawl on glass too was asking one person to sign twice. These tests
   now prove the handover the way the screen does.

   Kept as a helper rather than inlined, because the courier's own
   countersignature on a controlled handover IS still drawn and uses the
   same pointer dance. */
/* THERE IS ONLY ONE BRANCH, AND SINCE 15 DECEMBER IT IS NOT REQUIRED.
   This used to type a reason instead of attaching a photograph, because the
   server took either; then the reason branch went and the photograph was the
   only proof. Now neither is demanded -- the delivery records on the typed
   name alone.

   The helper stays, and most tests still call it, because a delivery WITH
   its photograph is still the ordinary case and still the one whose plumbing
   can break. Tests that specifically exercise the bare delivery say so by
   not calling it. */
function proveHandover() {
    attachForm();
}

function attachForm() {
    const input = screen.getByLabelText(/Photo of the signed form/) as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], 'form.jpg', { type: 'image/jpeg' });
    fireEvent.change(input, { target: { files: [file] } });
}

/** The three steps the uploader takes, so a photo test can reach a bucket. */
const fileRoutes = {
    'POST /api/projects/uh/uh/files': { id: 99, upload: { url: 'https://bucket.test/put', method: 'PUT', headers: {} } },
    'PUT https://bucket.test/put': { ok: true },
    'POST /api/projects/uh/uh/files/99/stored': { ok: true },
};

function drawOn(label: string) {
    const pad = screen.getByRole('application', { name: label });
    pad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
    if (!pad.setPointerCapture) pad.setPointerCapture = () => {};
    pad.releasePointerCapture = () => {};
    const point = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', clientX: number, clientY: number) => {
        const evt = (createEvent as unknown as Record<string, (el: Element, init: object) => Event>)[type]!(pad, { pointerId: 1 });
        Object.defineProperty(evt, 'clientX', { value: clientX });
        Object.defineProperty(evt, 'clientY', { value: clientY });
        fireEvent(pad, evt);
    };
    point('pointerDown', 20, 50);
    point('pointerMove', 80, 20);
    point('pointerMove', 140, 60);
    point('pointerUp', 140, 60);
}

const sign = () => drawOn('Recipient signature');

const bodyOf = (fn: ReturnType<typeof mockFetch>['fn'], key: string) => {
    const call = fn.mock.calls.find(([url, init]) => `${((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase()} ${String(url)}` === key);
    return JSON.parse(String((call?.[1] as RequestInit).body));
};

const setOnline = (online: boolean) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
};

beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    resetOutboxForTests();
    setOnline(true);
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: { getCurrentPosition: (ok: PositionCallback) => ok({ coords: { latitude: 29.5, longitude: -98.6 } } as GeolocationPosition) },
    });
});

describe('Stop', () => {
    it('asks for the arrival on its own, because that is the time that is measured', async () => {
        const { fn } = renderStop({ ...routes(), [`POST ${ORDER}/arrive`]: { status: 201, body: { status: 'arrived' } } });
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.click(screen.getByRole('button', { name: 'I have arrived' }));
        await waitFor(() => expect(screen.getByText('Arrival recorded.')).toBeInTheDocument());
        // The position goes with it: Scope 1.2.8 wants where the courier was.
        expect(bodyOf(fn, `POST ${ORDER}/arrive`)).toMatchObject({ lat: 29.5, lng: -98.6 });
    });

    /* ───────────────────────────────── the call, 4 November 2026
     *
     * It was a card of its own in the sheet, under the panel. Two costs:
     * it took a full row away from the three endings a driver came here
     * to choose between, and it sat apart from the one thing that says
     * who would answer it. Ringing somebody is a thing you do to a
     * person, so it belongs beside their name. */

    it('puts the call beside the name, as something a thumb can hit', async () => {
        renderStop();
        const panel = await screen.findByRole('group', { name: 'This delivery' });
        const call = within(panel).getByRole('link', { name: /Call Ines Vargas/ });
        expect(call).toHaveAttribute('href', 'tel:210-555-0134');
    });

    it('names who is being rung, because "Call" on its own names nobody', async () => {
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.getByRole('link', { name: 'Call Ines Vargas on 210-555-0134' })).toBeInTheDocument();
    });

    it('does not print the number beside the button that dials it', async () => {
        /* The button is the whole of it. This panel does not scroll away
           while the form below is filled in, so a line repeating what the
           control beside it already carries is a line the form never gets.
           One action, one control. */
        renderStop();
        const panel = await screen.findByRole('group', { name: 'This delivery' });
        expect(within(panel).queryByText('210-555-0134')).not.toBeInTheDocument();
        expect(within(panel).getAllByRole('link')).toHaveLength(1);
    });

    it('offers nothing to dial when the pharmacy sent no number', async () => {
        renderStop({ ...routes(), [`GET ${ORDER}`]: order({ recipientPhone: '' }) });
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByRole('link', { name: /^Call / })).not.toBeInTheDocument();
    });

    it('stops asking once the courier has arrived', async () => {
        renderStop({ ...routes(), [`GET ${ORDER}`]: order({ arrivedAt: '2026-09-12T17:40:00.000Z' }) });
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByRole('button', { name: 'I have arrived' })).not.toBeInTheDocument();
    });

    it('does not offer the door when the medication needs a signature', async () => {
        /* Scope 1.2.3 allows a doorstep drop "depending on the medication
           type". A control a courier can see is a control a courier will try,
           so it is absent, not disabled. */
        renderStop({ ...routes(), [`GET ${ORDER}`]: order({ signatureRequired: true }) });
        await screen.findByRole('heading', { name: 'Stop' });

        expect(screen.queryByRole('button', { name: 'Left at the door' })).not.toBeInTheDocument();
        expect(screen.getByText(/cannot be left at the door/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Could not deliver' })).toBeInTheDocument();
    });

    it('does not offer the door when one package of several needs a signature', async () => {
        renderStop({
            ...routes(),
            [`GET ${ORDER}`]: order({
                packages: [
                    { id: 51, description: 'Oral solids', quantity: 1, signatureRequired: false, outcome: 'pending' },
                    { id: 52, description: 'Controlled', quantity: 1, signatureRequired: true, outcome: 'pending' },
                ],
            }),
        });
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByRole('button', { name: 'Left at the door' })).not.toBeInTheDocument();
    });

    it('offers the camera when the pharmacy stamped ID Required', async () => {
        /* FOUND ON A PHONE, 17 OCTOBER. The server refuses a delivery marked
           ID Required without patientIdFileId, and this screen had no way to
           supply one: a courier got a red server error at the door with no
           control to satisfy it. The phone app had the capture; the web
           never got it, which mattered the moment drivers moved to the
           browser because Apple enrolment was late. */
        renderStop(routes({ 'GET /api/projects/uh/uh/orders/21': order({ idRequired: true }) }));
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        expect(screen.getByText(/ID Required/)).toBeInTheDocument();
        expect(screen.getByLabelText(/Photo of the identification/)).toBeInTheDocument();
    });

    it('does not ask for identification when the pharmacy did not', async () => {
        /* A control demanded at every door is one nobody reads. */
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        expect(screen.queryByLabelText(/Photo of the identification/)).not.toBeInTheDocument();
    });

    it('lets a courier choose a photo as well as take one', async () => {
        /* It used to carry capture="environment", which opens the rear
           camera AND removes the choice: no library, no file, one tap and no
           way round it.

           Reported from a real handset on 30 October: the in-page camera
           opened to a black frame and would not show or take anything. That
           sheet belongs to the browser, not to us, and when it misbehaves a
           courier at a door has no second option and the delivery cannot be
           recorded at all.

           Without the attribute the phone offers its own chooser -- Take
           Photo, Photo Library, Browse -- so the camera is still one tap
           away and it is the phone's own camera app rather than an embedded
           sheet. Asserted because the attribute is one word and would come
           back without anybody noticing. */
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        const form = screen.getByLabelText(/Photo of the signed form/);
        expect(form).not.toHaveAttribute('capture');
        /* Still a photo field: the accept list is what keeps a PDF out. */
        expect(form).toHaveAttribute('accept', expect.stringContaining('image/'));
    });

    it('offers no camera of its own: the file chooser is the only way in', async () => {
        /* IT WAS A SECOND DOOR WE BUILT OURSELVES, on 31 October, after a
           courier tapped the field, chose Take Photo and got a black frame.
           The operating system’s chooser turned out to be fine -- on both
           collection and drop-off -- and the extra button sat under the one
           screen a driver uses at a doorstep, confusing it. Removed on
           2 November at the owner’s instruction.

           This is the screen that had two of them, for the form and for the
           identification, so it is the one worth pinning at zero. */
        renderStop(routes({ 'GET /api/projects/uh/uh/orders/21': order({ idRequired: true }) }));
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        expect(screen.queryAllByRole('button', { name: 'Take a picture' })).toHaveLength(0);
        /* And both fields still take a photograph, which is the thing that
           must not have been removed with the button. */
        for (const f of screen.getAllByLabelText(/Photo of/)) {
            expect(f).toHaveAttribute('accept', 'image/*');
        }
    });

    it('names a file the server would refuse, rather than letting it become a four-hundred', async () => {
        /* This field took whatever it was handed and checked nothing, while
           the doorstep field below it validated -- and this is the path every
           ordinary delivery goes down. */
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        /* The name goes in FIRST, deliberately. With it missing the record
           button is disabled for that reason alone, and an assertion about
           the refused file would pass whether the file was refused or not. */
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });

        const field = screen.getByLabelText(/Photo of the signed form/) as HTMLInputElement;
        const docket = new File(['%PDF-1.4'], 'docket.pdf', { type: 'application/pdf' });
        fireEvent.change(field, { target: { files: [docket] } });

        expect(await screen.findByText(/not a photo this app can store/i)).toBeInTheDocument();
        /* AND IT IS NOT HELD ON TO, which is the thing this test is for: a
           PDF must not be sent as the proof of delivery. What changed on 15
           December is the consequence. The button no longer shuts -- the
           courier can still record the handover that happened -- and the
           line beneath it reports the picture as missing, which it is,
           because the refused one was discarded rather than kept. */
        expect(screen.getByRole('button', { name: /Save this/ })).toBeEnabled();
        expect(screen.getByText('No photo of the form.')).toBeInTheDocument();
    });

    it('always offers the signed form, because the signature moved onto paper', async () => {
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        expect(screen.getByLabelText(/Photo of the signed form/)).toBeInTheDocument();
    });

    it('will not record a delivery without a name, and needs nothing else', async () => {
        /* The middle assertion flipped on 15 December 2026. It read
           `expect(submit).toBeDisabled()` after the name went in and before
           the photograph did, which was the gate.

           THE NAME IS STILL WITHHELD FOR, and it is the only thing. Scope
           1.2.8 wants the name of the receiving personnel; no photograph
           reliably yields one, and unlike a photograph it cannot be
           appended afterwards -- /evidence takes pictures, not people. So
           the one irreplaceable field is the one that still holds the
           button. */
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        const submit = screen.getByRole('button', { name: 'Save this' });
        expect(submit).toBeDisabled();
        expect(screen.getByText('Add the printed name.')).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });
        expect(submit).toBeEnabled();

        proveHandover();
        expect(screen.getByRole('button', { name: 'Save this' })).toBeEnabled();
    });

    /* ───────── THE TAP IS THE RECORD (16 December 2026)
     *
     * Reported from a real handset: a driver tapped "Handed over", looked at
     * the form, and the stop still said it had not been delivered. It had
     * not -- the status waited on a typed name, which is a gate that has
     * never produced a name and has produced unrecorded deliveries.
     *
     * These four hold the bargain that replaced it. The first two are the
     * promise: the outcome is down before anything is typed. The last two
     * are the price: a stop left bare says so, every time it is opened.
     */
    it('records the delivery on the tap, before anything is typed', async () => {
        const { fn } = renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();

        const body = bodyOf(fn, `POST ${ORDER}/deliver`);
        expect(body).toBeDefined();
        /* NOTHING IN IT. Not an empty name, not a null -- the server tells
           "not given yet" from "a client with a bug" by absence, and the
           schema is written round that. */
        expect(body.signedName).toBeUndefined();
        /* And the driver is standing in front of the form, not back on the
           menu wondering whether the tap did anything. */
        expect(screen.getByLabelText(/Printed name/)).toBeInTheDocument();
    });

    it('records the dry run on the tap, with every package and no reason', async () => {
        const { fn } = renderStop(routes({
            [`GET ${ORDER}`]: order({
                packages: [
                    { id: 51, description: 'Oral solids', quantity: 1, signatureRequired: false, outcome: 'pending' },
                    { id: 52, description: 'Refrigerated', quantity: 1, signatureRequired: false, outcome: 'pending' },
                ],
            }),
        }));
        await screen.findByRole('heading', { name: 'Stop' });
        await openCouldNotDeliver();

        /* EVERY package, not an empty list: the door failed for all of them
           until somebody says otherwise, and the server needs to know which
           items the dry run covers to bill it. */
        expect(bodyOf(fn, `POST ${ORDER}/attempt`).packages).toEqual([
            { packageId: 51, reasonCode: '', note: '' },
            { packageId: 52, reasonCode: '', note: '' },
        ]);
    });

    it('chases a delivery that nobody is recorded as having taken', async () => {
        renderStop(routes({
            [`GET ${ORDER}`]: order({
                status: 'delivered', receivedBy: '', arrivedAt: '2026-09-12T17:40:00.000Z',
            }),
        }));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.getByText(/Nobody is recorded as having taken this/)).toBeInTheDocument();

        /* And the way to fix it is one tap from the warning, not buried
           behind the photograph controls below it. */
        fireEvent.click(screen.getByRole('button', { name: 'Add the name' }));
        expect(await screen.findByLabelText(/Printed name/)).toBeInTheDocument();
    });

    it('chases a dry run with no reason, and says why it matters', async () => {
        renderStop(routes({
            [`GET ${ORDER}`]: order({
                status: 'failed', failureReason: '', arrivedAt: '2026-09-12T17:40:00.000Z',
            }),
        }));
        await screen.findByRole('heading', { name: 'Not delivered' });
        /* THE BILLING SENTENCE IS THE POINT. "Add a reason" is a chore; "it
           is billed either way" is why a driver at the end of a round does
           it. A reason never given leaves an invoice line that appears
           under no heading in University Health's own failure report. */
        expect(screen.getByText(/billed either way/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Give the reason' })).toBeInTheDocument();
    });

    it('offers no way out of the form, because there is nothing to come out of', async () => {
        /* IT HAD ONE UNTIL 16 DECEMBER: "Leave it for now", with a line
         * saying the delivery stayed recorded with nobody's name on it.
         * Removed on instruction, and the reasoning is worth keeping
         * because the button read as the careful choice.
         *
         * It escaped nothing. The outcome was recorded by the tap before
         * this form opened, so the button was a second and softer way to
         * finish, sitting directly under the one the driver came here to
         * press. A driver with nothing to add leaves by the tab bar, and
         * the stop chases itself the next time it is opened.
         *
         * "Back" IS ASSERTED ABSENT TOO, and that is the half worth a test:
         * it is still rendered when this form is deciding the outcome, so a
         * condition flipped the wrong way would put a control here that
         * reads as "undo" on a delivery that cannot be undone. */
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        expect(screen.queryByRole('button', { name: /Leave it for now/ })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
        expect(screen.queryByText(/stays recorded with no name against it/)).toBeNull();
    });

    it('does not nag a doorstep delivery for a name nobody ever gave', async () => {
        /* A LIVE DEFECT FOR THE FEW HOURS BETWEEN TWO CHANGES, and the
         * reason this test exists at all.
         *
         * /doorstep writes `received_by = ''` on purpose: nobody took it.
         * The chase added with the handover read that as "nobody is
         * recorded as having taken this" and nagged every doorstep delivery
         * ever recorded for the name of a person who, by definition, does
         * not exist -- which is how a warning becomes wallpaper and the
         * real ones stop being read.
         *
         * The reason is what tells them apart, and every doorstep row
         * written before 16 December has one, because it was compulsory
         * until then. */
        renderStop(routes({
            [`GET ${ORDER}`]: order({
                status: 'delivered',
                receivedBy: '',
                noSignatureReason: 'Nobody answered, left inside the screen door',
                arrivedAt: '2026-09-12T17:40:00.000Z',
            }),
        }));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.queryByText(/Nobody is recorded as having taken this/)).toBeNull();
    });

    it('sends the bare delivery when there is no photograph to send', async () => {
        /* THE WHOLE CHANGE, from the courier's side. No file routes are
           provided to this render on purpose: if the screen tried to put
           anything in a bucket the request would go unmatched and the test
           would fail rather than quietly pass. */
        const { fn } = renderStop(routes({
            [`POST ${ORDER}/deliver`]: { status: 201, body: { status: 'delivered' } },
        }));
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save this' }));

        /* ── TWO REQUESTS NOW, AND WHICH CARRIES WHAT IS THE POINT.
         *
         * The tap recorded the handover with nothing in it; this is the
         * name arriving afterwards. Asserting the DELIVERY is bare is the
         * half that would otherwise rot silently: a client that quietly
         * went back to sending the name with the outcome would still make
         * every other assertion here pass. */
        const tap = bodyOf(fn, `POST ${ORDER}/deliver`);
        expect(tap.signedName).toBeUndefined();
        /* Absent, not null and not zero. The server skips the file checks
           on `undefined`, and a nulled key would claim a photograph slot
           that nothing fills. */
        expect(tap.courierFormFileId).toBeUndefined();

        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/proof`)).toBeDefined());
        const proof = bodyOf(fn, `POST ${ORDER}/proof`);
        expect(proof.signedName).toBe('Ines Vargas');
        expect(proof.courierFormFileId).toBeUndefined();
    });

    it('records an ID Required delivery with no identification photograph', async () => {
        /* The costliest half of the 15 December change, asserted from the
           screen as well as the route. The warning stays on the page -- the
           pharmacy's instruction did not change -- and the button no longer
           waits for it to be satisfied. */
        const { fn } = renderStop(routes({
            [`GET ${ORDER}`]: order({ idRequired: true }),
            [`POST ${ORDER}/deliver`]: { status: 201, body: { status: 'delivered' } },
        }));
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });

        expect(screen.getByText(/ID Required/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Save this' })).toBeEnabled();
        /* Both sentences land in one node -- `detail` joins them -- so this
           matches within it rather than demanding it stand alone. */
        expect(screen.getByText(/No photo of the form\. No photo of the identification\./))
            .toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Save this' }));
        await waitFor(() => {
            expect(fn.mock.calls.some(([url, init]) =>
                String(url).endsWith('/deliver') && init?.method === 'POST')).toBe(true);
        });
    });

    it('sends the photographed form as the proof, and nothing else', async () => {
        const { fn } = renderStop({ ...routes(), ...fileRoutes, [`POST ${ORDER}/deliver`]: { status: 201, body: { status: 'delivered' } } });
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });
        attachForm();
        fireEvent.click(screen.getByRole('button', { name: 'Save this' }));

        /* THROUGH THE QUEUE, EVEN ON FULL SIGNAL. A photograph has to reach
           the bucket before the delivery that references it, so the entry is
           queued and drained immediately rather than posted inline. The
           screen says so -- as a plain confirmation, because with a signal
           the queue drains in well under a second and there is nothing the
           driver has to do about it. */
        await waitFor(() => expect(screen.getByText('Order status sent to dispatch.')).toBeInTheDocument());
        /* ON /proof, NOT ON /deliver. The handover went down on the tap with
           nothing attached; the photograph and the name travel together
           afterwards, through the same queue and in the same entry. */
        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/proof`)).toBeDefined());
        const body = bodyOf(fn, `POST ${ORDER}/proof`);
        expect(body.signedName).toBe('Ines Vargas');
        /* THE PHOTOGRAPH IS THE PROOF, AND THE ONLY THING SENT.
           `strokes: []` used to ride along so the column kept its shape.
           Nothing draws a delivery signature any more, so sending an empty
           array every time was a field that could only ever be empty --
           and a reader of the request could not tell "captured nothing"
           from "cannot capture". It is absent now; the server defaults it. */
        expect(body.courierFormFileId).toBe(99);
        expect(body.strokes).toBeUndefined();
        /* And no reason, because there WAS a form. A reason beside a
           photograph would be a contradiction in the record. */
        expect(body.noSignatureReason).toBeUndefined();
    });

    it('needs a reason for every item before a dry run can be recorded', async () => {
        // The contract bills a dry run per item, so the reason is what the
        // invoice line rests on.
        renderStop({
            ...routes(),
            [`GET ${ORDER}`]: order({
                packages: [
                    { id: 51, description: 'Oral solids', quantity: 1, signatureRequired: false, outcome: 'pending' },
                    { id: 52, description: 'Refrigerated', quantity: 1, signatureRequired: false, outcome: 'pending' },
                ],
            }),
        });
        await screen.findByRole('heading', { name: 'Stop' });
        await openCouldNotDeliver();

        const submit = screen.getByRole('button', { name: 'Save the reason' });
        expect(submit).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Reason for package 51'), { target: { value: 'no_access' } });
        expect(submit).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Reason for package 52'), { target: { value: 'refused' } });
        expect(submit).toBeEnabled();
    });

    it('makes "something else" say what happened', async () => {
        const { fn } = renderStop({ ...routes(), [`POST ${ORDER}/attempt`]: { status: 201, body: { status: 'failed' } } });
        await screen.findByRole('heading', { name: 'Stop' });
        await openCouldNotDeliver();
        fireEvent.change(screen.getByLabelText('Reason for package 51'), { target: { value: 'other' } });

        expect(screen.getByRole('button', { name: 'Save the reason' })).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Note for package 51'), { target: { value: 'Building was locked and the gate code failed' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save the reason' }));

        await waitFor(() => expect(screen.getByText('Successful. Proceed to your next stop.')).toBeInTheDocument());
        /* The tap sent every package with a blank code; this is the reason
           arriving. Both are asserted, because a client that went back to
           holding the dry run until a reason was chosen would still satisfy
           the second one on its own. */
        expect(bodyOf(fn, `POST ${ORDER}/attempt`).packages).toEqual([
            { packageId: 51, reasonCode: '', note: '' },
        ]);
        expect(bodyOf(fn, `POST ${ORDER}/proof`).packages).toEqual([
            { packageId: 51, reasonCode: 'other', note: 'Building was locked and the gate code failed' },
        ]);
    });

    it('puts the photo in the bucket before it claims the delivery', async () => {
        /* If the delivery were claimed first, a failed upload would leave a
           doorstep drop on the record with no photo behind it. */
        const { fn, calls } = renderStop({
            ...routes(),
            ...DOORSTEP_ALLOWED,
            'POST /api/projects/uh/uh/files': {
                status: 201,
                body: { id: 9, upload: { method: 'PUT', url: 'https://bucket.example/put?sig=x', headers: { 'Content-Type': 'image/jpeg' } } },
            },
            'PUT https://bucket.example/put?sig=x': {},
            'POST /api/projects/uh/uh/files/9/stored': { id: 9, status: 'stored' },
            [`POST ${ORDER}/doorstep`]: { status: 201, body: { status: 'delivered', photoFileId: 9 } },
        });
        await screen.findByRole('heading', { name: 'Stop' });
        await openLeftAtTheDoor();

        const photo = new File(['pretend jpeg bytes'], 'door.jpg', { type: 'image/jpeg' });
        fireEvent.change(screen.getByLabelText(/Photo of where you left it/), { target: { files: [photo] } });
        fireEvent.change(screen.getByLabelText(/Why nobody signed/), { target: { value: 'Nobody answered, left inside the screen door' } });
        fireEvent.click(screen.getByRole('button', { name: 'Record the delivery' }));

        /* A doorstep delivery always goes through the offline queue: the photo
           has to be in the bucket before the delivery is claimed, and that is
           the queue's job whether or not there is signal right now.

           AND IT STILL DECIDES ITS OWN OUTCOME, where the handover and the
           dry run stopped doing so on 15 and 16 December. The picture and
           the reason are the only evidence this outcome has, so they travel
           with it. See the Doorstep schema in stop.ts. */
        await waitFor(() => expect(screen.getByText('Order status sent to dispatch.')).toBeInTheDocument());
        const expected = ['POST /api/projects/uh/uh/files', 'PUT https://bucket.example/put?sig=x', 'POST /api/projects/uh/uh/files/9/stored', `POST ${ORDER}/doorstep`];
        await waitFor(() => expect(calls.filter((c) => expected.includes(c))).toEqual(expected));
        expect(bodyOf(fn, `POST ${ORDER}/doorstep`)).toMatchObject({ fileId: 9, noSignatureReason: 'Nobody answered, left inside the screen door' });
    });

    it('does not offer a doorstep drop on a contract that forbids one', async () => {
        /* ADDENDUM 2 CLAUSE 4. The server refuses the endpoint outright.
           Without this the screen would still show the button, and a courier
           would photograph a porch, type a reason, submit, and be told no,
           having already put the package down. */
        renderStop(routes());
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByRole('button', { name: 'Left at the door' })).not.toBeInTheDocument();
        /* The two that remain are the two the contract allows. */
        expect(screen.getByRole('button', { name: 'Handed over' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Could not deliver' })).toBeInTheDocument();
    });

    it('fails closed when it cannot read the contract', async () => {
        /* Refusing a doorstep that was allowed is a phone call. Recording one
           that was forbidden is a breach of the contract. */
        renderStop({ ...routes(), 'GET /api/projects/uh/settings': { status: 500, body: { error: 'nope' } } });
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByRole('button', { name: 'Left at the door' })).not.toBeInTheDocument();
    });

    it('says so rather than pretending when photo storage is not switched on', async () => {
        renderStop({
            ...routes(),
            ...DOORSTEP_ALLOWED,
            'GET /api/projects/uh/uh/files/status/check': { available: false, reason: 'S3 is not configured' },
        });
        await screen.findByRole('heading', { name: 'Stop' });
        await openLeftAtTheDoor();

        expect(await screen.findByText(/photo storage is not switched on yet/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Record the delivery' })).toBeDisabled();
    });

    it('shows the server refusal instead of a generic failure', async () => {
        const { fn } = renderStop({
            ...routes(),
            ...fileRoutes,
            [`POST ${ORDER}/deliver`]: { status: 409, body: { error: 'A delivered order cannot be delivered again', code: 'transition.invalid' } },
        });
        await screen.findByRole('heading', { name: 'Stop' });
        /* ── THE REFUSAL NOW ARRIVES ON THE TAP, which is where the record
         * is made, so this no longer opens the form first: it IS the tap.
         *
         * The driver must not be walked into a name field for a handover
         * that was refused -- they would type a name, save it, and be told
         * no a second time with no idea which no was which. The menu stays,
         * the server's own words are shown, and nothing was recorded. */
        fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));

        /* IN THE SERVER'S OWN WORDS, which is what this test is named for.
           A bare tap carries no photograph, so there is nothing that has to
           reach a bucket first and the outbox sends it inline: the refusal
           comes straight back and is shown, rather than becoming a rejected
           queue entry nobody reads or the house sentence "That did not
           save. Try again." */
        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/deliver`)).toBeDefined());
        expect(await screen.findByText(/A delivered order cannot be delivered again/)).toBeInTheDocument();
        /* AND NOTHING WAS RECORDED, so the driver is not walked into a name
           field for a handover that was refused: they would fill it in, save
           it, and be told no a second time with no way to tell which no was
           which. */
        expect(screen.queryByRole('heading', { name: 'Handed over' })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Handed over' })).toBeInTheDocument();
    });

    it('accepts the delivery with no signal and says it is on the phone', async () => {
        /* A courier in a stairwell has still made the delivery. Being told to
           check their signal means doing it again later from memory, or not
           at all. */
        setOnline(false);
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });
        proveHandover();
        fireEvent.click(screen.getByRole('button', { name: 'Save this' }));

        await waitFor(() => expect(screen.getByText(/Saved on this phone/)).toBeInTheDocument());
        const waiting = await queued();
        /* The handover first and bare, the name behind it. Same argument as
           the dry run below: the delivery survives a phone that never finds
           signal again, and only the paperwork is at risk. */
        expect(waiting).toHaveLength(2);
        expect(waiting[0]).toMatchObject({ orderId: 21, label: expect.stringContaining('Delivery for Ines Vargas') });
        expect(waiting[0]!.body).not.toMatchObject({ signedName: 'Ines Vargas' });
        expect(waiting[1]!.url).toContain('/proof');
        expect(waiting[1]!.body).toMatchObject({ signedName: 'Ines Vargas' });

        // And the stop stops offering an outcome it has already been given.
        expect(screen.getByRole('heading', { name: 'Recorded' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Handed over' })).not.toBeInTheDocument();
        /* One statement, not two. The alert above already said where it
           went; the card under it is a receipt and a way back. */
        expect(screen.queryByText(/What you saved is recorded/)).toBeNull();
        expect(screen.getByRole('link', { name: 'Back to your list' })).toBeInTheDocument();
    });

    it('says what the record is in one word, with no paragraph under it', async () => {
        /* It opened as a wall of prose: a sentence under the heading, a
           sentence under every button, and "second attempt" twice. A
           driver at a door reads none of it. */
        renderStop({ ...routes(), [`GET ${ORDER}`]: order({ status: 'failed', arrivedAt: '2026-09-12T17:40:00.000Z' }) });
        await screen.findByRole('heading', { name: 'Not delivered' });

        expect(screen.queryByText(/second attempt/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/reattempt/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/stays on the record/i)).not.toBeInTheDocument();
    });

    it('offers nothing to RECORD on a stop that is already finished', async () => {
        renderStop({ ...routes(), [`GET ${ORDER}`]: order({ status: 'delivered', arrivedAt: '2026-09-12T17:40:00.000Z' }) });
        await screen.findByRole('heading', { name: 'Stop' });

        expect(screen.getByRole('heading', { name: 'Delivered' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Handed over' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Could not deliver' })).not.toBeInTheDocument();
    });

    /* ─────────────────────────────────────────────────────────────────────
     * AMENDING A STOP THAT ALREADY HAS AN OUTCOME (4 November 2026).
     *
     * This screen said "Finished" and offered a link back to the round, and
     * the run list did not link to a finished stop at all. Two things
     * happen often enough that the gate cost more than it protected: a
     * photograph of the signed form that came out blurred, and a dry run
     * where the patient rang the pharmacy back and the driver got there
     * again an hour later. Both were a telephone call to somebody holding
     * the admin role, or went unrecorded.
     *
     * The server has had both routes since 4 November and so has the Expo
     * app. Nobody was reaching them: the drivers are on the web.
     *
     * The property every one of these is testing: the picture can be
     * replaced and the outcome cannot.
     * ───────────────────────────────────────────────────────────────────── */

    const finished = (status: string, over: Record<string, unknown> = {}) => ({
        ...routes(),
        [`GET ${ORDER}`]: order({ status, arrivedAt: '2026-09-12T17:40:00.000Z', ...over }),
    });

    it('lets a driver add a better photograph of a delivery already recorded', async () => {
        renderStop(finished('delivered'));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.getByRole('button', { name: 'Replace the signed form' })).toBeInTheDocument();
    });

    it('asks for the identification separately, where the pharmacy stamped it', async () => {
        renderStop(finished('delivered', { idRequired: true }));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.getByRole('button', { name: 'Replace the ID photo' })).toBeInTheDocument();
    });

    it('does not ask for identification on a delivery that never needed it', async () => {
        renderStop(finished('delivered'));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.queryByRole('button', { name: 'Replace the ID photo' })).not.toBeInTheDocument();
    });

    /* ─────────────────────────────────────────────────────────────────
       THE UPLOAD THAT FINISHES THE DELIVERY.

       Asked for on 11 December 2026. A courier writes a stop off, the
       patient rings the pharmacy back, the courier returns and hands the
       medication over -- and photographs the signed form, because that is
       what proves a delivery here. 82 failed stops between 1 November and
       10 December carried such a form while staying failed.

       THIS SCREEN IS THE HALF THAT MATTERS, and the comment above says
       why: the failed-to-delivered transition has existed since 19
       November, the Expo app has had buttons for it since 4 November, and
       the drivers are on the web. A route nothing calls is nothing. So the
       name is asked for where the photograph is chosen.

       A NAME IS WHAT MAKES IT A DELIVERY (Scope 1.2.8), which is also why
       the field is optional: a courier replacing a blurred picture on a
       stop that really did fail must not be made to name a handover that
       never happened. */
    /* Its own file, not the `picture` helper further down: that one lives
       in a nested describe this block is not inside. */
    const formPhoto = () => new File([new Uint8Array([1, 2, 3])], 'form.jpg', { type: 'image/jpeg' });

    const pickForm = () => {
        fireEvent.click(screen.getByRole('button', { name: 'Replace the signed form' }));
        fireEvent.change(screen.getByLabelText(/The signed form/), { target: { files: [formPhoto()] } });
    };

    it('asks who received it when the form lands on a failed stop', async () => {
        renderStop(finished('failed'));
        await screen.findByRole('heading', { name: 'Not delivered' });
        pickForm();
        expect(screen.getByLabelText(/Who received it/)).toBeInTheDocument();
    });

    it('does not ask on a delivery already recorded, where it is only a better picture', async () => {
        renderStop(finished('delivered'));
        await screen.findByRole('heading', { name: 'Delivered' });
        pickForm();
        expect(screen.queryByLabelText(/Who received it/)).not.toBeInTheDocument();
    });

    it('sends the name, and labels the button as recording a delivery', async () => {
        const { fn } = renderStop({
            ...finished('failed'),
            ...fileRoutes,
            [`POST ${ORDER}/evidence`]: { status: 201, body: { status: 'delivered', completedDelivery: true } },
        });
        await screen.findByRole('heading', { name: 'Not delivered' });
        pickForm();
        fireEvent.change(screen.getByLabelText(/Who received it/), { target: { value: '  Wendell Marbury  ' } });

        /* The button says which of the two things is about to happen. */
        const submit = screen.getByRole('button', { name: 'Record the delivery' });
        fireEvent.click(submit);

        /* WHAT THE DRIVER ACTUALLY SEES. An upload carries a photograph,
           and outbox.ts queues every post that does -- the picture has to
           reach the bucket before the event -- so `sent` is never true
           here and the screen shows the queued confirmation, not the
           string passed in beside it. Asserting the passed-in wording
           would have been asserting unreachable text. The stop's heading
           is the real feedback, once the queue drains and the order
           reloads. */
        await waitFor(() => expect(
            screen.getByText('Order status sent to dispatch.'),
        ).toBeInTheDocument());
        /* The queue answers before it sends, so the request itself has to
           be waited for rather than assumed present. */
        await waitFor(() => expect(
            fn.mock.calls.some((c) => String(c[0]).endsWith('/evidence')),
        ).toBe(true));
        /* Trimmed: a trailing space is not part of anybody's name. */
        expect(bodyOf(fn, `POST ${ORDER}/evidence`).signedName).toBe('Wendell Marbury');
    });

    it('sends no name when none was given, and keeps the old wording', async () => {
        const { fn } = renderStop({
            ...finished('failed'),
            ...fileRoutes,
            [`POST ${ORDER}/evidence`]: { status: 201, body: { status: 'failed', stillFailed: true } },
        });
        await screen.findByRole('heading', { name: 'Not delivered' });
        pickForm();

        fireEvent.click(screen.getByRole('button', { name: 'Add this photo' }));
        await waitFor(() => expect(
            screen.getByText('Order status sent to dispatch.'),
        ).toBeInTheDocument());
        /* The queue answers before it sends, so the request itself has to
           be waited for rather than assumed present. */
        await waitFor(() => expect(
            fn.mock.calls.some((c) => String(c[0]).endsWith('/evidence')),
        ).toBe(true));
        /* THE POINT OF THIS TEST: no name, no claim of a handover. */
        expect(bodyOf(fn, `POST ${ORDER}/evidence`).signedName).toBeUndefined();
    });

    it('offers the second attempt on a failed stop', async () => {
        renderStop(finished('failed'));
        await screen.findByRole('heading', { name: 'Not delivered' });
        expect(screen.getByRole('button', { name: 'Handed over' })).toBeInTheDocument();
    });

    it('does not offer a second attempt on one that was delivered', async () => {
        /* A delivered stop is finished. Offering to deliver it again is how
           one delivery becomes two on an invoice. */
        renderStop(finished('delivered'));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.queryByRole('button', { name: 'Handed over' })).not.toBeInTheDocument();
    });

    it('offers neither on a cancelled stop', async () => {
        /* Called off before anybody had the package: no handover to
           photograph and no door to have gone back to. The server refuses
           both routes for it, so the screen does not offer them. */
        renderStop(finished('cancelled'));
        await screen.findByRole('heading', { name: 'Cancelled' });
        expect(screen.queryByRole('button', { name: 'Replace the signed form' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Handed over' })).not.toBeInTheDocument();
    });

    it('opens the handover form on the stop they are already standing on', async () => {
        /* ─────────────────────────────────────────────────────────────────
         * THIS USED TO NAVIGATE TO A DELIVERY THE SERVER HAD JUST CREATED.
         *
         * On 18 November that made three orders for one package: the failed
         * original and two complete duplicates, because the button was
         * tapped twice and the server's guard against the second one
         * released as soon as the first was delivered.
         *
         * The same package went to the same door twice and arrived the
         * second time. That is one delivery that took two trips, so the
         * server hands back the SAME id and the form opens where the driver
         * already is -- no navigation, nothing created, and nothing for a
         * second tap to duplicate.
         */
        const { fn } = renderStop({
            ...finished('failed'),
            [`POST ${ORDER}/redeliver`]: { status: 200, body: { id: 21, reattemptOf: null, reopened: true, runId: 7 } },
        });
        await screen.findByRole('heading', { name: 'Not delivered' });

        fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));
        await waitFor(() => expect(fn.mock.calls.some((c) => String(c[0]).endsWith('/redeliver'))).toBe(true));

        await waitFor(() => {
            expect(screen.getByRole('heading', { name: 'Handed over' })).toBeInTheDocument();
        }, { timeout: 5000 });
        /* Still the same stop. A driver who looks up from the form is
           looking at the delivery they came back to, not at a row that did
           not exist a moment ago. */
        expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/orders/21/stop');
        /* ── AND THE DELIVERY IS RECORDED BY THIS TAP TOO (16 December).
         *
         * The driver tapped "Handed over" on a stop they had written off,
         * which is the same statement as tapping it on a live one. It used
         * to open the form and leave the stop failed until they typed a
         * name; `redeliver` moves no status, so without this the one route
         * back to a door was the one that still made them earn it. */
        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/deliver`)).toBeDefined());
        expect(bodyOf(fn, `POST ${ORDER}/deliver`).signedName).toBeUndefined();
    });

    it('still follows a server that creates one, so a deploy does not strand a driver', async () => {
        /* The app in a driver's hand updates when they reload it, and the
           one in the van may not have. An old build answering 201 with a
           new id is followed exactly as it was. */
        const { fn } = renderStop({
            ...finished('failed'),
            [`POST ${ORDER}/redeliver`]: { status: 201, body: { id: 99, reattemptOf: 21, runId: 7 } },
            'GET /api/projects/uh/uh/orders/99': order({ id: 99, status: 'picked_up' }),
        });
        await screen.findByRole('heading', { name: 'Not delivered' });

        fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));
        await waitFor(() => expect(fn.mock.calls.some((c) => String(c[0]).endsWith('/redeliver'))).toBe(true));

        await waitFor(() => {
            expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/orders/99/stop');
            expect(screen.getByRole('heading', { name: 'Handed over' })).toBeInTheDocument();
            expect(screen.getByTestId('search').textContent).not.toContain('handover');
        }, { timeout: 5000 });
    });

    it('says what went wrong rather than moving on, when the server refuses', async () => {
        /* 409 is the one that matters, and since 19 November it is not a
           double tap -- that is idempotent now and answers 200 twice. It is
           the two the driver genuinely cannot work around: these packages
           already went back over a pharmacy counter, or dispatch sent this
           out again as its own delivery while they were driving. Opening a
           form for either would be offering to record something that did
           not happen. */
        renderStop({
            ...finished('failed'),
            [`POST ${ORDER}/redeliver`]: {
                status: 409,
                body: { error: 'This delivery is already going out again. Open that stop instead of this one.' },
            },
        });
        await screen.findByRole('heading', { name: 'Not delivered' });

        fireEvent.click(screen.getByRole('button', { name: 'Handed over' }));
        expect(await screen.findByText(/already going out again/)).toBeInTheDocument();
        expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/orders/21/stop');
    });
});

/* ─────────────────────────────── THE PHOTOGRAPH ON "COULD NOT DELIVER"
 *
 * "Handed over" has had a slot since the signature came off glass and this
 * had none. That is the whole of what drivers were reporting when they said
 * there was nowhere to upload: not a missing screen elsewhere, a missing
 * field on the form in front of them.
 *
 * Addendum 1 charges a flat fee for every item on an attempted delivery, so
 * a dry run is the invoice line most likely to be queried and the picture of
 * the shut office is what answers the query.
 */
describe('the stop that could not be completed', () => {
    const openAttempt = async () => {
        await screen.findByRole('heading', { name: 'Stop' });
        await openCouldNotDeliver();
        fireEvent.change(screen.getByLabelText('Reason for package 51'), { target: { value: 'no_access' } });
    };

    const picture = () => new File([new Uint8Array([1, 2, 3])], 'door.jpg', { type: 'image/jpeg' });

    it('offers a slot, in the place the driver already is', async () => {
        renderStop(routes());
        await openAttempt();
        expect(screen.getByLabelText(/Upload signed sheet/)).toBeInTheDocument();
    });

    it('sends the picture to the bucket and the file id with the attempt', async () => {
        const { fn, calls } = renderStop({
            ...routes(),
            ...fileRoutes,
            [`POST ${ORDER}/attempt`]: { status: 201, body: { status: 'failed', photoFileId: 99 } },
        });
        await openAttempt();
        fireEvent.change(screen.getByLabelText(/Upload signed sheet/), { target: { files: [picture()] } });
        fireEvent.click(screen.getByRole('button', { name: 'Save the reason' }));

        /* THROUGH THE QUEUE, picture first. A dry run happens at a door
           nobody answered, which is disproportionately a basement or a
           gated yard -- uploading ahead of the record would make the stop
           most likely to need the photograph the one least able to send
           it, and a failure would record nothing at all. */
        const expected = [
            'POST /api/projects/uh/uh/files',
            'PUT https://bucket.test/put',
            'POST /api/projects/uh/uh/files/99/stored',
            `POST ${ORDER}/proof`,
        ];
        await waitFor(() => expect(calls.filter((c) => expected.includes(c))).toEqual(expected));
        expect(bodyOf(fn, `POST ${ORDER}/proof`)).toMatchObject({
            exceptionFileId: 99,
            packages: [{ packageId: 51, reasonCode: 'no_access', note: '' }],
        });
    });

    it('records the attempt without one, because there is not always something to photograph', async () => {
        /* OPTIONAL ON PURPOSE. A suite number the building has never had
           leaves a driver with nothing to point a camera at, and refusing
           the stop until they produce a picture of that would have them
           choosing between photographing a wall and recording nothing. */
        const { fn } = renderStop({
            ...routes(),
            [`POST ${ORDER}/attempt`]: { status: 201, body: { status: 'failed' } },
        });
        await openAttempt();
        expect(screen.getByRole('button', { name: 'Save the reason' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Save the reason' }));

        await waitFor(() => expect(screen.getByText('Successful. Proceed to your next stop.')).toBeInTheDocument());
        expect(bodyOf(fn, `POST ${ORDER}/proof`).exceptionFileId).toBeUndefined();
    });

    it('refuses a file the bucket would refuse, before the driver waits on it', async () => {
        const { calls } = renderStop({ ...routes(), ...fileRoutes });
        await openAttempt();

        const wrong = new File([new Uint8Array(4)], 'clip.mov', { type: 'video/quicktime' });
        fireEvent.change(screen.getByLabelText(/Upload signed sheet/), { target: { files: [wrong] } });

        /* A sentence now rather than a four-hundred from the far end of a
           pharmacy car park. lib/photos.ts decides the type; the `accept`
           attribute is a hint to the chooser and not a check. */
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        /* NOT "nothing mentioning /files": the screen asks the status
           endpoint on load, so that assertion passed for the wrong reason
           and would have gone on passing if the upload had fired. */
        expect(calls).not.toContain('POST /api/projects/uh/uh/files');
    });

    it('hides the slot when there is nowhere to put a picture, and still records the stop', async () => {
        const { fn } = renderStop({
            ...routes(),
            'GET /api/projects/uh/uh/files/status/check': { available: false, reason: 'S3 is not configured' },
            [`POST ${ORDER}/attempt`]: { status: 201, body: { status: 'failed' } },
        });
        await openAttempt();

        /* Hidden rather than shown and then refused -- the doorstep form
           makes the same call. And the dry run is NOT blocked by it: the
           photograph is evidence for an invoice line, and the stop is the
           thing that has to be recorded either way. */
        await waitFor(() => expect(screen.queryByLabelText(/Upload signed sheet/)).not.toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: 'Save the reason' }));
        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/attempt`)).toBeDefined());
    });

    it('keeps the attempt and the picture together with no signal', async () => {
        setOnline(false);
        renderStop({ ...routes(), ...fileRoutes });
        await openAttempt();
        fireEvent.change(screen.getByLabelText(/Upload signed sheet/), { target: { files: [picture()] } });
        fireEvent.click(screen.getByRole('button', { name: 'Save the reason' }));

        await waitFor(() => expect(screen.getByText(/as soon as you have signal/)).toBeInTheDocument());
        const waiting = await queued();
        /* ── TWO ENTRIES, AND THE ORDER OF THEM IS THE WHOLE POINT.
         *
         * The dry run goes in first, bare: a driver in a basement who never
         * gets signal again still has the stop recorded on this phone. The
         * reason and the picture follow in their own entry, so losing the
         * second loses the paperwork and not the stop -- which is the
         * bargain the whole change rests on. */
        expect(waiting.length).toBe(2);
        expect(waiting[0]!.url).toContain('/attempt');
        expect(waiting[0]!.photos ?? []).toHaveLength(0);
        /* The photograph is in the entry, not uploaded and lost. */
        expect(waiting[1]!.url).toContain('/proof');
        expect(waiting[1]!.photos?.length).toBe(1);
        expect(waiting[1]!.photos?.[0]?.kind).toBe('exception');
    });

    /* ───────── AND AFTERWARDS, when the form has gone.
     *
     * The slot is optional, so a driver in a hurry skips it -- and once the
     * attempt is recorded the form is not on screen any more. Without a
     * second way in, a dry run photographed badly or not at all could never
     * be completed by anybody, which is exactly what made a return recorded
     * without its sheet unrepairable. */
    const finishedAs = (status: string) => ({
        ...routes(),
        [`GET ${ORDER}`]: order({ status, arrivedAt: '2026-09-12T17:40:00.000Z' }),
    });

    it('lets a driver add the photograph to a dry run already recorded', async () => {
        const { fn } = renderStop({
            ...finishedAs('failed'),
            ...fileRoutes,
            [`POST ${ORDER}/evidence`]: { status: 201, body: { status: 'failed' } },
        });
        await screen.findByRole('heading', { name: 'Not delivered' });
        fireEvent.click(screen.getByRole('button', { name: 'Add or replace the photo' }));

        fireEvent.change(screen.getByLabelText(/The signed sheet/), { target: { files: [picture()] } });
        fireEvent.click(screen.getByRole('button', { name: 'Add this photo' }));

        await waitFor(() => expect(bodyOf(fn, `POST ${ORDER}/evidence`)).toMatchObject({ kind: 'exception', fileId: 99 }));
    });

    it('does not offer it on a delivery that was handed over', async () => {
        /* The server refuses the kind on anything that was delivered
           (evidence.notFailed): the page it prints under says the sheet was
           uploaded when the delivery was recorded as ATTEMPTED, and on a
           handover that is false. A control a driver can see is a control a
           driver will try -- and the two labels are now one word apart. */
        renderStop(finishedAs('delivered'));
        await screen.findByRole('heading', { name: 'Delivered' });
        expect(screen.queryByRole('button', { name: 'Add or replace the photo' })).not.toBeInTheDocument();
    });
});

/* ── RECORDING SOMETHING THAT ALREADY HAPPENED ────────────────────────────
 *
 * Dispatch file stops on a courier's behalf: a phone that died, or a backlog
 * nobody had time to enter. Without a time the server stamps the moment the
 * form was submitted, so Monday's round reads as completed on Thursday --
 * every stop hours late on the report University Health are sent, and the
 * daily figures wrong for both days.
 *
 * STAFF ONLY, and not because a courier cannot be trusted. A courier is at
 * the door when they press the button, so the time is already right and a
 * box asking them to confirm it is a box to get wrong in the rain. It also
 * must never become a way to make a late delivery look on time, so the
 * people who can reach it are the ones whose own work it is not.
 */
describe('a time for a stop filed late', () => {
    const asLead = [{ id: 2, code: 'uh', name: 'UH Pharmacy Courier', timezone: 'America/Chicago', role: 'lead' }];
    const leadRoutes = (over: Record<string, unknown> = {}) =>
        routes({ 'GET /api/me/projects': asLead, ...over });

    it('is not offered to a courier at all', async () => {
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });
        expect(screen.queryByText('When did this happen?')).toBeNull();
    });

    it('is offered to a lead', async () => {
        renderStop(leadRoutes());
        expect(await screen.findByText('When did this happen?')).toBeInTheDocument();
        /* Named in the project's zone, because that is the zone it is read
           in -- a dispatcher in another city would otherwise file every
           stop hours out without anything on screen saying so. */
        expect(screen.getByLabelText(/Time at the door, America\/Chicago/)).toBeInTheDocument();
    });

    /* ── THE DEFAULT IS UNCHANGED. Empty must send no time at all, or every
     * stop a lead records starts carrying a redundant stamp and the server's
     * own "now" stops being the thing that runs. */
    it('sends no time when the box is left empty', async () => {
        const mocked = renderStop(leadRoutes({ [`POST ${ORDER}/arrive`]: { ok: true } }));
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.click(screen.getByRole('button', { name: /I have arrived/ }));
        await waitFor(() => {
            const sent = mocked.bodies[`POST ${ORDER}/arrive`] as Record<string, unknown> | undefined;
            expect(sent).toBeTruthy();
            expect(sent).not.toHaveProperty('at');
        });
    });

    /* ── AND THE CONVERSION, WHICH IS THE WHOLE POINT. 14:05 in San Antonio
     * on 9 November is 20:05Z. A screen that sent the laptop's reading of
     * that wall clock would be right only for dispatchers sitting in Texas. */
    it('sends the typed time as an instant in the project’s zone', async () => {
        const mocked = renderStop(leadRoutes({ [`POST ${ORDER}/arrive`]: { ok: true } }));
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.change(screen.getByLabelText(/Time at the door/), { target: { value: '2026-11-09T14:05' } });
        fireEvent.click(screen.getByRole('button', { name: /I have arrived/ }));

        await waitFor(() => {
            const sent = mocked.bodies[`POST ${ORDER}/arrive`] as { at?: string } | undefined;
            expect(sent?.at).toBe('2026-11-09T20:05:00.000Z');
        });
    });

    it('says back what it is about to record', async () => {
        renderStop(leadRoutes());
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.change(screen.getByLabelText(/Time at the door/), { target: { value: '2026-11-09T14:05' } });
        /* In the project's zone, so a dispatcher can check it against what
           the courier told them rather than against UTC. */
        expect(await screen.findByText(/This applies to every button below/)).toBeInTheDocument();
    });
});

describe('tapping "I have arrived" more than once', () => {
    /* REPORTED 16 NOVEMBER, with a photograph of the screen.
     *
     * A driver tapped the arrival, the record went into the queue, and the
     * whole stop collapsed to a "Recorded" card and a link away: no arrival
     * button, no "How did it go?", nothing to record the delivery with. One
     * flag -- "is anything queued for this order" -- was hiding both the
     * arrival button (right) and the outcome form (wrong), because
     * pendingFor could not tell an arrival from an outcome. */

    it('still offers the outcome while the arrival is on its way', async () => {
        setOnline(false);
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.click(screen.getByRole('button', { name: 'I have arrived' }));
        await waitFor(() => expect(screen.getByText(/Saved on this phone/)).toBeInTheDocument());

        /* THE WHOLE BUG. A driver who has arrived has not finished, and the
           three endings must stay on screen until one is chosen. */
        expect(screen.getByRole('heading', { name: 'How did it go?' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Handed over' })).toBeInTheDocument();
    });

    it('takes the arrival button away, so there is nothing to tap twice', async () => {
        setOnline(false);
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.click(screen.getByRole('button', { name: 'I have arrived' }));
        await waitFor(() => expect(screen.getByText(/Saved on this phone/)).toBeInTheDocument());

        expect(screen.queryByRole('button', { name: 'I have arrived' })).not.toBeInTheDocument();
        expect(await queued()).toHaveLength(1);
    });

    it('does not call the stop "Recorded" when only the arrival is in', async () => {
        /* That card is a receipt for an OUTCOME. Showing it for an arrival
           tells a driver they are finished when they have not started. */
        setOnline(false);
        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });

        fireEvent.click(screen.getByRole('button', { name: 'I have arrived' }));
        await waitFor(() => expect(screen.getByText(/Saved on this phone/)).toBeInTheDocument());

        expect(screen.queryByRole('heading', { name: 'Recorded' })).not.toBeInTheDocument();
    });

    it('is workable on a stop opened with an arrival already waiting', async () => {
        /* The flag was read on mount too, so re-opening a stop whose arrival
           had not drained gave the same dead screen -- which is how a driver
           stays stuck rather than merely being stuck once. */
        setOnline(false);
        await enqueue({
            url: ORDER + '/arrive',
            body: {},
            label: 'Arrival for Ines Vargas',
            orderId: 21,
        });

        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });

        /* waitFor: the queue is read asynchronously on mount, so the
           arrival button is on screen for a frame before it is taken
           away. What matters is where it settles. */
        await waitFor(() => expect(screen.queryByRole('button', { name: 'I have arrived' })).not.toBeInTheDocument());
        expect(screen.getByRole('button', { name: 'Handed over' })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Recorded' })).not.toBeInTheDocument();
    });

    it('hides the outcome form when the OUTCOME is the thing waiting', async () => {
        /* The rule the old flag existed to enforce, which must survive the
           fix: a courier must not record the same handover twice. */
        setOnline(false);
        await enqueue({
            url: ORDER + '/deliver',
            body: { signedName: 'Ines Vargas' },
            label: 'Delivery for Ines Vargas',
            orderId: 21,
        });

        renderStop();
        await screen.findByRole('heading', { name: 'Stop' });

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Handed over' })).not.toBeInTheDocument());
        expect(screen.getByRole('heading', { name: 'Recorded' })).toBeInTheDocument();
    });
});

describe('when the outcome is recorded', () => {
    const delivered = () => ({
        ...routes(),
        ...fileRoutes,
        ['POST ' + ORDER + '/deliver']: { status: 201, body: { status: 'delivered' } },
    });

    const recordDelivery = async () => {
        await screen.findByRole('heading', { name: 'Stop' });
        await openHandover();
        fireEvent.change(screen.getByLabelText(/Printed name/), { target: { value: 'Ines Vargas' } });
        attachForm();
        fireEvent.click(screen.getByRole('button', { name: 'Save this' }));
    };

    it('does not mention the phone when the phone has a signal', async () => {
        /* "Saved on this phone and sending now" was true and read as a
           warning, and drivers recorded the stop again because of it. */
        renderStop(delivered());
        await recordDelivery();

        await waitFor(() => expect(screen.getByText('Order status sent to dispatch.')).toBeInTheDocument());
        expect(screen.queryByText(/Saved on this phone/)).toBeNull();
    });

    it('puts the driver back on their list', async () => {
        /* "They get stuck on this page" was the report. Being unstuck means
           being moved, not being offered a link. */
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            renderStop(delivered());
            await recordDelivery();
            await waitFor(() => expect(screen.getByText('Order status sent to dispatch.')).toBeInTheDocument());

            /* Still here while the confirmation is readable. */
            expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/orders/21/stop');

            await vi.advanceTimersByTimeAsync(2000);

            /* Rendered cold with nothing behind it in the history, so the
               fallback is the run rather than a back that leaves the app. */
            await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/my-run'));
        } finally {
            vi.useRealTimers();
        }
    });

    it('stays put after an arrival, which is not an ending', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            renderStop({ ...routes(), ['POST ' + ORDER + '/arrive']: { status: 201, body: { status: 'arrived' } } });
            await screen.findByRole('heading', { name: 'Stop' });
            fireEvent.click(screen.getByRole('button', { name: 'I have arrived' }));

            await vi.advanceTimersByTimeAsync(3000);

            expect(screen.getByTestId('location')).toHaveTextContent('/projects/uh/orders/21/stop');
        } finally {
            vi.useRealTimers();
        }
    });
});
