import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  assetParametersResponseSchema,
  explorerQuerySchema,
  explorerResponseSchema,
  PROBLEM_JSON,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { Readable } from 'node:stream';
import { CurrentAudit } from '../../common/audit/audit-context.js';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { CurrentAuth, type CurrentAuthValue } from '../access/current-auth.js';
import { UUID } from '../trends/trends.controller.js';
import { ExplorerService } from './explorer.service.js';
import { ExportLimiter } from './export-limiter.js';
import { ExportSendLimit, type SendingResponse } from './export-send-limit.js';

class ExplorerQueryDto extends createZodDto(explorerQuerySchema) {}
class ExplorerResponseDto extends createDto(explorerResponseSchema) {}
class AssetParametersDto extends createDto(assetParametersResponseSchema) {}

const NOT_FOUND = {
  status: 404,
  description: "An asset is unknown or out of the caller's project scope.",
  content: { [PROBLEM_JSON]: { schema: { $ref: '#/components/schemas/ProblemDetails' } } },
} as const;

/**
 * The data explorer (S7-01, R-50): any asset, any parameter DATOMS sends, a time range, min / avg / max
 * per bucket, optionally compared with the previous period. Nothing is summed across series. History
 * is scoped by `core.asset_project_period` (docs/08 section 4).
 */
@ApiTags('explorer')
@Controller()
export class ExplorerController {
  constructor(
    @Inject(ExplorerService) private readonly service: ExplorerService,
    @Inject(ExportLimiter) private readonly limiter: ExportLimiter,
    @Inject(ExportSendLimit) private readonly sendLimit: ExportSendLimit,
  ) {}

  /** The parameters one asset reports, for the explorer's pickers. */
  @RequirePermission('explorer.use')
  @Get('assets/:assetId/parameters')
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Parameters of the asset.', type: AssetParametersDto })
  async parameters(
    @CurrentAuth() auth: CurrentAuthValue,
    @Param('assetId') assetId: string,
  ): Promise<AssetParametersDto> {
    if (!UUID.test(assetId)) throw new NotFoundException('Asset not found.');
    const result = await this.service.parameters(auth.access, assetId.toLowerCase());
    if (!result) throw new NotFoundException('Asset not found.');
    return result;
  }

  @RequirePermission('explorer.use')
  @Post('explorer/query')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ZodResponse({ status: 200, description: 'Series with buckets.', type: ExplorerResponseDto })
  async query(
    @CurrentAuth() auth: CurrentAuthValue,
    @Body() body: ExplorerQueryDto,
  ): Promise<ExplorerResponseDto> {
    return this.service.query(auth.access, body);
  }

  /** The same body as `query`, as CSV. The `export.explorer_csv` audit row is written before the first byte. */
  @RequirePermission('explorer.export')
  @Post('explorer/export')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiResponse(NOT_FOUND)
  @ApiProduces('text/csv')
  @ApiResponse({
    status: 200,
    description:
      'CSV in UTF-8, one row per bucket (a header row first). The file starts with a UTF-8 byte order mark (the bytes EF BB BF), so Excel shows non-ASCII names correctly; a reader that does not strip it finds it before the first header name. Text cells are guarded against formula injection.',
    content: { 'text/csv': { schema: { type: 'string' } } },
  })
  async export(
    @CurrentAuth() auth: CurrentAuthValue,
    @CurrentAudit() context: AuditContext,
    @Body() body: ExplorerQueryDto,
    @Res({ passthrough: true }) reply: { raw: SendingResponse },
  ): Promise<StreamableFile> {
    // The whole request, read and send, fits in EXPORT_MAX_SEND_SECONDS: the timer starts now, and the read is
    // told when it runs out (export-send-limit.ts). A client that does not take the file is cut at that time; the
    // close below frees the slot. An answer that ends early (403, 429, 503) closes the response and clears it.
    const watch = this.sendLimit.watch(reply.raw, auth.access.userId);
    if (!(await this.service.exportEnabled())) {
      throw new ForbiddenException('CSV export is turned off.');
    }
    // 429 + Retry-After when this user or this instance already runs its share of exports (A-M2b).
    const release = this.limiter.acquire(auth.access.userId);
    try {
      const { lines } = await this.service.exportCsv(auth.access, body, context, () => watch.cutAt);
      const day = new Date().toISOString().slice(0, 10);
      const stream = Readable.from(lines, { objectMode: false });
      // The rows stay in memory until the response has been sent, so the slot is held until the response is closed
      // (sent whole, or the client left), not until the rows have been read: with compression the compressor reads
      // them all long before the last byte is on the wire (P2-COMPRESS). A client that has left already gives no
      // further 'close'; the stream is then closed as soon as it is handed over, and that frees the slot.
      if (reply.raw.destroyed) stream.once('close', release);
      else reply.raw.once('close', release);
      return new StreamableFile(stream, {
        type: 'text/csv; charset=utf-8',
        disposition: `attachment; filename="nexus-explorer-${day}.csv"`,
      });
    } catch (error) {
      release();
      // A read that ran out of the request's time is a cut like any other (one csv_export_cut line), not a 503.
      this.sendLimit.cutIfDue(watch);
      throw error;
    }
  }
}
