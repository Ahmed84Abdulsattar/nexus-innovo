import { Controller, Get, Header, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  BUCKET_SECONDS,
  HISTORY_TIMEZONE,
  isLocationKey,
  trendQuerySchema,
  trendResponseSchema,
  type HistoryResolution,
  type TrendRange,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { fieldError } from '../../common/http/field-error.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { HistoryReader, TooManyPointsError } from './history-reader.js';

class TrendQueryDto extends createZodDto(trendQuerySchema) {}
class TrendResponseDto extends createDto(trendResponseSchema) {}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

/**
 * Resolution and window of each trend range (docs/10): day = 5-minute buckets (hourly when the window
 * is older than `retention.rollup_5m_days`), week = hourly, month and year = daily Asia/Dubai buckets.
 */
export async function trendWindow(
  reader: HistoryReader,
  range: TrendRange,
  end: Date,
  now: Date,
  rollup5mDays: number,
): Promise<{ from: Date; to: Date; resolution: HistoryResolution }> {
  switch (range) {
    case 'day': {
      const from = new Date(end.getTime() - DAY_MS);
      const resolution = from.getTime() >= now.getTime() - rollup5mDays * DAY_MS ? '5m' : '1h';
      return { from, to: end, resolution };
    }
    case 'week':
      return { from: new Date(end.getTime() - 7 * DAY_MS), to: end, resolution: '1h' };
    case 'month':
      return { ...(await reader.dubaiDayWindow(end, 30)), resolution: '1d' };
    case 'year':
      return { ...(await reader.dubaiDayWindow(end, 365)), resolution: '1d' };
  }
}

/**
 * Trend chart data for one asset parameter (S5-03, R-32): per bucket min / avg / max / last / count as
 * Nexus stored them, never raw readings. A bucket with no data is absent (a gap), never filled.
 * Scope is by `core.asset_project_period` (docs/08 section 4), so an asset that moved shows each project
 * only its own period. An all-projects admin also gets an asset with no project, its whole history (Q112).
 */
@ApiTags('assets')
@Controller('assets/:assetId')
export class TrendsController {
  constructor(@Inject(HistoryReader) private readonly reader: HistoryReader) {}

  @RequirePermission('telemetry.history')
  @Get('trend')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Trend buckets.', type: TrendResponseDto })
  async trend(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('assetId') assetId: string,
    @Query() query: TrendQueryDto,
  ): Promise<TrendResponseDto> {
    if (!UUID.test(assetId)) throw new NotFoundException('Asset not found.');
    const id = assetId.toLowerCase();
    const asset = await this.reader.openAsset(auth.access, id);
    if (!asset) throw new NotFoundException('Asset not found.');

    const now = new Date();
    const settings = await this.reader.settings();
    const end = query.end ? new Date(query.end) : now;
    const { from, to, resolution } = await trendWindow(
      this.reader,
      query.range,
      end,
      now,
      settings.rollup5mDays,
    );

    const meta = (await this.reader.parameterMeta([asset], [query.parameter])).get(
      `${asset.id}|${query.parameter}`,
    );
    const withheld = isLocationKey(query.parameter) && !asset.locationShown;
    let points: TrendResponseDto['points'] = [];
    if (!withheld && !meta?.isHidden) {
      try {
        points = await this.reader.points(
          auth.access,
          { assetId: asset.id, key: query.parameter, unassigned: asset.unassigned },
          resolution,
          from,
          to,
          settings,
        );
      } catch (error) {
        if (error instanceof TooManyPointsError) {
          throw fieldError('range', 'Too many points: choose a shorter range.');
        }
        throw error;
      }
    }
    return {
      assetId: asset.id,
      parameter: query.parameter,
      displayName: meta?.displayName ?? null,
      unit: meta?.unit ?? null,
      displayFormat: meta?.displayFormat ?? null,
      range: query.range,
      from: from.toISOString(),
      to: to.toISOString(),
      resolution,
      bucketSeconds: BUCKET_SECONDS[resolution],
      timezone: HISTORY_TIMEZONE,
      withheld,
      points,
    };
  }
}
