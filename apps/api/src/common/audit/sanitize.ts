import { createHash } from 'node:crypto';

/**
 * Keeps secrets and oversized values out of audit.log.details (S1-04). The audit log is read by
 * admins and kept for two years: a token or password stored there would outlive and spread wider
 * than the token itself. Applied to every row by the AuditWriter.
 */

/** Largest details document stored, in bytes of its JSON text (including the actor snapshot). */
export const MAX_DETAILS_BYTES = 8192;
const MAX_STRING = 500;
const MAX_ARRAY = 50;
const MAX_KEYS = 50;
const MAX_DEPTH = 6;
/** Id lists longer than this are stored as { count, sha256, first }. */
export const MAX_LISTED_IDS = 20;

export const REDACTED = '[redacted]';
const OMITTED = '[omitted: too large]';

/**
 * Property names whose value is never stored, whatever it holds. Tested on the normalised key (NFKC,
 * no zero-width or space characters), so a zero-width space inside `token` and fullwidth letters do not get past it.
 * Deliberately broad: a harmless field that is redacted by mistake costs less than a leaked secret.
 */
export const SECRET_KEY =
  /(token|secret|pass(w(or)?d|phrase|code)?|pwd|pin|otp|auth|api[\W_]*key|access[\W_]*key|account[\W_]*key|shared[\W_]*access|subscription[\W_]*key|sig(nature)?|sas|cookie|credential|connection[\W_]*string|private[\W_]*key|assertion|session|jwt|bearer)/i;

/** Keys the writer itself sets (normalised, lower case) that the broad pattern would otherwise catch. */
const SAFE_KEYS: ReadonlySet<string> = new Set(['authmode', 'clientcorrelationid', 'groupcount']);

/** The key as the secret pattern sees it. */
export function normalizeKey(key: string): string {
  return key
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{Z}]/gu, '')
    .toLowerCase();
}

/** True when the value under this key must not be stored. */
export function isSecretKey(key: string): boolean {
  const k = normalizeKey(key);
  // eslint-disable-next-line no-control-regex
  if (/[^\u0000-\u007f]/.test(k)) return true; // not ASCII after normalising: cannot be judged, redact
  if (SAFE_KEYS.has(k)) return false;
  // A bare `code` is an auth code; keys that only contain it (postcode, countryCode) are not.
  return k === 'code' || SECRET_KEY.test(k);
}

/** Text that looks like a secret wherever it appears. Each entry replaces matches itself. */
const SECRET_TEXT: ReadonlyArray<readonly [RegExp, string]> = [
  // https://user:password@host, postgres://:pw@h
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s@/]*:[^\s@]+@/gi, REDACTED],
  // JWTs (header starts eyJ or ewog), also glued to other text such as x_eyJ...
  [/e[wy][A-Za-z0-9_-]{6,}\.[\w-]{6,}\.[\w-]*/g, REDACTED],
  // ?access_token=..., &sig=..., ;code=...
  [
    /([?&;](?:[\w.-]*(?:token|key|secret|sig|signature|code|password|pwd|sas))=)[^&\s;#]+/gi,
    '$1[redacted]',
  ],
  // Authorization header values
  // (invisible format characters between the word and the value, such as U+200B, count as spaces)
  [/\b(Basic|Bearer|SharedAccessSignature)[\s\p{Cf}]+\S+/giu, '$1 [redacted]'],
  // connection strings: Password=...;  AccountKey=...
  [/(password|pwd|accountkey|sharedaccesskey)\s*=\s*[^;\s]+/gi, '$1=[redacted]'],
];

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// eslint-disable-next-line no-control-regex
const NUL = /\u0000/g; // PostgreSQL rejects NUL in text and jsonb

/** String.prototype.toWellFormed (Node 20+; the TypeScript lib of this package predates it). */
const wellFormed = (text: string): string =>
  (text as string & { toWellFormed(): string }).toWellFormed();

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * Cuts to `max` UTF-16 units without leaving half of a surrogate pair, and makes the text well formed
 * (a lone surrogate becomes U+FFFD): PostgreSQL rejects a lone surrogate in jsonb, which would fail
 * the whole audit write.
 */
function cut(text: string, max: number, ellipsis: boolean): string {
  let out = wellFormed(text);
  if (out.length > max) {
    out = out.slice(0, max);
    if (isHighSurrogate(out.charCodeAt(out.length - 1))) out = out.slice(0, -1);
    if (ellipsis) out += '…';
  }
  return wellFormed(out);
}

function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_TEXT) out = out.replace(pattern, replacement);
  return out;
}

function tryDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function cleanString(text: string, max: number, ellipsis: boolean): string {
  const base = wellFormed(text.replace(NUL, ''));
  let out = redactText(base);
  if (base.includes('%')) {
    // Bearer%20abc, token%3Dabc: look at the decoded form too, and keep it if it hid a secret.
    const decoded = tryDecode(base);
    if (decoded !== base) {
      const redacted = redactText(decoded);
      if (redacted !== decoded) out = redacted;
    }
  }
  return cut(out, max, ellipsis);
}

function newObject(): JsonObject {
  // No prototype: a `__proto__` key is an ordinary key and is kept, not swallowed.
  return Object.create(null) as JsonObject;
}

