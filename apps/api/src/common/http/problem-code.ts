import { ConflictException, HttpException, UnprocessableEntityException } from '@nestjs/common';
import { PROBLEM_CODES, type ProblemCode } from '@nexus/shared';

const KNOWN = new Set<string>(PROBLEM_CODES);

/**
 * 409 with a stable `code` in the problem body (docs/10 "Errors"). `detail` is the text for people, unchanged;
 * clients tell the cases apart by `code`.
 */
export function conflict(code: ProblemCode, detail: string): ConflictException {
  return new ConflictException({ message: detail, code });
}

/** 422 with a stable `code`. The problem `detail` of a 422 stays the fixed text (docs/10); `code` says which case. */
export function unprocessableWithCode(
  code: ProblemCode,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({ message, code });
}

/** The `code` an exception carries, when it is one of PROBLEM_CODES (anything else is never echoed). */
export function problemCodeOf(exception: HttpException): ProblemCode | undefined {
  const body = exception.getResponse();
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' && KNOWN.has(code) ? (code as ProblemCode) : undefined;
}
