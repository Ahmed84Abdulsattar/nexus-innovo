/**
 * The command lines of the bench's commands: one reading of `--name value` for all of them.
 *
 * A value that starts with `--` is the next flag, not a value. `aps:prepare --id --region EMEA` must not take
 * "--region" as the model id, and `aps:ifc-export --id --confirm` must not take "--confirm" as the id and then
 * start a paid job without the confirmation (re-check of PR #25, N3). So a flag without a value is an error.
 */
export class UsageError extends Error {}

/** The value after `--name`, or `undefined` when the flag is not given. Throws when it is given without a value. */
export function flag(name: string, argv: readonly string[] = process.argv): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--'))
    throw new UsageError(`--${name} needs a value.`);
  return value;
}

/** True when the switch `--name` (a flag without a value) is given. */
export function has(name: string, argv: readonly string[] = process.argv): boolean {
  return argv.includes(`--${name}`);
}
