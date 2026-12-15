import { UnprocessableEntityException } from '@nestjs/common';

/**
 * 422 raised by one of the API's own checks (a time range, a cursor, a limit), naming the field and the reason
 * (Q114, Ahmed 2026-12-15; docs/10 "Errors"). `ProblemJsonFilter` answers it exactly like a zod validation error: the
 * fixed `detail` and `errors: [{ path, message }]`.
 *
 * `message` goes to the client: it must be a fixed text written in the code (a code constant such as a limit may be in
 * it). Never the caller's input, an id, a name, a setting's value or any text from the database.
 */
export class FieldErrorException extends UnprocessableEntityException {
  constructor(
    /** The body key or query parameter, as zod would name it (`cursor`, `to`, `series`). */
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

export const fieldError = (path: string, message: string): FieldErrorException =>
  new FieldErrorException(path, message);

/** The one answer to a cursor the API did not make, or one made for other filters or another window. */
export const invalidCursor = (): FieldErrorException => fieldError('cursor', 'Invalid cursor.');

const DAY_MS = 86_400_000;

/**
 * 422 unless `from` < `to` and the range is at most `maxDays`; with `bounds`, also unless it lies within
 * [`bounds.min`, `bounds.max`] (the years 2000 to 2100). `from` and `to` are the resolved times in milliseconds (one
 * may be a default or come from the cursor). The error names a field the caller sent: `to` for the order and the
 * length (as the explorer's schema does), the offending one for the bounds. When neither was sent, both times came from
 * the cursor (the defaults are always a legal range), so a bad one is the one `invalidCursor` answer.
 */
export function assertTimeRange(
  query: { from?: string | undefined; to?: string | undefined },
  from: number,
  to: number,
  maxDays: number,
  bounds?: { min: number; max: number },
): void {
  const refuse = (first: 'from' | 'to', message: string): FieldErrorException => {
    if (query.from === undefined && query.to === undefined) return invalidCursor();
    const other = first === 'from' ? 'to' : 'from';
    return fieldError(query[first] !== undefined ? first : other, message);
  };
  if (!(from < to)) throw refuse('to', '`from` must be before `to`.');
  if (to - from > maxDays * DAY_MS) {
    throw refuse('to', `The time range is at most ${maxDays} days.`);
  }
  if (bounds !== undefined && (from < bounds.min || to > bounds.max)) {
    throw refuse(from < bounds.min ? 'from' : 'to', 'Must be between 2000-01-01 and 2100-12-31.');
  }
}
