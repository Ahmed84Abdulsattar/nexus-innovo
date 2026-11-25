import {
  Controller,
  Get,
  Header,
  Inject,
  Query,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AUDIT_DEFAULT_RANGE_DAYS,
  AUDIT_MAX_RANGE_DAYS,
  auditListQuerySchema,
  auditPageSchema,
} from '@nexus/shared';
import { createZodDto, ZodResponse } from 'nestjs-zod';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth/decorators.js';
import { createDto } from '../../common/http/dto.js';
import { AUDIT_REPOSITORY, type AuditKeyset, type AuditRepository } from './audit.repository.js';

class AuditListQueryDto extends createZodDto(auditListQuerySchema) {}
class AuditPageDto extends createDto(auditPageSchema) {}

const DAY_MS = 86_400_000;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** audit.log.id is a bigint: 19 digits can still be too big for it. */
const MAX_BIGINT = 2n ** 63n - 1n;

const cursorSchema = z.object({
  at: z.string().regex(TIMESTAMP),
  id: z
    .string()
    .regex(/^\d{1,19}$/)
    .refine((v) => BigInt(v) <= MAX_BIGINT, { message: 'Out of range.' }),
  /** The lower bound the first page resolved, so a default range does not slide between pages. */
  f: z.iso.datetime(),
});

export function encodeAuditCursor(keyset: AuditKeyset, from: Date): string {
  return Buffer.from(
    JSON.stringify({ at: keyset.at, id: keyset.id, f: from.toISOString() }),
  ).toString('base64url');
}

export function decodeAuditCursor(cursor: string): { keyset: AuditKeyset; from: Date } {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    // `at` goes into a typed SQL comparison: it must be a real instant that reads back the same
    // (2026-02-31 would silently become 3 March).
    const instant = new Date(parsed.at);
    if (
      Number.isFinite(instant.getTime()) &&
      instant.toISOString().slice(0, 19) === parsed.at.slice(0, 19)
    ) {
      return { keyset: { at: parsed.at, id: parsed.id }, from: new Date(parsed.f) };
    }
  } catch {
    // falls through to the same error
  }
  throw new UnprocessableEntityException('Invalid cursor.');
}

@ApiTags('audit')
@Controller('admin/audit')
export class AuditController {
  constructor(@Inject(AUDIT_REPOSITORY) private readonly repository: AuditRepository) {}

  /**
   * docs/10. The audit log, newest first. Admin-wide (not project-scoped, it has no project column);
   * only audit.read can call it. Always time-bounded: default the last 7 days, at most 400 days.
   */
  @RequirePermission('audit.read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ZodResponse({ status: 200, description: 'Audit rows, newest first.', type: AuditPageDto })
  async list(@Query() query: AuditListQueryDto): Promise<AuditPageDto> {
    const decoded = query.cursor ? decodeAuditCursor(query.cursor) : null;
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from
      ? new Date(query.from)
      : (decoded?.from ?? new Date(to.getTime() - AUDIT_DEFAULT_RANGE_DAYS * DAY_MS));
    if (!(from < to)) throw new UnprocessableEntityException('`from` must be before `to`.');
    if (to.getTime() - from.getTime() > AUDIT_MAX_RANGE_DAYS * DAY_MS) {
      throw new UnprocessableEntityException(
        `The time range is at most ${AUDIT_MAX_RANGE_DAYS} days.`,
      );
    }
    const { items, next } = await this.repository.list(
      {
        from,
        to,
        actor: query.actor,
        action: query.action,
        targetType: query.targetType,
        targetId: query.targetId,
      },
      query.limit,
      decoded?.keyset ?? null,
    );
    return { items, nextCursor: next ? encodeAuditCursor(next, from) : null };
  }
}
