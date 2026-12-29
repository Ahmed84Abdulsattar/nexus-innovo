import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import {
  PROBLEM_JSON,
  type ProblemCode,
  type ProblemDetails,
  type ProblemFieldError,
} from '@nexus/shared';
import { ZodValidationException } from 'nestjs-zod';
import { correlationId } from './correlation.js';
import { FieldErrorException } from './field-error.js';
import { problemCodeOf } from './problem-code.js';
import { RetryLaterException, TooManyRequestsException } from '../rate-limit/rate-limit.js';
import { UnavailableException } from './unavailable.js';
import type { ZodError } from 'zod';

interface Reply {
  status(code: number): Reply;
  header(name: string, value: string): Reply;
  hasHeader(name: string): boolean;
  send(body: unknown): Reply;
}
interface Req {
  id?: string;
  headers: Record<string, string | string[] | undefined>;
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Content Too Large',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

/**
 * RFC 9457 errors for every response (docs/10): { type, title, status, detail, correlationId }.
 * The body matches `problemDetailsSchema` in @nexus/shared, which is also the OpenAPI component.
 * Input that fails a zod DTO is 422 with the field failures in `errors` (docs/10), not Nest's 400. The API's own checks
 * (`FieldErrorException`, Q114) answer the same shape with their one failure.
 */
@Catch()
export class ProblemJsonFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemJsonFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<Reply>();
    const request = http.getRequest<Req>();

    const cid = correlationId(request);
    let status = 500;
    let detail = GENERIC_DETAIL;
    let errors: ProblemFieldError[] | undefined;
    let code: ProblemCode | undefined;
    if (exception instanceof ZodValidationException) {
      status = 422;
      const issues = (exception.getZodError() as ZodError).issues;
      errors = issues.slice(0, MAX_FIELD_ERRORS).map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      const omitted = issues.length - errors.length;
      detail =
        VALIDATION_DETAIL +
        (omitted > 0 ? ` ${omitted} more error${omitted === 1 ? '' : 's'} not shown.` : '');
    } else if (exception instanceof FieldErrorException) {
      status = 422;
      errors = [{ path: exception.path, message: exception.message }];
      detail = VALIDATION_DETAIL;
    } else if (exception instanceof UnavailableException) {
      // A coded 503 (for example `model_host_unavailable`): its code and its fixed detail are shown. Its raiser
      // logged the reason, so it is not logged again below as an unexpected error.
      status = exception.getStatus();
      detail = exception.detail;
      code = exception.code;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      detail = detailFor(status, () => messageOf(exception));
      code = status < 500 ? problemCodeOf(exception) : undefined;
    } else {
      // Errors raised by the framework itself (malformed JSON, oversized body) carry a 4xx code.
      const code = (exception as { statusCode?: unknown } | null)?.statusCode;
      if (typeof code === 'number' && code >= 400 && code < 500) {
        status = code;
        detail = detailFor(status, () => GENERIC_DETAIL);
      }
    }
    if (status >= 500 && !(exception instanceof UnavailableException)) {
      // Never put the cause in the response; the correlationId links it to this log line.
      const stack = exception instanceof Error ? exception.stack : String(exception);
      this.logger.error(`status=${status} correlationId=${cid ?? '-'} ${stack}`);
    }

    reply.status(status).header('content-type', PROBLEM_JSON);
    // An error is never kept by a browser or a proxy, whoever raised it (a guard, a pipe or a handler). A route
    // that set its own Cache-Control keeps it.
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    if (status === 401) reply.header('www-authenticate', 'Bearer');
    if (exception instanceof TooManyRequestsException || exception instanceof RetryLaterException) {
      reply.header('retry-after', String(exception.retryAfterSeconds));
    }
    if (exception instanceof RetryLaterException) detail = BUSY_READ_DETAIL;
    const body: ProblemDetails & { code?: ProblemCode } = {
      type: 'about:blank',
      title: TITLES[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error'),
      status,
      detail,
      correlationId: cid,
      ...(code ? { code } : {}),
      ...(errors ? { errors } : {}),
    };
    reply.send(body);
  }
}

const GENERIC_DETAIL = 'Unexpected error.';
/** The fixed detail of every 422 that carries `errors`. */
const VALIDATION_DETAIL = 'The request did not pass validation.';
/** The fixed detail of a RetryLaterException (a 503 the client may retry). */
const BUSY_READ_DETAIL = 'The data is busy. Try again shortly.';
const MAX_FIELD_ERRORS = 20;
/** Only these statuses may show the handler's own message; everything else gets fixed text. */
const OWN_MESSAGE = new Set([401, 403, 409, 429]);

function detailFor(status: number, own: () => string): string {
  if (OWN_MESSAGE.has(status)) return own();
  if (status === 404) return 'Not found.';
  if (status >= 500) return GENERIC_DETAIL;
  return `${TITLES[status] ?? 'Request error'}.`;
}

function messageOf(exception: HttpException): string {
  const body = exception.getResponse();
  if (typeof body === 'string') return body;
  const message = (body as { message?: unknown }).message;
  if (Array.isArray(message)) return message.join('; ');
  return typeof message === 'string' ? message : exception.message;
}
