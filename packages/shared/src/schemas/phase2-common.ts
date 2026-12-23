import { z } from 'zod';

/**
 * Small pieces the phase 2 schema modules share (modules, spatial, bim, daily-facts, materials, media). Internal:
 * not exported from the package index.
 */

/**
 * A property that can be null is written as a union, not `.nullable()`: that renders as `anyOf` in OpenAPI (see
 * apps/api common/http/dto.ts).
 */
export const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);

/** A UUID from a path, a query or a body, in lower case. */
export const lowerUuid = z.uuid().toLowerCase();

/** Text in an answer that can be null. A length bound on a string in a union with null keeps `anyOf`. */
export const boundedText = z.string().max(600);

/** A count: a whole number, never negative. */
export const count = z.number().int().min(0);

/** An Asia/Dubai calendar date, `YYYY-MM-DD`. */
export const day = z.iso.date();

/** The largest value of a PostgreSQL `int` column. */
export const INT4_MAX = 2_147_483_647;

/** A whole number that fits a PostgreSQL `int` column. */
export const int4 = z
  .number()
  .int()
  .min(-INT4_MAX - 1)
  .max(INT4_MAX);

/** Digits from a path or a query, as a number: `007` and `1e3` are refused, where a plain coercion takes both. */
export const digits = (min: number, max: number) =>
  z
    .string()
    .regex(/^(0|[1-9]\d{0,9})$/)
    .transform(Number)
    .pipe(z.number().int().min(min).max(max));

export const WEB_URL_MAX = 2000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * An address a browser will call with a token or a ticket, or that the API will ask for a token: `https` only, or
 * `http` for localhost and 127.0.0.1 (the laptop and tests). So `javascript:`, `data:` and `file:` are refused. No
 * user name or password in it, and at most WEB_URL_MAX characters.
 */
export const webUrl = z
  .url()
  .max(WEB_URL_MAX)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        if (url.username !== '' || url.password !== '') return false;
        if (url.protocol === 'https:') return true;
        return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
      } catch {
        return false;
      }
    },
    { message: 'Must be an https address with no user name or password.' },
  );
