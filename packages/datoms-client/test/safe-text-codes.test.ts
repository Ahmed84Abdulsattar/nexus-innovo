import { describe, expect, it } from 'vitest';
import { safeErrorText } from '../src/safe-text.js';

describe('safeErrorText: codes and JWTs (S3-06 review L1)', () => {
  it('keeps only the name and code for any upper-case code', () => {
    const error = Object.assign(new Error('connect to 10.0.0.5 failed'), {
      code: 'ERR_SOCKET_TIMEOUT',
    });
    expect(safeErrorText(error)).toBe('Error ERR_SOCKET_TIMEOUT');
  });
  it('redacts a bare JWT', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl';
    const text = safeErrorText(new Error(`bad ${jwt} here`));
    expect(text).toContain('[jwt]');
    expect(text).not.toContain('eyJ');
  });
});
