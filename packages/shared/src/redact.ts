/**
 * Redaction of secrets in free text that is logged, stored or shown (error messages). One rule set, used by
 * the connectors' error sanitiser and by the health API when it reads `sync_run.error`.
 * URLs become `[url]`, bare JWTs `[jwt]`, `Bearer` tokens and key=value secrets are redacted.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g, '[jwt]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?<![A-Za-z0-9])[A-Za-z0-9_-]*(password|passwd|pwd|token|secret|key|authorization)["']?\s*[=:]\s*("[^"]*"|'[^']*'|(?:(?:Basic|Bearer|Token)\s+)?[^\s"',;]+)/gi,
      '$1=[redacted]',
    );
}
