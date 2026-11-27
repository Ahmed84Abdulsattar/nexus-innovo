import { describe, expect, it } from 'vitest';
import {
  boundedText,
  MAX_DETAILS_BYTES,
  REDACTED,
  sanitizeDetails,
} from '../src/common/audit/sanitize.js';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';

describe('audit details sanitising (S1-04)', () => {
  it('redacts values under secret-looking keys, at any depth', () => {
    const { value } = sanitizeDetails({
      accessToken: 'abc',
      nested: { client_secret: 'x', Password: 'y', fine: 1 },
      list: [{ apiKey: 'k' }],
      Authorization: 'Bearer zzz',
    });
    expect(value).toEqual({
      accessToken: REDACTED,
      nested: { client_secret: REDACTED, Password: REDACTED, fine: 1 },
      list: [{ apiKey: REDACTED }],
      Authorization: REDACTED,
    });
  });

  it('redacts JWTs, Bearer values and URL passwords inside ordinary text', () => {
    const { value } = sanitizeDetails({
      note: `sent ${JWT} then`,
      header: 'Bearer abcdefghijkl1234',
      url: 'postgres://nexus:hunter2@db.example/nexus',
    });
    const text = JSON.stringify(value);
    expect(text).not.toContain(JWT);
    expect(text).not.toContain('abcdefghijkl1234');
    expect(text).not.toContain('hunter2');
    expect(text).toContain(REDACTED);
  });

  it('removes NUL, bounds long strings, long arrays and many keys', () => {
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i]));
    const { value } = sanitizeDetails({
      a: 'x\u0000y',
      long: 'z'.repeat(5000),
      arr: Array.from({ length: 200 }, (_, i) => i),
      many,
    });
    expect(value?.['a']).toBe('xy');
    expect((value?.['long'] as string).length).toBeLessThanOrEqual(501);
    expect(value?.['arr']).toMatchObject({ count: 200 }); // a long top-level list is counted and hashed
    const nested = sanitizeDetails({ deep: { list: Array.from({ length: 100 }, (_, i) => i) } });
    expect((nested.value?.['deep'] as { list: unknown[] }).list.length).toBe(51);
    expect(Object.keys(value?.['many'] as object).length).toBeLessThanOrEqual(51);
  });

  it('replaces a document over the size bound with a summary', () => {
    const big = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`key${i}`, 'v'.repeat(400)]),
    );
    const out = sanitizeDetails(big);
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out.value))).toBeLessThan(MAX_DETAILS_BYTES);
    expect(out.value).toMatchObject({ truncated: true });
    expect(sanitizeDetails({ a: 1 }).truncated).toBe(false);
  });

  it('handles null, non-objects, dates, bigint and non-finite numbers', () => {
    expect(sanitizeDetails(null).value).toBeNull();
    expect(sanitizeDetails('text').value).toEqual({ value: 'text' });
    expect(
      sanitizeDetails({ d: new Date('2026-01-01T00:00:00Z'), n: 10n, bad: Number.NaN }).value,
    ).toEqual({ d: '2026-01-01T00:00:00.000Z', n: '10', bad: null });
  });

  it('bounds a text column', () => {
    expect(boundedText('a'.repeat(1000), 50)).toHaveLength(50);
    expect(boundedText(undefined, 50)).toBeNull();
    expect(boundedText(JWT, 500)).toBe(REDACTED);
  });

  it('a long list of objects is stored as JSON text, never as [object Object]', () => {
    const placements = Array.from({ length: 25 }, (_, i) => ({
      assetId: `a${i}`,
      buildingId: `b${i}`,
    }));
    const { value } = sanitizeDetails({ before: { placements } });
    const list = (value as { before: { placements: { count: number; first: string[] } } }).before
      .placements;
    expect(list.count).toBe(25);
    expect(list.first.every((f) => f.startsWith('{"assetId"'))).toBe(true);
    expect(JSON.stringify(value)).not.toContain('[object Object]');
  });
});
