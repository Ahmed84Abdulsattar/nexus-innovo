import { redactSecrets } from '@nexus/shared';

const MAX_CHARS = 300;

/**
 * THE sanitiser for error text that is logged or stored (`sync_run.error`, warnings, pool errors).
 * One set of rules (L2):
 * - database errors (SQLSTATE code): only the name and the code;
 * - Node network errors (ECONNREFUSED, ENOTFOUND ...): only the name and the code, because their
 *   message carries hosts and IPs;
 * - everything else: URLs become `[url]`, `Bearer` tokens and key=value secrets are redacted,
 *   control characters are removed, and the text is cut to about 300 characters.
 */
export function sanitizeErrorText(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return `${clean(error.name)} (SQLSTATE ${code})`;
  }
  // Node network errors and any other upper-case code (ECONNREFUSED, ERR_X, ...): name and code only.
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) {
    return `${clean(error.name)} ${code}`;
  }
  return clean(`${error.name}: ${redactSecrets(error.message)}`);
}

/** Moved to @nexus/shared (the health API uses it too); kept here as a re-export. */
export { redactSecrets } from '@nexus/shared';

function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return stripped.length > MAX_CHARS ? `${stripped.slice(0, MAX_CHARS)}...` : stripped;
}
