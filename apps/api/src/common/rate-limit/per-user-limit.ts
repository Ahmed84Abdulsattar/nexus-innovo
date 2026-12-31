import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ProblemCode } from '@nexus/shared';
import type { AuthRequest } from '../auth/request.js';
import { FixedWindowLimiter } from './fixed-window-limiter.js';
import { TooManyRequestsException } from './rate-limit.js';

export const PER_USER_LIMIT_KEY = 'nexus:per-user-limit';

export interface PerUserLimitOptions {
  /** Names the count. Routes with the same name share one count per user. */
  name: string;
  maxPerMinute: number;
  /** The `code` and the `detail` of the 429 (PROBLEM_CODES, docs/10 "Errors"). */
  code: ProblemCode;
  message: string;
}

/**
 * A route's own limit per user and minute, counted BEFORE the permission and the project scope checks
 * (PerUserLimitGuard).
 *
 * For a route where every call of a signed-in user must cost one of its count, also a call that ends as a 403 or a
 * 404: a caller that tries ids it may not see spends the same count as one that asks for what it may see (P2-38).
 */
export const PerUserLimit = (options: PerUserLimitOptions): MethodDecorator => {
  // Routes with one name share one count, so they must agree on its size. A second size would be dropped
  // silently (the count is made at the first call): refuse it when the route is declared, at start-up.
  const declared = declaredLimits.get(options.name);
  if (declared !== undefined && declared !== options.maxPerMinute) {
    throw new Error(
      `@PerUserLimit "${options.name}" is declared with ${declared} and with ${options.maxPerMinute} a minute. Routes that share a name share one limit.`,
    );
  }
  declaredLimits.set(options.name, options.maxPerMinute);
  return SetMetadata(PER_USER_LIMIT_KEY, options);
};

/** The size each name was declared with, in this process. */
const declaredLimits = new Map<string, number>();

/**
 * Global guard, after EntraJwtGuard and before PermissionGuard and ProjectScopeGuard (the order of APP_GUARD in
 * auth.module.ts). Does nothing on a route without `@PerUserLimit`.
 *
 * The order means: a call with no valid token is a 401 and is not counted here (there is no user to count it
 * for; the per-address flood guard holds those back). Every call of a signed-in user is counted, then the
 * permission (403) and the scope (404) are checked. The key is the caller's own id from the verified token, never a value the client chose. In memory, per API
 * instance, like the other request limits (docs/08 section 6).
 */
@Injectable()
export class PerUserLimitGuard implements CanActivate {
  private readonly limiters = new Map<string, FixedWindowLimiter>();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.get<PerUserLimitOptions | undefined>(
      PER_USER_LIMIT_KEY,
      context.getHandler(),
    );
    if (!options) return true;

    const userId = context.switchToHttp().getRequest<AuthRequest>().auth?.userId;
    if (userId === undefined) throw new UnauthorizedException('Not signed in.');

    let limiter = this.limiters.get(options.name);
    if (!limiter) {
      limiter = new FixedWindowLimiter(options.maxPerMinute, 60_000, () => Date.now());
      this.limiters.set(options.name, limiter);
    }
    const result = limiter.hit(userId);
    if (!result.allowed) {
      throw new TooManyRequestsException(result.retryAfterSeconds, {
        code: options.code,
        message: options.message,
      });
    }
    return true;
  }
}