function clean(value: unknown, depth: number): JsonValue | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return cleanString(value, MAX_STRING, true);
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
  const out = newObject();
  let count = 0;
  for (const [rawKey, v] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_KEYS) {
      out['…'] = '[more keys]';
      break;
    }
    // The stored key is the NFKC form without zero-width characters, so what is judged is what is kept.
    const key = cut(
      rawKey
        .replace(NUL, '')
        .normalize('NFKC')
        .replace(/\p{Cf}/gu, ''),
      100,
      false,
    );
    if (isSecretKey(key)) {
      out[key] = REDACTED;
      count += 1;
      continue;
    }
    const c = clean(v, depth + 1);
    if (c !== undefined) {
      out[key] = c;
      count += 1;
    }
  }
  return out;
}

/** `{ count, sha256, first }` for a long list: the hash of the full sorted list proves what it held. */
function compactList(list: unknown[]): unknown {
  if (list.length <= MAX_LISTED_IDS) return list;
  // Objects (for example the placements of moved assets) are written as JSON, never as "[object Object]".
  const sorted = list
    .map((v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)))
    .sort();
  return {
    count: list.length,
    sha256: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'),
    first: sorted.slice(0, MAX_LISTED_IDS),
  };
}

function compactLists(details: Record<string, unknown>): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(details)) {
    if (Array.isArray(v)) out[k] = compactList(v);
    else if ((k === 'before' || k === 'after') && v !== null && typeof v === 'object') {
      out[k] = compactLists(v as Record<string, unknown>);
    } else out[k] = v;
  }
  return out;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

export interface SanitizeOptions {
  /** Top-level keys that say what happened; they are kept while everything else is cut to fit. */
  identifying?: readonly string[];
  /** Added after cleaning (the actor snapshot), kept in the size measure and never cut. */
  actor?: JsonObject;
}

export interface SanitizedDetails {
  value: JsonObject | null;
  /** True when something was cut to stay inside MAX_DETAILS_BYTES. */
  truncated: boolean;
}

/**
 * Secret-free, size-bounded copy of `details`. Over the bound it shrinks in steps: the biggest
 * before/after values go first, then other fields, never the identifying fields or the actor; only if
 * that is not enough is the document replaced by a bare summary.
 */
export function sanitizeDetails(details: unknown, options: SanitizeOptions = {}): SanitizedDetails {
  const identifying = new Set(options.identifying ?? []);
  const input =
    details !== null && typeof details === 'object' && !Array.isArray(details)
      ? compactLists(details as Record<string, unknown>)
      : details;
  if (input === undefined || input === null) {
    return {
      value: options.actor ? withActor(newObject(), options.actor) : null,
      truncated: false,
    };
  }
  const cleaned = clean(input, 0);
  let doc: JsonObject;
  if (
    cleaned !== null &&
    cleaned !== undefined &&
    typeof cleaned === 'object' &&
    !Array.isArray(cleaned)
  ) {
    doc = cleaned;
  } else {
    doc = newObject();
    doc['value'] = cleaned ?? null;
  }
  doc = withActor(doc, options.actor);
  const original = bytes(doc);
  if (original <= MAX_DETAILS_BYTES) return { value: doc, truncated: false };

  doc['truncated'] = true;
  const fits = (): boolean => bytes(doc) <= MAX_DETAILS_BYTES;

  // 1. before / after, value by value, biggest first.
  const inner: Array<{ parent: JsonObject; key: string; size: number }> = [];
  for (const side of ['before', 'after']) {
    const parent = doc[side];
    if (parent !== null && typeof parent === 'object' && !Array.isArray(parent)) {
      for (const [k, v] of Object.entries(parent)) inner.push({ parent, key: k, size: bytes(v) });
    }
  }
  inner.sort((a, b) => b.size - a.size);
  for (const { parent, key } of inner) {
    if (fits()) break;
    parent[key] = OMITTED;
  }

  // 2. other fields that are not identifying, biggest first.
  if (!fits()) {
    const others = Object.entries(doc)
      .filter(([k]) => !identifying.has(k) && k !== 'actor' && k !== 'truncated')
      .map(([k, v]) => ({ k, size: bytes(v) }))
      .sort((a, b) => b.size - a.size);
    for (const { k } of others) {
      if (fits()) break;
      doc[k] = OMITTED;
    }
  }

  // 3. identifying fields: shorten long text.
  if (!fits()) {
    for (const k of identifying) {
      const v = doc[k];
      if (typeof v === 'string' && v.length > 100) doc[k] = cut(v, 100, true);
    }
  }

  // 4. last resort: a bare summary.
  if (!fits()) {
    const summary = newObject();
    summary['truncated'] = true;
    summary['originalBytes'] = original;
    for (const k of identifying) {
      const v = doc[k];
      if (typeof v === 'string') summary[k] = cut(v, 50, false);
    }
    doc = withActor(summary, options.actor);
  }
  return { value: doc, truncated: true };
}

function withActor(doc: JsonObject, actor: JsonObject | undefined): JsonObject {
  if (actor) doc['actor'] = actor;
  return doc;
}

/** A bounded text column (target, user agent, ...): no NUL, no secrets, well formed, at most `max` units. */
export function boundedText(text: string | null | undefined, max: number): string | null {
  if (text === undefined || text === null) return null;
  return cleanString(text, max, false);
}
