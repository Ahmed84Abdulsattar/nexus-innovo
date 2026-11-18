/**
 * Keeps secrets and oversized values out of audit.log.details (S1-04). The audit log is read by
 * admins and kept for two years: a token or password stored there would outlive and spread wider
 * than the token itself. Applied to every row by the AuditWriter.
 */

/** Largest details document stored, in bytes of its JSON text. Larger ones are replaced by a summary. */
export const MAX_DETAILS_BYTES = 8192;
const MAX_STRING = 500;
const MAX_ARRAY = 50;
const MAX_KEYS = 50;
const MAX_DEPTH = 6;

export const REDACTED = '[redacted]';

/** Property names whose value is never stored, whatever it holds. */
export const SECRET_KEY =
  /(token|secret|passw(or)?d|passphrase|authorization|api[-_]?key|bearer|cookie|credential|connection[-_]?string|private[-_]?key|signature|jwt)/i;

/** Text that looks like a secret wherever it appears: JWTs, Bearer values, URLs with a password. */
const SECRET_TEXT: readonly RegExp[] = [
  /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g,
  /\bBearer\s+[\w.~+/=-]{8,}/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi,
];

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// eslint-disable-next-line no-control-regex
const NUL = /\u0000/g; // PostgreSQL rejects NUL in text and jsonb

function cleanString(text: string): string {
  let out = text.replace(NUL, '');
  for (const pattern of SECRET_TEXT) out = out.replace(pattern, REDACTED);
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
}

function clean(value: unknown, depth: number): JsonValue | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return cleanString(value);
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'object':
      break;
    default:
      return undefined; // undefined, function, symbol
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => clean(v, depth + 1) ?? null);
    if (value.length > MAX_ARRAY) items.push(`[${value.length - MAX_ARRAY} more]`);
    return items;
  }
  const out: JsonObject = {};
  let count = 0;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_KEYS) {
      out['…'] = '[more keys]';
      break;
    }
    const cleanKey = key.replace(NUL, '').slice(0, 100);
    if (SECRET_KEY.test(cleanKey)) {
      out[cleanKey] = REDACTED;
      count += 1;
      continue;
    }
    const c = clean(v, depth + 1);
    if (c !== undefined) {
      out[cleanKey] = c;
      count += 1;
    }
  }
  return out;
}

export interface SanitizedDetails {
  value: JsonObject | null;
  /** True when the document was too large and replaced by a summary. */
  truncated: boolean;
}

/** Secret-free, size-bounded copy of `details` (an object; anything else is stored as `{ value }`). */
export function sanitizeDetails(details: unknown): SanitizedDetails {
  if (details === undefined || details === null) return { value: null, truncated: false };
  const cleaned = clean(details, 0);
  const object: JsonObject =
    cleaned !== null &&
    cleaned !== undefined &&
    typeof cleaned === 'object' &&
    !Array.isArray(cleaned)
      ? cleaned
      : { value: cleaned ?? null };
  const bytes = Buffer.byteLength(JSON.stringify(object), 'utf8');
  if (bytes <= MAX_DETAILS_BYTES) return { value: object, truncated: false };
  return {
    value: { truncated: true, originalBytes: bytes, keys: Object.keys(object).slice(0, 20) },
    truncated: true,
  };
}

/** A bounded text column (target, user agent, ...): no NUL, no secrets, at most `max` characters. */
export function boundedText(text: string | null | undefined, max: number): string | null {
  if (text === undefined || text === null) return null;
  return cleanString(text).slice(0, max);
}
