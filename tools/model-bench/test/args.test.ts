import { describe, expect, it } from 'vitest';
import { flag, has, UsageError } from '../src/lib/args.js';

/** The one reading of a command line, for every command of the bench (re-check of PR #25, N3). */
describe('the command line', () => {
  const argv = ['node', 'cli.js', 'duplex-a', '--id', 'tower-a', '--region', 'EMEA', '--confirm'];

  it('reads the value after a flag, and nothing for a flag that is not given', () => {
    expect(flag('id', argv)).toBe('tower-a');
    expect(flag('region', argv)).toBe('EMEA');
    expect(flag('urn', argv)).toBeUndefined();
    expect(has('confirm', argv)).toBe(true);
    expect(has('headed', argv)).toBe(false);
  });

  it('refuses the next flag as a value: --id --confirm is not the id "--confirm"', () => {
    expect(() => flag('id', ['node', 'cli.js', '--id', '--confirm'])).toThrow(UsageError);
    expect(() => flag('id', ['node', 'cli.js', '--id', '--confirm'])).toThrow(
      '--id needs a value.',
    );
    // A flag at the very end has no value either.
    expect(() => flag('region', ['node', 'cli.js', 'duplex-a', '--region'])).toThrow(UsageError);
  });
});
