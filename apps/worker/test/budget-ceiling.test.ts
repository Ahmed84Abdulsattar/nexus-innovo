import { createDatomsConnector } from '@nexus/connectors-datoms';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../src/config/env.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';

const WORKER_URL = 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests';

describe('DATOMS_MAX_SHARE_CEILING config (ADR 0005, S3-03 prep)', () => {
  const dbOnly = { WORKER_DATABASE_URL: WORKER_URL };

  it('is required in every environment, with a message that names the variable and no URL', () => {
    for (const appEnv of ['local', 'dev'] as const) {
      expect(() => loadWorkerConfig({ ...dbOnly, APP_ENV: appEnv })).toThrow(
        /DATOMS_MAX_SHARE_CEILING: required/,
      );
    }
    expect(() =>
      loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: '' }),
    ).toThrow(/DATOMS_MAX_SHARE_CEILING/);
    try {
      loadWorkerConfig({ ...dbOnly, APP_ENV: 'local' });
    } catch (error) {
      expect((error as Error).message).not.toContain('127.0.0.1');
    }
  });

  it('refuses values outside [0.001, 1] and non-numbers', () => {
    for (const bad of ['0', '-0.1', '1.01', '2', 'abc', '0.0009']) {
      expect(() =>
        loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: bad }),
      ).toThrow(/DATOMS_MAX_SHARE_CEILING/);
    }
  });

  it('I1: Infinity, NaN, 1e-400, 5e-324, and blanks of spaces fail loudly', () => {
    for (const bad of ['Infinity', '-Infinity', 'NaN', '1e-400', '5e-324', '  ', '	', '1e999']) {
      expect(() =>
        loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: bad }),
      ).toThrow(/DATOMS_MAX_SHARE_CEILING/);
    }
  });

  it('I1: the lowest accepted ceiling is 0.001', () => {
    expect(
      loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: '0.001' })
        .maxShareCeiling,
    ).toBe(0.001);
  });

  it('I1: APP_ENV is exact: Prod, " prod", "PROD" and an unset APP_ENV are refused, never treated as prod', () => {
    for (const appEnv of ['Prod', ' prod', 'PROD', 'prod ', 'production', '']) {
      expect(() =>
        loadWorkerConfig({ ...dbOnly, APP_ENV: appEnv, DATOMS_MAX_SHARE_CEILING: '0.1' }),
      ).toThrow(/APP_ENV/);
    }
    expect(() => loadWorkerConfig({ ...dbOnly, DATOMS_MAX_SHARE_CEILING: '0.1' })).toThrow(
      /APP_ENV/,
    );
  });

  it('accepts a valid ceiling and exposes it', () => {
    for (const ok of ['0.1', '1']) {
      expect(
        loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: ok })
          .maxShareCeiling,
      ).toBe(Number(ok));
    }
  });

  it('is required in prod too (no silent default of 1), set to 1 explicitly; a value is range checked', () => {
    const prod = {
      APP_ENV: 'prod',
      DATOMS_LIVE: 'true',
      WORKER_DATABASE_URL: WORKER_URL + '?sslmode=verify-full',
    };
    expect(() => loadWorkerConfig(prod)).toThrow(
      /DATOMS_MAX_SHARE_CEILING: required in every environment/,
    );
    expect(() => loadWorkerConfig({ ...prod, DATOMS_MAX_SHARE_CEILING: '' })).toThrow(
      /DATOMS_MAX_SHARE_CEILING: required/,
    );
    expect(() => loadWorkerConfig({ ...prod, DATOMS_MAX_SHARE_CEILING: '  ' })).toThrow(
      /DATOMS_MAX_SHARE_CEILING/,
    );
    expect(loadWorkerConfig({ ...prod, DATOMS_MAX_SHARE_CEILING: '1' }).maxShareCeiling).toBe(1);
    expect(loadWorkerConfig({ ...prod, DATOMS_MAX_SHARE_CEILING: '0.5' }).maxShareCeiling).toBe(
      0.5,
    );
    expect(() => loadWorkerConfig({ ...prod, DATOMS_MAX_SHARE_CEILING: '3' })).toThrow(
      /DATOMS_MAX_SHARE_CEILING/,
    );
  });

  it('L4: prod refuses to start unless DATOMS_LIVE=true (fixtures are never current data in prod)', () => {
    const prod = {
      APP_ENV: 'prod',
      DATOMS_MAX_SHARE_CEILING: '1',
      WORKER_DATABASE_URL: WORKER_URL + '?sslmode=verify-full',
    };
    expect(() => loadWorkerConfig(prod)).toThrow(/DATOMS_LIVE/);
    expect(() => loadWorkerConfig({ ...prod, DATOMS_LIVE: 'false' })).toThrow(/DATOMS_LIVE/);
    expect(() => loadWorkerConfig({ ...prod, DATOMS_LIVE: 'TRUE' })).toThrow(/DATOMS_LIVE/);
    expect(loadWorkerConfig({ ...prod, DATOMS_LIVE: 'true' }).appEnv).toBe('prod');
    // Outside prod fixtures are fine.
    expect(
      loadWorkerConfig({ ...dbOnly, APP_ENV: 'local', DATOMS_MAX_SHARE_CEILING: '0.1' }).appEnv,
    ).toBe('local');
  });

  it('refuses DATOMS_LIVE=true outside prod without the ceiling', () => {
    for (const appEnv of ['local', 'dev'] as const) {
      expect(() => loadWorkerConfig({ ...dbOnly, APP_ENV: appEnv, DATOMS_LIVE: 'true' })).toThrow(
        /DATOMS_LIVE=true is refused without it/,
      );
    }
    expect(
      loadWorkerConfig({
        ...dbOnly,
        APP_ENV: 'local',
        DATOMS_LIVE: 'true',
        DATOMS_MAX_SHARE_CEILING: '0.1',
      }).maxShareCeiling,
    ).toBe(0.1);
  });
});

