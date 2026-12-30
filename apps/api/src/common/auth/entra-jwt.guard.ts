import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ProblemCode } from '@nexus/shared';
import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import {
  AccessContextService,
  InactiveUserError,
  type SignedInIdentity,
} from './access-context.js';
import { clientCorrelationId, correlationId } from '../http/correlation.js';
import { UserRateLimiter } from '../rate-limit/rate-limit.js';
import { resolveAccessPolicy } from './access-policy.js';
import type { AuthRequest } from './request.js';

export const JWT_KEY_RESOLVER = Symbol('JWT_KEY_RESOLVER');

/** Allowed clock difference between Entra and this server, in seconds. */
const CLOCK_TOLERANCE_SECONDS = 30;

/**
 * The one detail text of every 401 for a token that was sent (docs/08 section 2): a caller never learns
 * which check failed. The cause goes to the debug log. Only a missing header has its own text.
 */
export const INVALID_TOKEN_DETAIL = 'Invalid or expired token.';

/**
 * The 401 of a valid token of a guest (B2B) account (P2-SEC, Q781): Nexus users are Innovo employees only, and
 * external users are out of scope. The signature, issuer, tenant and audience were already proven, so the code
 * tells the web app what to say without telling a forger anything.
 */
export const GUEST_ACCOUNT_CODE: ProblemCode = 'guest_account_refused';
export const GUEST_ACCOUNT_DETAIL = 'Guest accounts cannot sign in to Nexus.';

/** The overage warning is written at most once per user in this time, so one user cannot flood the log. */
export const OVERAGE_LOG_INTERVAL_MS = 5 * 60 * 1000;
/** Upper bound of remembered users; beyond it the oldest entries go. */
const OVERAGE_LOG_MAX_ENTRIES = 1000;

/**
 * Global guard, first step of docs/08 section 2. It
 *  1. refuses handlers without exactly one of @Public / @AnySignedIn / @RequirePermission,
 *  2. lets @Public handlers through without a token,
 *  3. validates the Entra access token (signature against the JWKS, iss, aud, exp, nbf, tid, scp),
 *  4. loads the user and the AccessContext and puts them on the request.
 * Permission checks are in PermissionGuard, which runs next.
 */
