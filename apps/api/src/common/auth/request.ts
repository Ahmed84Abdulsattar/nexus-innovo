import type { AccessContext } from './access-context.js';

/** Set by EntraJwtGuard on authenticated requests. */
export interface AuthPrincipal {
  oid: string;
  userId: string;
  displayName?: string;
  email?: string;
  access: AccessContext;
  /** The `groups` claim of this request's token (unchecked strings). The admin last-admin check needs them. */
  groupIds?: string[];
}

/** The parts of the (Fastify) request the auth code touches. */
export interface AuthRequest {
  id?: string;
  /** Client address as Fastify sees it (cleaned in applySecurity; the real client only when TRUST_PROXY is set, docs/08 section 6). */
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  auth?: AuthPrincipal;
}
