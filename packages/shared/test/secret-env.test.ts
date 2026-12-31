import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { hideSecretValues, REDACTED } from '../src/secret-env.js';

/** P2-SEC (Q795): the redactor the API and the worker use for the Autodesk variables. Made-up, plain values. */
describe('hideSecretValues', () => {
  const env = hideSecretValues(
    { PLAIN_ID: 'id-aaaa', A_SECRET: 'made-up-secret-text', NOT_SET: undefined },
    ['A_SECRET', 'NOT_SET'],
  );

  it('reads every value by name', () => {
    expect(env['PLAIN_ID']).toBe('id-aaaa');
    expect(env['A_SECRET']).toBe('made-up-secret-text');
    expect(env['NOT_SET']).toBeUndefined();
  });

  it('never prints a secret: JSON, inspect, keys, entries and a spread', () => {
    for (const text of [
      JSON.stringify(env),
      JSON.stringify({ nested: { env } }),
      inspect(env),
      inspect({ nested: env }, { showHidden: true, getters: true, depth: Infinity }),
      JSON.stringify({ ...env }),
      JSON.stringify(Object.entries(env)),
      Object.keys(env).join(','),
    ]) {
      expect(text).not.toContain('made-up-secret-text');
    }
    expect(JSON.parse(JSON.stringify(env))).toEqual({ PLAIN_ID: 'id-aaaa', A_SECRET: REDACTED });
    expect(inspect(env)).toContain(REDACTED);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(env)).toBe(true);
  });
});