@Injectable()
export class EntraJwtGuard implements CanActivate {
  private readonly logger = new Logger(EntraJwtGuard.name);
  /** oid (lower case) to the time its last overage warning was written. */
  private readonly overageLogged = new Map<string, number>();

  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessContextService,
    private readonly userRateLimit: UserRateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JWT_KEY_RESOLVER) private readonly keys: JWTVerifyGetKey,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = resolveAccessPolicy(this.reflector, context.getHandler(), context.getClass());
    if (policy.kind === 'none' || policy.kind === 'conflict') {
      this.logger.error(
        `Refusing ${context.getClass().name}.${context.getHandler().name}: ` +
          (policy.kind === 'none'
            ? 'no @RequirePermission / @AnySignedIn / @Public (default deny)'
            : 'more than one access decorator'),
      );
      throw new ForbiddenException('Access to this endpoint is not configured.');
    }
    if (policy.kind === 'public') return true;

    const request = context.switchToHttp().getRequest<AuthRequest>();
    const payload = await this.verifyToken(bearerToken(request));
    const oid = this.oidOf(payload);
    // Before any database work and before any log line a caller could cause: keyed on the validated
    // oid, and it counts deactivated users and refused (overage) tokens too.
    this.userRateLimit.check(oid);
    this.refuseGuest(payload);
    const identity = this.identityFrom(payload, oid, request);

    let access;
    try {
      access = await this.access.resolve(identity);
    } catch (err) {
      if (err instanceof InactiveUserError) throw new ForbiddenException('User is inactive.');
      throw err;
    }
    request.auth = {
      oid: identity.oid,
      userId: access.userId,
      displayName: identity.displayName,
      email: identity.email,
      access,
      groupIds: identity.groupIds,
    };
    return true;
  }

  private async verifyToken(token: string): Promise<JWTPayload> {
    const { auth } = this.config;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        algorithms: ['RS256'],
        issuer: auth.issuer,
        audience: auth.audiences,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp'],
      }));
    } catch (err) {
      if (err instanceof errors.JOSEError) {
        // Detail is for our logs only; the client just learns the token is not acceptable.
        throw this.invalidToken(err.code);
      }
      // KeySetUnavailableError or anything unexpected: not the caller's fault.
      this.logger.error(err instanceof Error ? err.message : String(err));
      throw new ServiceUnavailableException('Token keys are temporarily unavailable.');
    }

    if (typeof payload['tid'] !== 'string' || payload['tid'].toLowerCase() !== auth.tenantId) {
      throw this.invalidToken('tid is missing or of another tenant');
    }
    // Only tokens issued to the Nexus SPA. Other apps of the tenant must not reach the API even
    // if they obtained the scope. (S0-04 also sets "assignment required" on the enterprise app.)
    const azp = payload['azp'];
    if (typeof azp !== 'string' || azp.toLowerCase() !== auth.webClientId) {
      throw new ForbiddenException('Token was not issued to the Nexus web app.');
    }
    // A valid token without the delegated scope (for example an app-only token) is not for users.
    const scopes = typeof payload['scp'] === 'string' ? payload['scp'].split(' ') : [];
    if (!scopes.includes(auth.requiredScope)) {
      throw new ForbiddenException(`Token lacks the ${auth.requiredScope} scope.`);
    }
    return payload;
  }

  /**
   * Refuses a token of a guest account (Q781). Microsoft's access token claims reference
   * (https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference, `idp`): "This value
   * is identical to the value of the Issuer claim unless the user account isn't in the same tenant as the issuer,
   * such as guests. Use the value of `iss` if the claim isn't present." A guest of another Entra tenant has that
   * tenant's STS address there, a personal account `live.com` or the Microsoft account tenant. So:
   * - no `idp`: a member (the issuer, already checked, is this tenant's);
   * - an `idp` that is this tenant's issuer (the v2 form `iss` has, or the v1 form `https://sts.windows.net/<tid>/`):
   *   a member;
   * - any other `idp`, or one that is not text: a guest, refused (fail closed).
   * Second marker, when the app registration asks for it: the optional claim `acct` is `1` for a guest
   * (https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference). "Assignment required" on
   * the enterprise app stays the main gate (Ahmed's Entra setting); this is the API's own check behind it.
   */
  private refuseGuest(payload: JWTPayload): void {
    const idp = payload['idp'];
    const acct = payload['acct'];
    const guest =
      (idp !== undefined && !(typeof idp === 'string' && this.isOwnIssuer(idp))) ||
      acct === 1 ||
      acct === '1';
    if (!guest) return;
    this.logger.debug('Token rejected: a guest account (idp or acct)');
    throw new UnauthorizedException({ message: GUEST_ACCOUNT_DETAIL, code: GUEST_ACCOUNT_CODE });
  }

  /** This tenant's own issuer, in the v2 form of `iss` or the v1 form of Entra's STS. Compared without case. */
  private isOwnIssuer(value: string): boolean {
    const { issuer, tenantId } = this.config.auth;
    const own = [
      issuer,
      `https://login.microsoftonline.com/${tenantId}/v2.0`,
      `https://sts.windows.net/${tenantId}/`,
    ].map((v) => v.toLowerCase());
    return own.includes(value.trim().toLowerCase());
  }

  /** 401 with the constant text; the cause is for our debug log only. */
  private invalidToken(cause: string): UnauthorizedException {
    this.logger.debug(`Token rejected: ${cause}`);
    return new UnauthorizedException(INVALID_TOKEN_DETAIL);
  }

  private oidOf(payload: JWTPayload): string {
    const oid = payload['oid'];
    if (typeof oid !== 'string' || !GUID.test(oid)) throw this.invalidToken('oid is not a GUID');
    return oid;
  }

  /** True when the warning for this user is due; remembers that it was written. */
  private overageLogDue(oid: string): boolean {
    const key = oid.toLowerCase();
    const now = Date.now();
    const last = this.overageLogged.get(key);
    if (last !== undefined && now - last < OVERAGE_LOG_INTERVAL_MS) return false;
    // Re-insert so the map stays ordered by time, then drop the oldest beyond the bound.
    this.overageLogged.delete(key);
    this.overageLogged.set(key, now);
    for (const old of this.overageLogged.keys()) {
      if (this.overageLogged.size <= OVERAGE_LOG_MAX_ENTRIES) break;
      this.overageLogged.delete(old);
    }
    return true;
  }

  private identityFrom(payload: JWTPayload, oid: string, request: AuthRequest): SignedInIdentity {
    // verifyToken already proved tid equals the configured tenant, which is validated as a GUID.
    const tenantId = this.config.auth.tenantId;

    // ADR 0008: groups come only from the "groups assigned to the application" claim. A token
    // with an overage marker instead of `groups` is refused and logged for an admin. No Graph call.
    const claimNames = payload['_claim_names'];
    // Fail closed: without a `groups` claim, any `hasgroups` other than an explicit false is a marker
    // (true, "true", 1, "1" ...). Entra sends a JSON boolean; nothing else is given the benefit of doubt.
    const hasGroups = payload['hasgroups'];
    const overage =
      (typeof claimNames === 'object' && claimNames !== null && 'groups' in claimNames) ||
      (payload['groups'] === undefined && hasGroups !== undefined && hasGroups !== false);
    if (overage) {
      if (this.overageLogDue(oid)) {
        this.logger.warn(
          `Group overage in token of user ${oid}: refused (403). Assign fewer groups to the app registration (ADR 0008).`,
        );
      }
      throw new ForbiddenException('Token carries a group overage marker instead of groups.');
    }

    const rawGroups = payload['groups'];
    if (
      rawGroups !== undefined &&
      !(Array.isArray(rawGroups) && rawGroups.every((g) => typeof g === 'string'))
    ) {
      throw this.invalidToken('groups is not an array of strings');
    }
    const email = firstString(payload['email'], payload['preferred_username'], payload['upn']);
    const displayName = firstString(payload['name']);
    const userAgent = request.headers['user-agent'];
    return {
      oid,
      tenantId,
      ...(displayName ? { displayName } : {}),
      ...(email ? { email } : {}),
      groupIds: (rawGroups as string[] | undefined) ?? [],
      request: {
        ...(request.ip ? { ip: request.ip } : {}),
        ...(typeof userAgent === 'string' ? { userAgent } : {}),
        ...(correlationId(request) ? { correlationId: correlationId(request) } : {}),
        ...(clientCorrelationId(request.headers)
          ? { clientCorrelationId: clientCorrelationId(request.headers) }
          : {}),
      },
    };
  }
}

/** The oid becomes a uuid column: a token claim that is not a GUID is refused, not sent to SQL. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bearerToken(request: AuthRequest): string {
  const header = request.headers['authorization'];
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(\S+)$/i.exec(value) : null;
  if (!match?.[1]) throw new UnauthorizedException('Missing bearer token.');
  return match[1];
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && v !== '');
}
