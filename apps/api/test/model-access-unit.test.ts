import { HttpException, Logger, NotFoundException } from '@nestjs/common';
import { MODEL_ACCESS_MAX_PER_USER_PER_MINUTE } from '@nexus/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessContext } from '../src/common/auth/access-context.js';
import { UnavailableException } from '../src/common/http/unavailable.js';
import { TooManyRequestsException } from '../src/common/rate-limit/rate-limit.js';
import {
  ModelHostUnavailableError,
  type ModelHost,
} from '../src/modules/bim/autodesk/model-host.js';
import { ModelAccessService } from '../src/modules/bim/model-access.service.js';
import type { ModelAccessTarget, ModelsRepository } from '../src/modules/bim/models.repository.js';
import { stubModelHost, SYNTHETIC_TOKEN } from './helpers/fake-model-host.js';

/**
 * P2-38: the access service on its own, with a clock the test holds. The exact count of the per-user limit, and
 * what the service does with what the repository and the model host give it. The route is in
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

describe('model access: the per-user limit (P2-38)', () => {
  const refusal = async (call: Promise<unknown>): Promise<TooManyRequestsException> => {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(TooManyRequestsException);
    return error as TooManyRequestsException;
  };

  it('the 30th call in a minute is answered, the 31st is refused with Retry-After, and nothing is read', async () => {
    expect(MODEL_ACCESS_MAX_PER_USER_PER_MINUTE).toBe(30);
    const s = service();
    for (let i = 1; i <= 30; i++) {
      vi.advanceTimersByTime(1000);
      expect((await s.service.access(caller('u1'), PROJECT, MODEL)).token, `call ${i}`).toBe(
        SYNTHETIC_TOKEN,
      );
    }
    expect(s.reads).toHaveLength(30);
    const error = await refusal(s.service.access(caller('u1'), PROJECT, MODEL));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toEqual({
      message: 'Too many model access calls. Try again later.',
      code: 'model_access_rate_limited',
    });
    // 29 s of the minute have passed since the first call: 31 s are left.
    expect(error.retryAfterSeconds).toBe(31);
    // Refused before the database and before the model host.
    expect(s.reads).toHaveLength(30);
    expect(s.timeouts).toHaveLength(30);
  });

  it('Retry-After is always from 1 to 60 seconds, and the next minute starts a new count', async () => {
    const s = service();
    for (let i = 0; i < 30; i++) await s.service.access(caller('u1'), PROJECT, MODEL);
    expect((await refusal(s.service.access(caller('u1'), PROJECT, MODEL))).retryAfterSeconds).toBe(
      60,
    );
    vi.advanceTimersByTime(59_999);
    expect((await refusal(s.service.access(caller('u1'), PROJECT, MODEL))).retryAfterSeconds).toBe(
      1,
    );
    vi.advanceTimersByTime(1);
    expect((await s.service.access(caller('u1'), PROJECT, MODEL)).token).toBe(SYNTHETIC_TOKEN);
  });

  it('is per user and over all models: another user is not held back, another model does not help', async () => {
    const s = service();
    for (let i = 0; i < 30; i++) {
      await s.service.access(caller('u1'), PROJECT, i % 2 === 0 ? MODEL : VERSION);
    }
    await refusal(s.service.access(caller('u1'), PROJECT, PROJECT));
    expect((await s.service.access(caller('u2'), PROJECT, MODEL)).token).toBe(SYNTHETIC_TOKEN);
  });

  it('a call that ends as a 404 or a 503 counts too', async () => {
    const missing = service(null);
    for (let i = 0; i < 30; i++) {
      await expect(missing.service.access(caller('u1'), PROJECT, MODEL)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    await refusal(missing.service.access(caller('u1'), PROJECT, MODEL));

    const down = service(TARGET, {
      configured: true,
      viewerToken: () => Promise.reject(new ModelHostUnavailableError('server')),
    });
    for (let i = 0; i < 30; i++) {
      await expect(down.service.access(caller('u1'), PROJECT, MODEL)).rejects.toBeInstanceOf(
        UnavailableException,
      );
    }
    await refusal(down.service.access(caller('u1'), PROJECT, MODEL));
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
