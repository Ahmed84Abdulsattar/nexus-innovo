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
  | 'not_ready'
  /** The hub reported a region that is not on Autodesk's list: nothing is sent with a guessed region. */
  | 'region_unknown'
  /** A signed address that points at a host that is not Autodesk's storage. It is not read. */
  | 'host_not_allowed'
  /** Autodesk gave a token that lives no longer than the caller needs: a new one would be no better. */
  | 'token_too_short'
  /** The bytes that came are not the bytes Autodesk said (its SHA-1). */
  | 'checksum_mismatch'
  /** The caller's signal ended a stream that was being read. */
  | 'aborted';

/** A request to Autodesk failed. */
export class AutodeskRequestError extends Error {
  override readonly name = 'AutodeskRequestError';
  constructor(
    readonly endpointClass: AutodeskEndpointClass,
    readonly code: AutodeskErrorCode,
    /** The HTTP status, when there was an answer. */
    readonly status?: number,
    /** How many requests were sent before this failure, when the transport knows. */
    readonly attempts?: number,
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
  constructor(
    /**
     * How many requests were sent for the read that was cut, when the transport knows (the shape reader reports
     * them, P2-48c). Absent: not known.
     */
    readonly attempts?: number,
  ) {
    super('the file is larger than the caller allows');
  }
}
