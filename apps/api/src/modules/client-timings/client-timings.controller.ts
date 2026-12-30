import { Body, Controller, HttpCode, Inject, Post } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE, clientTimingsBodySchema } from '@nexus/shared';
import { createZodDto } from 'nestjs-zod';
import { AnySignedIn } from '../../common/auth/decorators.js';
import { PerUserLimit } from '../../common/rate-limit/per-user-limit.js';
import { ApiTooManyRequestsCodes } from '../../openapi/problem-responses.js';
import { CLIENT_TIMINGS_SINK, type ClientTimingsSink } from './client-timings.sink.js';

class ClientTimingsBodyDto extends createZodDto(clientTimingsBodySchema) {}

/**
 * `POST /v1/client-timings` (P2-36a; `06` section 8.5; docs/10 "Client timings"): the timing marks the viewer sets
 * while a model or a sheet loads, written as metric lines.
 *
 * - `@AnySignedIn`: a mark belongs to no project, so there is no permission and no scope to check (docs/10 lists
 *   the route with the other `@AnySignedIn` ones). It needs a valid token, so nobody outside can fill the log.
 * - The body is the strict schema of `@nexus/shared`: 1 to 20 marks, every number bounded, any other field a 422.
 * - Its own limit per user (10 calls a minute), counted before the body is checked (a refused body counts too); then 429
 *   `client_timings_rate_limited`. The limit counts in memory, keyed by the verified token's user, and logs nothing.
 * - **Nothing about the caller is recorded:** the handler does not read who called, and the metric line holds the
 *   fields of the mark only (client-timings.sink.ts). The API writes no request log line of its own; the request
 *   record of Application Insights has the route template, the status and the time, never the user.
 * - Nothing is stored in the database. 204 with no body.
 */
@ApiTags('client-timings')
@Controller('client-timings')
export class ClientTimingsController {
  constructor(@Inject(CLIENT_TIMINGS_SINK) private readonly sink: ClientTimingsSink) {}

  @AnySignedIn()
  @PerUserLimit({
    name: 'client-timings',
    maxPerMinute: CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE,
    code: 'client_timings_rate_limited',
    message: 'Too many timing calls. Try again later.',
  })
  @Post()
  @HttpCode(204)
  @ApiOperation({
    operationId: 'sendClientTimings',
    summary: 'Timing marks of the model and sheet viewer (no user data).',
  })
  @ApiResponse({ status: 204, description: 'The marks were written as metrics.' })
  @ApiTooManyRequestsCodes(
    ['client_timings_rate_limited'],
    'This user sent more than 10 calls in a minute; the marks of this call were not written.',
  )
  send(@Body() body: ClientTimingsBodyDto): void {
    this.sink.write(body.marks);
  }
}
