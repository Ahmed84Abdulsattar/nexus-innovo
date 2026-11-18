import { isIP } from 'node:net';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { clientCorrelationId, correlationId } from '../http/correlation.js';
import type { AuthRequest } from '../auth/request.js';

/** Who did it and from where: the part of an audit row that comes from the request. */
export interface AuditContext {
  /** Null for system actions. */
  actor: { userId: string; oid?: string; displayName?: string } | null;
  /** The cleaned `request.ip` (the real client when TRUST_PROXY is set, docs/08 section 6). */
  ip?: string;
  userAgent?: string;
  /** The server-generated request id, stored as `correlation_id` (the same as the error body's). */
  requestId?: string;
  /** The caller's own X-Correlation-Id (checked), stored as `details.clientCorrelationId`. */
  clientCorrelationId?: string;
}

export function auditContextFromRequest(request: AuthRequest): AuditContext {
  const userAgent = request.headers['user-agent'];
  const requestId = correlationId(request);
  const client = clientCorrelationId(request.headers);
  const auth = request.auth;
  return {
    actor: auth
      ? {
          userId: auth.userId,
          oid: auth.oid,
          ...(auth.displayName ? { displayName: auth.displayName } : {}),
        }
      : null,
    ...(request.ip !== undefined && isIP(request.ip) !== 0 ? { ip: request.ip } : {}),
    ...(typeof userAgent === 'string' ? { userAgent } : {}),
    ...(requestId ? { requestId } : {}),
    ...(client ? { clientCorrelationId: client } : {}),
  };
}

/**
 * Handler parameter: the audit context of the current request. Pass it to AuditWriter.record in the
 * same transaction as the change:
 *
 *   await db.transaction().execute(async (trx) => {
 *     await trx.updateTable(...).execute();
 *     await this.audit.record({ action: 'settings.changed', ... }, ctx, trx);
 *   });
 */
export const CurrentAudit = createParamDecorator((_data: unknown, ctx: ExecutionContext) =>
  auditContextFromRequest(ctx.switchToHttp().getRequest<AuthRequest>()),
);
