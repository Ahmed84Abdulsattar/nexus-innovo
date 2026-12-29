import 'reflect-metadata';
import {
  type ExecutionContext,
  HttpException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { MODEL_ACCESS_MAX_PER_USER_PER_MINUTE } from '@nexus/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessContext } from '../src/common/auth/access-context.js';
import { AuthModule } from '../src/common/auth/auth.module.js';
import { UnavailableException } from '../src/common/http/unavailable.js';
import { PerUserLimit, PerUserLimitGuard } from '../src/common/rate-limit/per-user-limit.js';
import { TooManyRequestsException } from '../src/common/rate-limit/rate-limit.js';
import {
  ModelHostUnavailableError,
  type ModelHost,
} from '../src/modules/bim/autodesk/model-host.js';
import { ModelAccessController } from '../src/modules/bim/model-access.controller.js';
import { ModelAccessService } from '../src/modules/bim/model-access.service.js';
import type { ModelAccessTarget, ModelsRepository } from '../src/modules/bim/models.repository.js';
import { stubModelHost, SYNTHETIC_TOKEN } from './helpers/fake-model-host.js';

/**
 * P2-38: the access service and the limit guard on their own, with a clock the test holds. The exact count of the
 * per-user limit, and what the service does with what the repository and the model host give it. The route is in
 * model-access-db.test.ts.
 */
const PROJECT = '0193a7c2-0000-7000-8000-0000000000a1';
const MODEL = '0193a7c2-0000-7000-8000-0000000000d1';
const VERSION = '0193a7c2-0000-7000-8000-0000000000e7';
const access = {} as AccessContext;
const caller = (userId: string): { userId: string; access: AccessContext } => ({ userId, access });

const TARGET: ModelAccessTarget = {
  versionId: VERSION,
  sourceVersionId: 'urn:adsk.wipprod:fs.file:vf.synthetic-model?version=3',
  providerRef: { urn: 'dXJuOnRlc3Q', region: 'EMEA' },
  tokenTimeoutSetting: 5000,
};

function service(
  target: ModelAccessTarget | null = TARGET,
  host: ModelHost = stubModelHost,
): { service: ModelAccessService; reads: string[]; timeouts: number[] } {
  const reads: string[] = [];
  const timeouts: number[] = [];
  const repository: ModelsRepository = {
    models: () => Promise.resolve([]),
    accessTarget: (_access, _project, modelId) => {
      reads.push(modelId);
      return Promise.resolve(target);
    },
  };
  const counting: ModelHost = {
    configured: host.configured,
    viewerToken: (sourceVersionId, timeoutMs) => {
      timeouts.push(timeoutMs);
      return host.viewerToken(sourceVersionId, timeoutMs);
    },
  };
  return { service: new ModelAccessService(repository, counting), reads, timeouts };
}

const logged: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-14T09:00:00.000Z') });
  logged.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('model access: the per-user limit, counted before the permission and scope checks (P2-38)', () => {
  /** The route's own handler, so the test reads the `@PerUserLimit` that the route really carries. */
  const handler = Object.getOwnPropertyDescriptor(ModelAccessController.prototype, 'access')
    ?.value as () => unknown;
  const contextOf = (userId: string | undefined, of: () => unknown = handler): ExecutionContext =>
    ({
      getHandler: () => of,
      getClass: () => ModelAccessController,
      switchToHttp: () => ({
        getRequest: () => ({ headers: {}, ...(userId ? { auth: { userId } } : {}) }),
      }),
    }) as unknown as ExecutionContext;
  const guard = (): PerUserLimitGuard => new PerUserLimitGuard(new Reflector());
  const refusal = (call: () => unknown): TooManyRequestsException => {
    let error: unknown;
    try {
      call();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TooManyRequestsException);
    return error as TooManyRequestsException;
  };

  it('the 30th call in a minute passes, the 31st is refused with Retry-After and the code', () => {
    expect(MODEL_ACCESS_MAX_PER_USER_PER_MINUTE).toBe(30);
    const g = guard();
    for (let i = 1; i <= 30; i++) {
      vi.advanceTimersByTime(1000);
      expect(g.canActivate(contextOf('u1')), `call ${i}`).toBe(true);
    }
    const error = refusal(() => g.canActivate(contextOf('u1')));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toEqual({
      message: 'Too many model access calls. Try again later.',
      code: 'model_access_rate_limited',
    });
    // 29 s of the minute have passed since the first call: 31 s are left.
    expect(error.retryAfterSeconds).toBe(31);
  });

  it('Retry-After is always from 1 to 60 seconds, and the next minute starts a new count', () => {
    const g = guard();
    for (let i = 0; i < 30; i++) g.canActivate(contextOf('u1'));
    expect(refusal(() => g.canActivate(contextOf('u1'))).retryAfterSeconds).toBe(60);
    vi.advanceTimersByTime(59_999);
    expect(refusal(() => g.canActivate(contextOf('u1'))).retryAfterSeconds).toBe(1);
    vi.advanceTimersByTime(1);
    expect(g.canActivate(contextOf('u1'))).toBe(true);
  });

  it('is per user: another user is not held back', () => {
    const g = guard();
    for (let i = 0; i < 30; i++) g.canActivate(contextOf('u1'));
    refusal(() => g.canActivate(contextOf('u1')));
    expect(g.canActivate(contextOf('u2'))).toBe(true);
  });

  it('two routes that share a name must declare the same size: another size is refused when declared', () => {
    const options = {
      name: 'unit-test-shared-name',
      maxPerMinute: 5,
      code: 'model_access_rate_limited',
      message: 'x',
    } as const;
    expect(() => PerUserLimit(options)).not.toThrow();
    // The same name and size again (a second route of the same count) is fine.
    expect(() => PerUserLimit({ ...options })).not.toThrow();
    expect(() => PerUserLimit({ ...options, maxPerMinute: 6 })).toThrow(
      /"unit-test-shared-name" is declared with 5 and with 6/,
    );
    // Another name is its own count.
    expect(() =>
      PerUserLimit({ ...options, name: 'unit-test-other-name', maxPerMinute: 6 }),
    ).not.toThrow();
  });

  it('a route without @PerUserLimit is never counted, and a call with no user is a 401', () => {
    const g = guard();
    const other = (): unknown => undefined;
    for (let i = 0; i < 100; i++) expect(g.canActivate(contextOf('u1', other))).toBe(true);
    expect(g.canActivate(contextOf(undefined, other))).toBe(true);
    expect(() => g.canActivate(contextOf(undefined))).toThrow(UnauthorizedException);
    // The 100 calls of the other route took nothing from this one.
    expect(g.canActivate(contextOf('u1'))).toBe(true);
  });

  it('runs after the sign-in check and before the permission and the project scope checks', () => {
    const guards = (Reflect.getMetadata('providers', AuthModule) as unknown[])
      .filter(
        (p): p is { provide: unknown; useClass: { name: string } } =>
          typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === APP_GUARD,
      )
      .map((p) => p.useClass.name);
    // Once the user is known, and before a 403 or a scope 404: both count.
    expect(guards).toEqual([
      'EntraJwtGuard',
      'PerUserLimitGuard',
      'PermissionGuard',
      'ProjectScopeGuard',
    ]);
  });
});

describe('model access: what the service makes of the model and the host (P2-38)', () => {
  it('gives the stored URN and region, and whole seconds counted at the answer', async () => {
    const s = service(TARGET, {
      configured: true,
      viewerToken: () =>
        Promise.resolve({
          token: SYNTHETIC_TOKEN,
          expiresAtMs: Date.parse('2027-01-14T09:59:59.900Z'),
          remainingMs: 3_599_900,
        }),
    });
    expect(await s.service.access(caller('u1'), PROJECT, MODEL)).toEqual({
      delivery: 'aps_viewable',
      versionId: VERSION,
      urn: 'dXJuOnRlc3Q',
      region: 'EMEA',
      token: SYNTHETIC_TOKEN,
      expiresAt: '2027-01-14T09:59:59.900Z',
      // Rounded down: never a second the token does not have.
      expiresInSeconds: 3599,
    });
  });

  it('an id that is not a UUID is a 404 and is never sent to the database', async () => {
    const s = service();
    for (const id of ['not-a-uuid', '', "x' OR '1'='1", `${MODEL} `]) {
      await expect(s.service.access(caller('u1'), PROJECT, id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    expect(s.reads).toEqual([]);
  });

  it('waits as long as bim.autodesk_token_timeout_ms says, and the fallback for a bad value', async () => {
    const waited = async (setting: unknown): Promise<number> => {
      const s = service({ ...TARGET, tokenTimeoutSetting: setting });
      await s.service.access(caller('u1'), PROJECT, MODEL);
      return s.timeouts[0]!;
    };
    expect(await waited(5000)).toBe(5000);
    expect(await waited(1000)).toBe(1000);
    expect(await waited(10_000)).toBe(10_000);
    // No row: the fallback, silently.
    expect(await waited(undefined)).toBe(5000);
    expect(logged).toEqual([]);
    // Outside the bounds, or not a number: the fallback, and one line that names the key.
    expect(await waited(60_000)).toBe(5000);
    expect(await waited('5000')).toBe(5000);
    expect(await waited(null)).toBe(5000);
    expect(logged.filter((l) => l.includes('bim.autodesk_token_timeout_ms'))).not.toHaveLength(0);
  });

  it('a stored provider_ref that is not a URN and a region is a 503, and the host is not asked', async () => {
    for (const providerRef of [null, {}, { urn: 'has space', region: 'EMEA' }, { urn: 'dXJu' }]) {
      const s = service({ ...TARGET, providerRef });
      const error = await s.service.access(caller('u1'), PROJECT, MODEL).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UnavailableException);
      expect((error as UnavailableException).code).toBe('model_host_unavailable');
      expect(s.timeouts).toEqual([]);
    }
  });

  it('a bad stored provider_ref is logged once per model at warn level, with the model id only', async () => {
    const OTHER_MODEL = '0193a7c2-0000-7000-8000-0000000000d2';
    const s = service({
      ...TARGET,
      providerRef: { urn: 'https://host.example/viewable?token=NOT-FOR-LOGS', region: 'EMEA' },
    });
    const failed = (model: string): Promise<unknown> =>
      s.service.access(caller('u1'), PROJECT, model).catch((e: unknown) => e);
    for (let i = 0; i < 5; i++) expect(await failed(MODEL)).toBeInstanceOf(UnavailableException);
    await failed(OTHER_MODEL);
    await failed(MODEL);
    // One line a model, however often it is asked for. Nothing of the stored value, no address, no version.
    expect(logged).toEqual([
      `Model ${MODEL}: the stored provider_ref is not a URN and a region`,
      `Model ${OTHER_MODEL}: the stored provider_ref is not a URN and a region`,
    ]);
    expect(vi.mocked(Logger.prototype.warn)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(Logger.prototype.error)).not.toHaveBeenCalled();
    // After an hour the line may be written once more.
    vi.advanceTimersByTime(60 * 60 * 1000);
    await failed(MODEL);
    expect(logged).toHaveLength(3);
  });

  it.each([
    ['timeout', 'The model host did not answer in time.'],
    ['server', 'The model host is not available.'],
    ['not_configured', 'The model host is not available.'],
    ['budget', 'The model host is not available.'],
  ])(
    'the host fails with %s: a 503 with a fixed text, and the reason only in the log',
    async (reason, detail) => {
      const s = service(TARGET, {
        configured: true,
        viewerToken: () => Promise.reject(new ModelHostUnavailableError(reason)),
      });
      const error = await s.service.access(caller('u1'), PROJECT, MODEL).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UnavailableException);
      const unavailable = error as UnavailableException;
      expect(unavailable.getStatus()).toBe(503);
      expect(unavailable.code).toBe('model_host_unavailable');
      expect(unavailable.detail).toBe(detail);
      expect(JSON.stringify(unavailable.getResponse())).not.toContain(
        reason === 'timeout' ? 'x' : reason,
      );
      expect(logged.join('\n')).toContain(`(${reason})`);
      expect(logged.join('\n')).toContain(VERSION);
    },
  );

  it('an error of another kind from the host is the same 503, and its text goes nowhere', async () => {
    const s = service(TARGET, {
      configured: true,
      viewerToken: () => Promise.reject(new Error(`leaked ${SYNTHETIC_TOKEN}`)),
    });
    const error = await s.service.access(caller('u1'), PROJECT, MODEL).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect(JSON.stringify((error as HttpException).getResponse())).not.toContain(SYNTHETIC_TOKEN);
    expect((error as Error).stack ?? '').not.toContain(SYNTHETIC_TOKEN);
    expect(logged.join('\n')).not.toContain(SYNTHETIC_TOKEN);
  });
});
