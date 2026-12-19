/* ── WHY THIS FILE EXISTS, 18 December 2026.
 *
 * Deleting an order a driver had worked was impossible from any screen,
 * and nothing failed loudly enough to say so. The server demands a typed
 * reason for a picked_up, delivered or failed order -- WORKED_STATUSES
 * and DELETE_REASON_MIN in modules/uh/order-delete.ts -- and both callers
 * sent `{}`, so it answered 409 every time. That is every order anybody
 * actually wants removed: the wrongly delivered stop is the whole reason
 * the button exists.
 *
 * The two numbers live in the browser as a copy, because that module is
 * server-side. The last test here pins the copy to the original.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { DeleteOrderControl, needsReason, REASON_MIN } from './DeleteOrder';

const open = (status: string, onDelete = vi.fn()) => {
    render(
        <DeleteOrderControl orderId={4182} recipientName="A Recipient" status={status} onDelete={onDelete} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Delete order 4182/i }));
    return onDelete;
};

describe('a stop a driver has already worked', () => {
    for (const status of ['picked_up', 'delivered', 'failed']) {
        it(`asks why before it will delete a ${status} order`, () => {
            open(status);
            expect(screen.getByRole('textbox', { name: /Why order 4182/i })).toBeInTheDocument();
            /* Asked BEFORE the press, not after a 409 the person would have
               to interpret. */
            expect(screen.getByRole('button', { name: /Delete permanently/i })).toBeDisabled();
        });
    }

    it('stays refused while the reason is too short to mean anything', () => {
        open('delivered');
        fireEvent.change(screen.getByRole('textbox', { name: /Why order 4182/i }), { target: { value: 'oops' } });
        expect(screen.getByRole('button', { name: /Delete permanently/i })).toBeDisabled();
    });

    it('will not take whitespace for a reason', () => {
        open('delivered');
        fireEvent.change(screen.getByRole('textbox', { name: /Why order 4182/i }), { target: { value: '          ' } });
        expect(screen.getByRole('button', { name: /Delete permanently/i })).toBeDisabled();
    });

    it('hands the trimmed reason up once it is long enough', async () => {
        const onDelete = open('delivered');
        fireEvent.change(screen.getByRole('textbox', { name: /Why order 4182/i }), {
            target: { value: '  marked delivered by mistake, never left the counter  ' },
        });
        const go = screen.getByRole('button', { name: /Delete permanently/i });
        expect(go).not.toBeDisabled();
        fireEvent.click(go);

        await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
        expect(onDelete).toHaveBeenCalledWith('marked delivered by mistake, never left the counter');
    });
});

describe('a row nobody has touched', () => {
    it('does not ask why for a waiting order, which is the case this always handled', () => {
        /* The server only demands a reason for WORKED_STATUSES. Asking here
           would put a textarea in a board pool card's third grid track for
           no reason the server has. */
        open('ready');
        expect(screen.queryByRole('textbox', { name: /Why order 4182/i })).toBeNull();
        expect(screen.getByRole('button', { name: /Delete permanently/i })).not.toBeDisabled();
    });

    it('deletes it with an empty reason', async () => {
        const onDelete = open('ready');
        fireEvent.click(screen.getByRole('button', { name: /Delete permanently/i }));
        await waitFor(() => expect(onDelete).toHaveBeenCalledWith(''));
    });
});

describe('the copy of the server rule', () => {
    it('is the shape the server enforces', () => {
        /* THE PIN ITSELF LIVES ON THE SERVER, in test/uh-order-delete, which
           reads this file. Importing the server module HERE pulled its whole
           source tree into the web tsc build, where the Express type
           augmentations do not exist, and nine unrelated files failed. The
           check is the same; it just runs where the types already are. */
        expect(REASON_MIN).toBe(10);
        for (const s of ['picked_up', 'delivered', 'failed']) expect(needsReason(s)).toBe(true);
        for (const s of ['created', 'ready', 'assigned', 'returned', 'cancelled']) {
            expect(needsReason(s), s).toBe(false);
        }
    });
});