describe('WorkerConnector applies the ceiling', () => {
  function rig(values: unknown[], ceiling: number) {
    const shares: number[] = [];
    const clamps: Array<[number, number, string]> = [];
    let i = 0;
    const c = new WorkerConnector(
      () => Promise.resolve(values[Math.min(i++, values.length - 1)]),
      (maxShare) => {
        shares.push(maxShare);
        return createDatomsConnector({ env: {}, maxShare, maxShareCeiling: ceiling });
      },
      { warn() {} },
      ceiling,
      (s, cl, job) => clamps.push([s, cl, job]),
    );
    return { c, shares, clamps };
  }

  it('setting 1.0 with ceiling 0.1 builds the connector with 0.1 and logs the clamp once', async () => {
    const { c, shares, clamps } = rig([1.0, 1.0, 1.0], 0.1);
    await c.refreshBudgetShare('test');
    await c.listAssets();
    await c.refreshBudgetShare('test');
    await c.refreshBudgetShare('test');
    expect(shares).toEqual([0.1]);
    expect(c.currentShare).toBe(0.1);
    expect(clamps).toEqual([[1, 0.1, 'test']]);
  });

  it('logs again on a change to another value above the ceiling, not while below it', async () => {
    const { c, clamps } = rig([0.5, 0.05, 0.5, 0.5, 0.8], 0.1);
    for (let n = 0; n < 5; n++) await c.refreshBudgetShare('test');
    expect(clamps).toEqual([
      [0.5, 0.1, 'test'],
      [0.5, 0.1, 'test'],
      [0.8, 0.1, 'test'],
    ]);
    expect(c.currentShare).toBe(0.1);
  });

  it('uses a setting below the ceiling as is; the default ceiling 1 changes nothing', async () => {
    const a = rig([0.05], 0.1);
    await a.c.refreshBudgetShare('test');
    expect(a.c.currentShare).toBe(0.05);
    const b = rig([1], 1);
    await b.c.refreshBudgetShare('test');
    expect(b.c.currentShare).toBe(1);
    expect(b.clamps).toEqual([]);
  });

  it('applies the clamped share to a running connector', async () => {
    const { c } = rig([0.05, 1], 0.1);
    await c.refreshBudgetShare('test');
    await c.listAssets();
    await c.refreshBudgetShare('test');
    expect(c.currentShare).toBe(0.1);
  });
});
