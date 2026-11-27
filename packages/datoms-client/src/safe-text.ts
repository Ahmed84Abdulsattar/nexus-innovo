/**
 * A small error-text sanitiser for this package (L2). It must not depend on connectors-core, so it
 * repeats the core rules in short form: an error with a code keeps only its name and code; any other
 * message has URLs and key=value secrets removed, control characters dropped, and is cut at 200
 * characters. Use it wherever an error is logged or stored (never `error.message` directly).
 */
export function safeErrorText(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && /^([0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,63})$/.test(code)) {
    return `${error.name} ${code}`;
  }
  const redacted = error.message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g, '[jwt]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9])[A-Za-z0-9_-]*(password|passwd|pwd|token|secret|key|authorization)["']?\s*[=:]\s*("[^"]*"|'[^']*'|(?:(?:Basic|Bearer|Token)\s+)?[^\s"',;]+)/gi,
      '$1=[redacted]',
    )
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim();
  return `${error.name}: ${redacted}`.slice(0, 200);
}
