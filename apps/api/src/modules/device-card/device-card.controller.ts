import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Inject,
  NotFoundException,
  Param,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { deviceCardQuerySchema, deviceCardSchema } from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { DEVICE_CARD_REPOSITORY, type DeviceCardRepository } from './device-card.repository.js';

class DeviceCardQueryDto extends createZodDto(deviceCardQuerySchema) {}
class DeviceCardDto extends createDto(deviceCardSchema) {}

const assetIdSchema = z.uuid();

/** Today's date (YYYY-MM-DD) in Dubai. */
const dubaiToday = (): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());

/**
 * The device card of one asset (S6-02, docs/10). There is no `:projectId`, so the scope is the asset's own
 * current project, checked inside the repository query (withProjectScope). An id that is not a UUID, an unknown
 * asset, an out-of-scope asset and (for everyone but an all-projects admin) an asset with no project are all 404.
 */
@ApiTags('assets')
@Controller('assets')
export class DeviceCardController {
  constructor(@Inject(DEVICE_CARD_REPOSITORY) private readonly repository: DeviceCardRepository) {}

  /** Identity, nameplate, status, latest values, position and the observed status timeline of one day. */
  @RequirePermission('asset.read')
  @Get(':assetId')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Device card.', type: DeviceCardDto })
  async card(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('assetId') assetId: string,
    @Query() query: DeviceCardQueryDto,
  ): Promise<DeviceCardDto> {
    if (!assetIdSchema.safeParse(assetId).success) throw new NotFoundException('Asset not found.');
    // Interim (Q68): without telemetry.history only today's timeline; another day is 403. It depends only on the
    // caller and the date, so it reveals nothing about the asset.
    if (
      query.date !== undefined &&
      query.date !== dubaiToday() &&
      !auth.access.permissions.has('telemetry.history')
    ) {
      throw new ForbiddenException('Missing permission.');
    }
    const result = await this.repository.card(auth.access, assetId, query.date);
    if (!result) throw new NotFoundException('Asset not found.');
    return result;
  }
}
