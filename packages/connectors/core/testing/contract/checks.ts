import type { ConnectorHealth } from '../../src/connector-health.js';

/** Helpers shared by the contract checks. Pure: they return the broken rules as text and never throw. */

/** Key names that would mean a person or a vehicle is being carried (ADR 0020 decision 10, 05 section 8.8). */
export const PERSON_KEY_PATTERN =
  /name|person|people|employee|worker|staff|badge|plate|driver|card|photo|punch|template|finger|face|email|phone|user|passport|licen[cs]e/i;

/** Every key of `value`, at any depth. */
export function deepKeys(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const element of value) deepKeys(element, into);
  } else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      deepKeys(child, into);
    }
  }
  return into;
}

/** Keys of `value` that are not in `allowed`. */
export function extraKeys(value: object, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

export const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

export const isDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

/** A real calendar date written `YYYY-MM-DD`. */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

export function isTimeZone(value: unknown): boolean {
  if (!isText(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** `core.source_system.code`: lower case letters, digits, `_` and `-`. */
export const SOURCE_SYSTEM_PATTERN = /^[a-z][a-z0-9_-]{1,59}$/;
/** A health code: a short fixed word, never a sentence, a URL or a host. */
export const HEALTH_CODE_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

export function healthViolations(health: ConnectorHealth): string[] {
  const out: string[] = [];
  const extra = extraKeys(health, ['ok', 'checkedAt', 'code']);
  if (extra.length > 0) out.push(`health has unknown keys: ${extra.join(', ')}`);
  if (typeof health.ok !== 'boolean') out.push('health.ok is not a boolean');
  if (!isDate(health.checkedAt)) out.push('health.checkedAt is not a valid Date');
  if (health.ok && health.code !== undefined) out.push('health.code is set although ok is true');
  if (!health.ok && (typeof health.code !== 'string' || !HEALTH_CODE_PATTERN.test(health.code))) {
    out.push('health.code must be a short fixed code when ok is false');
  }
  return out;
}

/** An already aborted signal, with a recognisable reason. */
export function abortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort(new Error('contract test: aborted'));
  return controller.signal;
}

/** Reads an async iterable to its end. */
export async function drain<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of pages) out.push(page);
  return out;
}
