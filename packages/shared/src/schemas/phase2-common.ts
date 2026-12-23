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
 * - every character is printable ASCII (a real address is percent-encoded), so no white space, control character,
 *   invisible or direction-changing character, and no letter that only looks like ASCII. No backslash either;
 * - it starts with `https://` or `http://`, in any case;
 * - after it comes a host and at most a port of 1 to 5 digits: no `@` (so no user name or password, even an empty
 *   one), no IPv6 literal (`[::1]`): nothing in Nexus is reached that way;
 * - the host is letters, digits, `.` and `-` only, with no empty label (`a..b`, `.`, or a dot at the end). A name
 *   in another script must be typed in its `xn--` form;
 * - the host as typed is the host `URL` reads, apart from case. That refuses the other spellings of an address
 *   (`127.1`, `0x7f.0.0.1`, `2130706433`).
 *
 * `local`: `http` is taken for `localhost` and `127.0.0.1`, and `https` for any host. Without it: `https` only, and
 * never `localhost`, a name under `.localhost`, or an IPv4 address (so no loopback, `0.0.0.0`, private or
 * link-local address such as `10.0.0.5` or `169.254.169.254`).
 *
 * The two schemas below are `z.string()` with this check, not `z.url()`: `z.url()` trims the text before any later
 * check sees it, so white space around an address would pass.
 */
function isPlainWebUrl(value: string, local: boolean): boolean {
  if (!/^[\x21-\x7e]+$/.test(value) || value.includes('\\')) return false;
  const scheme = /^https?:\/\//i.exec(value);
  if (scheme === null) return false;
  const rest = value.slice(scheme[0].length);
  const authority = /^([a-z0-9.-]+)(?::\d{1,5})?$/i.exec(rest.slice(0, rest.search(/[/?#]|$/)));
  const typedHost = authority?.[1]?.toLowerCase();
  if (typedHost === undefined) return false;
  const labels = typedHost.split('.');
  if (labels.includes('')) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  if (url.hostname !== typedHost) return false;
  if (local) {
    return url.protocol === 'https:' || LOOPBACK_HOSTS.has(typedHost);
  }
  // `URL` reads a host whose last label is a number as an IPv4 address, so this is every IPv4 literal.
  const isIpv4 = /^\d+$/.test(labels.at(-1) ?? '');
  return url.protocol === 'https:' && labels.at(-1) !== 'localhost' && !isIpv4;
}

// `.meta()` belongs to the one schema instance it is called on. A copy made afterwards (`.optional()`,
// `orNull(...)`, another `.refine()`) wraps it and still shows `format: uri`, but a helper built from the same
// parts needs its own `.meta()`, as the two below each have.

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
 * machine, and the host is a name: never `localhost`, a name under `.localhost`, or an IP address (IPv4 or IPv6).
 * The same rules otherwise. The allow-list of hosts is the API's check (P2-21).
 */
export const httpsUrl = z
  .string()
  .max(WEB_URL_MAX)
  .refine((value) => isPlainWebUrl(value, false), {
    message: 'Must be a plain https address of a named host, with no user name or password.',
  })
  .meta({ format: 'uri' });
