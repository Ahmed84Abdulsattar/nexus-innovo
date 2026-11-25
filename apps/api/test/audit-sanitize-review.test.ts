import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { boundedText, MAX_DETAILS_BYTES, sanitizeDetails } from '../src/common/audit/sanitize.js';

const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
const WF = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();
const SECRET = 'S3cr3tValue99';
const stored = (details: unknown): string => JSON.stringify(sanitizeDetails(details).value);
const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

describe('sanitiser bypasses found in the security review (M6)', () => {
  it.each([
    'pwd',
    'pass',
    'passcode',
    'otp',
    'sig',
    'AccountKey',
    'subscription-key',
    'Ocp-Apim-Subscription-Key',
    'api.key',
    'api_key',
    'x-api-key',
    'SharedAccessKey',
    'assertion',
    'session_id',
    'Cookie',
    'client secret',
    'ｔｏｋｅｎ', // fullwidth
    't​oken', // zero-width space
    'to­ken', // soft hyphen
    'secret ', // line separator
    'тoken', // Cyrillic look-alike: not ASCII after normalising, cannot be judged
  ])('redacts the value under the key %j', (key) => {
    expect(stored({ [key]: SECRET })).not.toContain(SECRET);
  });

  it.each([
    ['query access_token', `https://x.example/cb?access_token=${SECRET}&x=1`],
    ['query sig', `https://x.blob.example/f?sv=1&sig=${SECRET}`],
    ['query code', `https://x.example/cb?code=${SECRET}`],
    ['semicolon param', `x;password=${SECRET};y`],
    ['Basic header', `Basic ${SECRET}`],
    ['Bearer header', `Bearer ${SECRET}`],
    ['Bearer encoded space', `Bearer%20${SECRET}`],
    ['SharedAccessSignature', `SharedAccessSignature ${SECRET}`],
    ['connection string password', `Server=db;User Id=u;Password=${SECRET};Encrypt=true`],
    ['connection string AccountKey', `DefaultEndpointsProtocol=https;AccountKey=${SECRET};x=1`],
    ['connection string pwd', `host=h pwd=${SECRET}`],
    ['url password', `postgres://nexus:${SECRET}@db.example/nexus`],
    ['url with empty user', `postgres://:${SECRET}@h/db`],
    ['jwt behind an underscore', `x_${JWT}`],
    ['jwt behind a letter', `abc${JWT}`],
    ['ewog style header', `ewogImFsZyI6Ik5vbmUifQ.${SECRET}xx.ZmFrZXNpZw`],
  ])('redacts a secret in text: %s', (_name, text) => {
    const out = stored({ note: text });
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(JWT);
  });

  it('keeps harmless fields and its own authMode', () => {
    expect(sanitizeDetails({ authMode: 'dev', groupCount: 2, name: 'Tower A' }).value).toEqual({
      authMode: 'dev',
      groupCount: 2,
      name: 'Tower A',
    });
  });
});

describe('text well-formedness (M4)', () => {
  it('does not cut an emoji in half at the string bound', () => {
    const out = sanitizeDetails({ note: 'a'.repeat(499) + '😀' }).value?.['note'] as string;
    expect(WF(out)).toBe(true);
    expect(out).toBe('a'.repeat(499) + '…');
  });

  it('replaces a lone surrogate, in values, keys and bounded text', () => {
    const { value } = sanitizeDetails({ note: '\ud800', ['k\udc00']: 1 });
    expect(JSON.stringify(value)).not.toMatch(/\\ud[89a-f]/i);
    expect(WF(value?.['note'] as string)).toBe(true);
    expect(boundedText('x'.repeat(199) + '😀', 200)).toBe('x'.repeat(199));
    expect(WF(boundedText('\udbff end', 50) ?? '')).toBe(true);
  });
});

describe('shrinking step by step and long lists (M5)', () => {
  const big = (n: number, len = 450) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v'.repeat(len)]));

  it('keeps identifying fields and the actor and cuts before/after value by value', () => {
    const actor = { oid: 'o-1', displayName: 'Demo Admin' };
    const out = sanitizeDetails(
      { change: 'updated', key: 'x.y', projectId: 'p-1', before: big(20), after: big(20, 440) },
      { identifying: ['change', 'key', 'projectId'], actor },
    );
    expect(out.truncated).toBe(true);
    const v = out.value!;
    expect(v).toMatchObject({
      change: 'updated',
      key: 'x.y',
      projectId: 'p-1',
      actor,
      truncated: true,
    });
    expect(size(v)).toBeLessThanOrEqual(MAX_DETAILS_BYTES);
    const all = [...Object.values(v['before'] as object), ...Object.values(v['after'] as object)];
    expect(all.some((x) => x === '[omitted: too large]')).toBe(true);
    expect(all.some((x) => x !== '[omitted: too large]')).toBe(true); // only as much as needed
  });

  it('measures the bound after the actor is added', () => {
    const filler = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`f${i}`, 'z'.repeat(490)]),
    );
    const actor = { oid: 'o'.repeat(36), displayName: 'n'.repeat(200) };
    expect(size(filler)).toBeLessThan(MAX_DETAILS_BYTES); // fits alone ...
    const out = sanitizeDetails(filler, { actor }); // ... but not with the actor
    expect(size(out.value)).toBeLessThanOrEqual(MAX_DETAILS_BYTES);
    expect(out.value?.['actor']).toEqual(actor);
  });

  it('stores a long id list as count, sha256 of the sorted list and the first ids', () => {
    const ids = Array.from({ length: 500 }, (_, i) => `asset-${String(499 - i).padStart(3, '0')}`);
    const sorted = [...ids].sort();
    const { value } = sanitizeDetails({ change: 'assets_assigned', assetIds: ids });
    expect(value?.['assetIds']).toEqual({
      count: 500,
      sha256: createHash('sha256').update(JSON.stringify(sorted)).digest('hex'),
      first: sorted.slice(0, 20),
    });
    expect(sanitizeDetails({ assetIds: ['a', 'b'] }).value?.['assetIds']).toEqual(['a', 'b']);
  });

  it('falls back to a bare summary only when the identifying fields alone are too big', () => {
    const long = (c: string) => c.repeat(499);
    const keys = Array.from({ length: 30 }, (_, i) => `id${i}`);
    const doc = Object.fromEntries(keys.map((k) => [k, long('i')]));
    const out = sanitizeDetails(doc, { identifying: keys, actor: { oid: 'o' } });
    expect(size(out.value)).toBeLessThanOrEqual(MAX_DETAILS_BYTES);
    expect(out.value?.['actor']).toEqual({ oid: 'o' });
    expect(out.truncated).toBe(true);
  });
});

describe('keys named code (QA N1)', () => {
  it.each(['code', 'Code', 'auth_code', 'authorization_code'])('redacts %s', (key) => {
    expect(stored({ [key]: SECRET })).not.toContain(SECRET);
  });
  it.each(['postcode', 'zipCode', 'countryCode', 'statusCode'])('keeps %s', (key) => {
    expect(stored({ [key]: 'AE-123' })).toContain('AE-123');
  });
});

describe('object keys (L5)', () => {
  it('keeps a __proto__ key as an ordinary key', () => {
    const { value } = sanitizeDetails(JSON.parse('{"__proto__":{"a":1},"x":2}'));
    expect(JSON.stringify(value)).toBe('{"__proto__":{"a":1},"x":2}');
    expect(Object.getPrototypeOf(value)).toBeNull();
  });
});
