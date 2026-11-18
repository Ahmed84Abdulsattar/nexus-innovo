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
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `${clean(error.name)} ${code}`;
  return clean(`${error.name}: ${redactSecrets(error.message)}`);
}

/** URLs, Bearer tokens and key=value / "key":"value" secrets. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9])[A-Za-z0-9_-]*(password|passwd|pwd|token|secret|key|authorization)["']?\s*[=:]\s*("[^"]*"|'[^']*'|(?:(?:Basic|Bearer|Token)\s+)?[^\s"',;]+)/gi,
      '$1=[redacted]',
    );
}

function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return stripped.length > MAX_CHARS ? `${stripped.slice(0, MAX_CHARS)}...` : stripped;
}
