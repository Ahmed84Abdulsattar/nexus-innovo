import { HttpException, HttpStatus } from '@nestjs/common';
import type { ProblemCode } from '@nexus/shared';

/**
 * 503 with a stable `code` and a fixed detail in the problem body (docs/10 "Errors"): something outside Nexus that
 * a route needs did not answer, and the client may try again. ProblemJsonFilter gives every other 5xx the generic
 * detail and no code; this one keeps both, because the caller that raises it has already logged why (by a fixed
 * reason, never the outside system's text) and both texts are fixed here in the code.
 */
export class UnavailableException extends HttpException {
  constructor(
    readonly code: ProblemCode,
    readonly detail: string,
  ) {
    super({ message: detail, code }, HttpStatus.SERVICE_UNAVAILABLE);
  }
}
