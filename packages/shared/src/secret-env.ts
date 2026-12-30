/**
 * A set of environment values in which some are SECRETS (P2-SEC, Q795): every value reads by name
 * (`env.AUTODESK_CLIENT_SECRET`), but a logged config never prints a secret. The secrets are getters that are not
 * enumerable, so `JSON.stringify`, `util.inspect`, `console.log`, `Object.keys`/`values`/`entries` and a spread
 * (`{ ...env }`) leave them out, and `toJSON` and Node's `util.inspect.custom` show `[redacted]` for a secret that
 * is set. The object is frozen. Used for the Autodesk variables by the API (`config.autodesk.env`) and the worker
 * (`WorkerConfig.autodesk.env`).
 *
 * No Node import: the web app builds this package too, so the inspect symbol is taken by its registered name.
 */
export const REDACTED = '[redacted]';

/** Node's `util.inspect.custom` (a registered symbol, the same in every realm). */
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

export function hideSecretValues<V extends string | undefined>(
  values: Readonly<Record<string, V>>,
  secretNames: readonly string[],
): Readonly<Record<string, V>> {
  const out: Record<string, V> = {};
  const shown: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(values)) {
    if (secretNames.includes(name)) {
      Object.defineProperty(out, name, { get: () => value, enumerable: false });
      shown[name] = value === undefined ? undefined : REDACTED;
    } else {
      out[name] = value;
      shown[name] = value;
    }
  }
  const view = (): Record<string, string | undefined> => ({ ...shown });
  Object.defineProperty(out, 'toJSON', { value: view, enumerable: false });
  Object.defineProperty(out, INSPECT_CUSTOM, { value: view, enumerable: false });
  return Object.freeze(out);
}
