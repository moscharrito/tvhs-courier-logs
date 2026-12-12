/* Finding a delivery by the telephone number on the sheet.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS IS ITS OWN FILE.
 *
 * The rule below was written once, for the sorting bench (sort.ts), and
 * then wanted a second time for the orders screen when dispatch asked to
 * search by the number a caller reads out. It is four lines of SQL and
 * copying them would have been quicker.
 *
 * It is not four lines of obvious SQL. Two of the conditions exist because
 * of a shape in University Health's own spreadsheet, and a copy made
 * without them looks correct, passes, and silently cannot find a patient.
 * The copy is the one that gets forgotten when the rule changes, and this
 * codebase has already paid for that lesson elsewhere -- see the zone
 * predicate in orders.ts, generated from FLAT_ZONE_SITES for exactly this
 * reason.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE TWO SHAPES IT HAS TO COPE WITH.
 *
 * Numbers are stored normalised -- normalizePhone() in import-parse.ts
 * strips every non-digit and keeps the rest -- so there is nothing to clean
 * on the column side and an exact match is the common case.
 *
 * AND THE CELL THAT HELD TWO NUMBERS. Stripping every non-digit from a
 * spreadsheet cell reading "210-555-0147 / 210-555-0199" gives TWENTY
 * digits in one column. Equality can never match either half of that, and
 * nothing anywhere says so: the delivery simply cannot be looked up, for
 * ever. University Health's own form has a Mobile and a Home box on it, so
 * a column carrying both is not a hypothetical.
 *
 * The second branch finds a whole number inside such a value, and only on a
 * ten-digit boundary. `instr` alone would match a needle lying across the
 * seam between two numbers and answer with somebody else's delivery. The
 * boundary rule is sound only when the stored length is itself a multiple
 * of ten, which is exactly the case it is for.
 */

import type { InValue } from '@libsql/client';

/**
 * Fewest digits we will look up.
 *
 * Four is the tail of a telephone number and is what somebody types when
 * the camera could not read the sheet, or what a caller gives when they are
 * asked to confirm their number. It is not unique and is not meant to be:
 * the answer is every delivery that ends in those digits, with the
 * patient's name beside each, and the person asking is either holding the
 * sheet that names them or talking to them. Three would match a tenth of
 * the contract.
 */
export const MIN_PHONE_DIGITS = 4;

/**
 * A predicate matching `column` against `digits`, and the arguments for it.
 *
 * `column` is interpolated into the SQL, so it is a column expression this
 * codebase wrote -- `o.recipient_phone` -- and never anything that came in
 * from a request. `digits` must already be digits; callers get them from
 * normalizePhone().
 *
 * Ten or more digits is a whole number and matches exactly, or on a
 * ten-digit boundary inside a cell that held several. Fewer is the tail of
 * one and matches the END rather than anywhere inside: a "contains" on four
 * digits would match an area code and return half a pharmacy's day.
 */
export function phoneMatch(column: string, digits: string): { sql: string; args: InValue[] } {
    if (digits.length >= 10) {
        const ten = digits.slice(-10);
        return {
            sql: `(${column} = ?
                   OR (length(${column}) > 10
                       AND length(${column}) % 10 = 0
                       AND instr(${column}, ?) > 0
                       AND (instr(${column}, ?) - 1) % 10 = 0))`,
            args: [ten, ten, ten],
        };
    }
    return { sql: `${column} LIKE ?`, args: [`%${digits}`] };
}
