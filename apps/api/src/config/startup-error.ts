/**
 * Text for a start-up failure that is safe to log. The default unhandled-rejection output of Node prints
 * the whole error, and a database connection error carries the host name and address. Same rules as the
 * worker's `sanitizeErrorText`: a database or system error code is shown instead of its message, URLs and
 * secrets in other messages are removed, control characters are stripped and the text is cut.
 */
const MAX_CHARS = 300;

export function safeStartupError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    return `${clean(error.name)} (SQLSTATE ${code})`;
  }
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return `${clean(error.name)} ${code}`;
  return clean(`${error.name}: ${redact(error.message)}`);
}

function redact(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9])[A-Za-z0-9_-]*(password|passwd|pwd|token|secret|key|authorization)["']?\s*[=:]\s*("[^"]*"|'[^']*'|\S+)/gi,
      '$1=[redacted]',
    );
}

function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  return stripped.length > MAX_CHARS ? `${stripped.slice(0, MAX_CHARS)}...` : stripped;
}
