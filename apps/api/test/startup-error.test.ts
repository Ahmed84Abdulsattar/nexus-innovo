import { describe, expect, it } from 'vitest';
import { safeStartupError } from '../src/config/startup-error.js';

describe('safeStartupError', () => {
  it('shows only the code for connection and database errors, never the host', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(safeStartupError(refused)).toBe('Error ECONNREFUSED');
    const sql = Object.assign(new Error('password authentication failed for user "x"'), {
      code: '28P01',
    });
    expect(safeStartupError(sql)).toBe('Error (SQLSTATE 28P01)');
  });

  it('removes URLs and secrets from other messages and cuts long text', () => {
    const text = safeStartupError(
      new Error('bad url postgres://u:hunter2@db.example:5432/n and token=abc123'),
    );
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('db.example');
    expect(text).not.toContain('abc123');
    expect(safeStartupError(new Error('x'.repeat(1000))).length).toBeLessThan(330);
    expect(safeStartupError('oops')).toBe('unknown error');
  });

  it('keeps a configuration message readable', () => {
    expect(
      safeStartupError(new Error('Invalid environment: CORS_ALLOWED_ORIGINS: required')),
    ).toContain('CORS_ALLOWED_ORIGINS: required');
  });
});
