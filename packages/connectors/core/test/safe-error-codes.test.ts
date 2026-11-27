import { describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeErrorText } from '../src/safe-error.js';

const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

describe('sanitizeErrorText: codes and JWTs (S3-06 review L1)', () => {
  it('keeps only the name and code for any upper-case code', () => {
    const text = sanitizeErrorText(
      withCode('connect to db.internal.example:5432 failed', 'ERR_SOCKET_TIMEOUT'),
    );
    expect(text).toBe('Error ERR_SOCKET_TIMEOUT');
  });
  it('redacts a bare JWT in a message', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl';
    const text = sanitizeErrorText(new Error(`upstream said ${jwt} was bad`));
    expect(text).not.toContain('eyJ');
    expect(text).toContain('[jwt]');
    expect(redactSecrets(`x ${jwt}`)).toBe('x [jwt]');
  });
});
