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
 * True when `value` is a plain web address, read the same way by every parser. Checked on the text as typed, not
 * only on what `URL` makes of it, because browsers and servers repair odd addresses differently:
 * - it starts with `https://` (or `http://` when `allowLoopback` and the host is `localhost` or `127.0.0.1`), in
 *   any case;
 * - no backslash, white space or control character anywhere;
 * - a host, with no `@` before the first `/`, `?` or `#` (so no user name or password, even an empty one);
 * - the host as typed is the host `URL` reads, apart from case. That refuses the other spellings of an address
 *   (`127.1`, `0x7f.0.0.1`, `2130706433`), and letters that only look like ASCII (full-width, circled). A name in
 *   another script must be typed in its `xn--` form;
 * - no IPv6 literal (`[::1]`), loopback or not: nothing in Nexus is reached that way.
 *
 * The two schemas below are `z.string()` with this check, not `z.url()`: `z.url()` trims the text before any later
 * check sees it, so white space around an address would pass.
 */
function isPlainWebUrl(value: string, allowLoopback: boolean): boolean {
  const scheme = /^(https?):\/\//i.exec(value);
  if (scheme === null) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\\\s\u0000-\u001f\u007f]/.test(value)) return false;
  const rest = value.slice(scheme[0].length);
  const authority = rest.slice(0, rest.search(/[/?#]|$/));
  if (authority === '' || authority.includes('@') || authority.includes('[')) return false;
  const port = /:(\d*)$/.exec(authority);
  const typedHost = port === null ? authority : authority.slice(0, port.index);
  if (typedHost === '' || typedHost.includes(':')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  if (url.hostname !== typedHost.toLowerCase()) return false;
  if (url.protocol === 'https:') return true;
  return allowLoopback && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * An address in an answer that a browser will call with a token or a ticket: `https` only, or `http` for
 * `localhost` and `127.0.0.1` (the laptop and tests). So `javascript:`, `data:` and `file:` are refused. No user
 * name or password, at most WEB_URL_MAX characters. See `isPlainWebUrl` for the exact rules.
 */
export const webUrl = z
  .string()
  .max(WEB_URL_MAX)
  .refine((value) => isPlainWebUrl(value, true), {
    message: 'Must be a plain https address with no user name or password.',
  })
  .meta({ format: 'uri' });

/**
 * An address an admin stores and the API later sends a credential to: `https` only, with no exception for this
 * machine. The same rules otherwise.
 */
export const httpsUrl = z
  .string()
  .max(WEB_URL_MAX)
  .refine((value) => isPlainWebUrl(value, false), {
    message: 'Must be a plain https address with no user name or password.',
  })
  .meta({ format: 'uri' });
