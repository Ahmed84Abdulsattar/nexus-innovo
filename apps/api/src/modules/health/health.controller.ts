import { Controller, Get, Header, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { healthLiveSchema, healthReadySchema } from '@nexus/shared';
import { ZodResponse } from 'nestjs-zod';
import { createDto } from '../../common/http/dto.js';
import { Public } from '../../common/auth/decorators.js';
import { ReadinessService } from './readiness.service.js';

/** The part of the Fastify reply this controller uses (fastify is not a direct dependency). */
interface Reply {
  status(code: number): unknown;
}

class HealthLiveDto extends createDto(healthLiveSchema) {}
class HealthReadyDto extends createDto(healthReadySchema) {}

/**
 * Probes. /health/* is the one @Public area (docs/10).
 * - `live`: the process is up. Never touches the database, so a database outage does not make the
 *   platform restart healthy containers.
 * - `ready`: the database answers, so this replica can serve requests (S1-09b).
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly readiness: ReadinessService) {}

  @Public()
  @Get('live')
  @ZodResponse({ status: 200, description: 'The process is up.', type: HealthLiveDto })
  live(): HealthLiveDto {
    return { status: 'ok' };
  }

  @Public()
  @Get('ready')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'The database answers.', type: HealthReadyDto })
  @ZodResponse({
    status: 503,
    description:
      'The database did not answer within 2 seconds. The body is `{ "status": "unavailable" }` and nothing else: no reason, version or host name (not problem+json; a probe reads the status code).',
    type: HealthReadyDto,
  })
  async ready(@Res({ passthrough: true }) reply: Reply): Promise<HealthReadyDto> {
    if (await this.readiness.isReady()) return { status: 'ok' };
    reply.status(503);
    return { status: 'unavailable' };
  }
}
