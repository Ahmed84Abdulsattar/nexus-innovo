import { ApiResponse } from '@nestjs/swagger';
import { PROBLEM_JSON, type ProblemCode } from '@nexus/shared';

const CODE_DESCRIPTION =
  'Stable machine-readable case (docs/10 "Errors"). Tell the cases apart by `code`, never by parsing `detail`.';

/** ProblemDetails plus a `code` limited to `codes` (required on 409; optional on 422, where validation has none). */
function codedProblem(codes: readonly ProblemCode[], required: boolean): Record<string, unknown> {
  return {
    allOf: [
      { $ref: '#/components/schemas/ProblemDetails' },
      {
        type: 'object',
        properties: {
          code: { type: 'string', enum: [...new Set(codes)], description: CODE_DESCRIPTION },
        },
        ...(required ? { required: ['code'] } : {}),
      },
    ],
  };
}

/**
 * Declares a route's 409 with the codes it can answer. `data_busy` (the data was held by another change, S4-03
 * follow-up) is added to every admin write, because each runs through `adminWrite()`.
 */
export function ApiConflictCodes(
  codes: readonly ProblemCode[],
  description: string,
): MethodDecorator & ClassDecorator {
  return ApiResponse({
    status: 409,
    description: `${description} \`data_busy\`: another change held the data; nothing was changed, retry.`,
    content: { [PROBLEM_JSON]: { schema: codedProblem([...codes, 'data_busy'], true) as never } },
  });
}

/**
 * Declares a route's own 429 (a feature limit, not the flood guards) with its code. The response always carries
 * `Retry-After` (seconds).
 */
export function ApiTooManyRequestsCodes(
  codes: readonly ProblemCode[],
  description: string,
): MethodDecorator & ClassDecorator {
  return ApiResponse({
    status: 429,
    description: `${description} Always carries \`Retry-After\` (seconds). The flood guards (per address, per user) answer 429 without \`code\`.`,
    headers: {
      'Retry-After': {
        description: 'Seconds to wait before trying again.',
        schema: { type: 'integer' },
      },
    },
    content: { [PROBLEM_JSON]: { schema: codedProblem(codes, false) as never } },
  });
}

/** Declares a route's own 503 (an outside system it needs is not there) with its code. */
export function ApiServiceUnavailableCodes(
  codes: readonly ProblemCode[],
  description: string,
): MethodDecorator & ClassDecorator {
  return ApiResponse({
    status: 503,
    description,
    content: { [PROBLEM_JSON]: { schema: codedProblem(codes, true) as never } },
  });
}

/**
 * Declares a route's 422 with the codes of its own checks. A body, query or parameter that fails its zod schema is
 * also 422, without `code` and with `errors`.
 */
export function ApiUnprocessableCodes(
  codes: readonly ProblemCode[],
  description: string,
): MethodDecorator & ClassDecorator {
  return ApiResponse({
    status: 422,
    description: `${description} A request that fails validation has no \`code\` and lists \`errors\`.`,
    content: { [PROBLEM_JSON]: { schema: codedProblem(codes, false) as never } },
  });
}
