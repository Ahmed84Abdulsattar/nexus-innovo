import type { AutodeskEndpointClass } from './endpoints.js';

/**
 * The errors of this package. Each has a FIXED message and a fixed code (docs/07b section 7, rule 6): never
 * Autodesk's text, never a body, a header, an address or a token. Their text is stored (`sync_run.error`) and shown
 * on the admin health screen. They carry no `cause`: a network error's cause can hold an address, and a signed
 * address is a secret.
 */

/** Short fixed codes. They are also the codes of `health()`. */
export type AutodeskErrorCode =
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'unreachable'
  | 'invalid_answer'
  | 'not_ready';

/** A request to Autodesk failed. */
export class AutodeskRequestError extends Error {
  override readonly name = 'AutodeskRequestError';
  constructor(
    readonly endpointClass: AutodeskEndpointClass,
    readonly code: AutodeskErrorCode,
    /** The HTTP status, when there was an answer. */
    readonly status?: number,
  ) {
    super(
      `autodesk: the ${endpointClass} request failed (${code}${status !== undefined ? `, HTTP ${status}` : ''})`,
    );
  }
}

/** The service account is not configured, or its configuration cannot be used. Start-up fails with this. */
export class AutodeskConfigError extends Error {
  override readonly name = 'AutodeskConfigError';
  constructor(
    /** Environment variable names or fixed reasons. Never a value. */
    readonly problems: readonly string[],
  ) {
    super(`autodesk: the service account is not configured (${problems.join(', ')})`);
  }
}

/** A scope this package never asks for (anything that can write or start a job). */
export class AutodeskScopeError extends Error {
  override readonly name = 'AutodeskScopeError';
  constructor() {
    super('autodesk: this scope is never requested (read scopes only)');
  }
}

/** The file is larger than the caller allows. Recognised by `name` (the same name as in the test kit). */
export class SourceFileTooLargeError extends Error {
  override readonly name = 'SourceFileTooLargeError';
  constructor() {
    super('the file is larger than the caller allows');
  }
}
