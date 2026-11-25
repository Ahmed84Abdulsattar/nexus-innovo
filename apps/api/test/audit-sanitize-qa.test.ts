/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { MAX_DETAILS_BYTES, sanitizeDetails } from '../src/common/audit/sanitize.js';

const S = 'SECRETVALUE123';
const run = (d: unknown, o = {}) => JSON.stringify(sanitizeDetails(d, o).value);

describe('QA: sanitiser bypass attempts (S1-04)', () => {
  const keys = [
    'pwd',
    'code',
    'sig',
    'AccountKey',
    'subscription-key',
    'api.key',
    'to​ken',
    'ｔｏｋｅｎ',
    'Pass Word',
    'x-api-key',
    'client_secret',
    'refresh_token',
    'authorization',
    'Cookie',
    'SAS',
    'otp',
    'pin',
  ];
  for (const k of keys) {
    it(`redacts key ${JSON.stringify(k)}`, () => {
      expect(run({ [k]: S })).not.toContain(S);
    });
  }
  const texts = [
    'https://h/x?access_token=' + S,
    'https://h/x?a=1&sig=' + S,
    'Basic ' + S,
    'Bearer ' + S,
    'Bearer%20' + S,
    'Server=x;Password=' + S + ';',
    'AccountKey=' + S,
    'postgres://:' + S + '@h',
    'postgres://u:' + S + '@h/db',
    'x_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.' + S,
    'ewogImFsZyI6.ewogInN1YiI6.' + S,
    'https://h/?code=' + S,
    'https://h/?subscription-key=' + S,
    'https://h/?api.key=' + S,
    'a%3Dx%26sig%3D' + S,
    'url?sig%3D' + S,
    'SharedAccessSignature sr=x&sig=' + S,
    'DefaultEndpointsProtocol=https;AccountKey=' + S + ';EndpointSuffix=x',
    'https://h/?%61ccess_token=' + S,
    'Bearer ' + S,
    'Bearer​ ' + S,
  ];
  for (const t of texts) {
    it(`redacts text ${JSON.stringify(t.slice(0, 40))}`, () => {
      expect(run({ note: t })).not.toContain(S);
      expect(run({ before: { x: t } })).not.toContain(S);
      expect(run({ list: [t] })).not.toContain(S);
    });
  }
  it('bound holds with actor and identifying kept', () => {
    const actor = { userId: 'u'.repeat(36), email: 'a@b.c', name: 'N'.repeat(300) };
    const r = sanitizeDetails(
      {
        action: 'x',
        id: 'abc',
        before: { a: 'y'.repeat(400), b: Array(200).fill('z'.repeat(400)) },
        after: { c: 'q'.repeat(9000) },
        big: 'w'.repeat(9000),
      },
      { identifying: ['id', 'action'], actor },
    );
    expect(Buffer.byteLength(JSON.stringify(r.value))).toBeLessThanOrEqual(MAX_DETAILS_BYTES);
    expect((r.value as any).id).toBe('abc');
    expect((r.value as any).actor.userId).toBe(actor.userId);
  });
  it('wide-keys doc stays bounded', () => {
    const o: Record<string, string> = {};
    for (let i = 0; i < 50; i++) o['k' + i] = '😀'.repeat(250);
    const r = sanitizeDetails({ id: 'abc', ...o }, { identifying: ['id'], actor: { userId: 'u' } });
    expect(Buffer.byteLength(JSON.stringify(r.value))).toBeLessThanOrEqual(MAX_DETAILS_BYTES);
  });
  it('lone surrogates and cut emoji are well formed', () => {
    const r = run({ a: '\uD800x', b: 'y' + '😀'.repeat(300), '\uDC00k': 1 });
    expect(r).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(r).b.endsWith('…')).toBe(true);
  });
});
