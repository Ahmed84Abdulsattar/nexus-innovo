import { inspect } from 'node:util';

const HIDDEN = '[secret]';

/** Shortest ticket secret, in bytes (05-architecture.md section 11.5). */
export const TICKET_SECRET_MIN_BYTES = 32;

/**
 * A secret value from the environment or Key Vault that cannot be printed by accident. `String(secret)`, a
 * template string, `JSON.stringify` and `console.log` / `util.inspect` (so Nest's logger too) all give `[secret]`.
 * The only way to the value is `reveal()`, which is easy to find in a review.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** The value itself. Use it where it is needed and do not keep the result. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return HIDDEN;
  }

  toJSON(): string {
    return HIDDEN;
  }

  [inspect.custom](): string {
    return HIDDEN;
  }
}
