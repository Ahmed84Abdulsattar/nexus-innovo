import { describe, expect, it } from 'vitest';
import { LOG_LEVEL_HELP, logLevelEnvSchema, nestLogLevels } from '../src/log-level.js';

describe('LOG_LEVEL', () => {
  it('is info when unset or blank, and ignores case and spaces', () => {
    expect(logLevelEnvSchema.parse(undefined)).toBe('info');
    expect(logLevelEnvSchema.parse('')).toBe('info');
    expect(logLevelEnvSchema.parse('  ')).toBe('info');
    expect(logLevelEnvSchema.parse(' Debug ')).toBe('debug');
    expect(logLevelEnvSchema.parse('VERBOSE')).toBe('verbose');
  });

  it('refuses a level below info (the alerts read info lines) and unknown words', () => {
    for (const value of ['warn', 'error', 'fatal', 'silent', 'off', 'trace', 'log', '0']) {
      const parsed = logLevelEnvSchema.safeParse(value);
      expect(parsed.success, value).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe(LOG_LEVEL_HELP);
    }
  });

  it('always keeps errors, warnings and info lines; debug and verbose only add', () => {
    expect(nestLogLevels('info')).toEqual(['fatal', 'error', 'warn', 'log']);
    expect(nestLogLevels('debug')).toEqual(['fatal', 'error', 'warn', 'log', 'debug']);
    expect(nestLogLevels('verbose')).toEqual(['fatal', 'error', 'warn', 'log', 'debug', 'verbose']);
  });
});
