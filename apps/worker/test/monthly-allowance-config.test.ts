import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from '../src/config/env.js';

/** Security review M1: DATOMS_MONTHLY_CREDIT_ALLOWANCE (Q5) is validated at start-up and handed to the connector. */
const base = {
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
  APP_ENV: 'local',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};

describe('DATOMS_MONTHLY_CREDIT_ALLOWANCE in the worker environment', () => {
  it('absent or blank: unset, so there is no monthly bound', () => {
    expect(loadWorkerConfig(base).monthlyCreditAllowance).toBeUndefined();
    for (const blank of ['', '  ']) {
      expect(
        loadWorkerConfig({ ...base, DATOMS_MONTHLY_CREDIT_ALLOWANCE: blank })
          .monthlyCreditAllowance,
      ).toBeUndefined();
    }
  });

  it('a number above 0 is read', () => {
    expect(
      loadWorkerConfig({ ...base, DATOMS_MONTHLY_CREDIT_ALLOWANCE: '15000000' })
        .monthlyCreditAllowance,
    ).toBe(15_000_000);
  });

  it('anything else stops the worker at start-up', () => {
    for (const bad of ['0', '-5', 'abc', 'Infinity', 'NaN', '1e400', '15M']) {
      expect(
        () => loadWorkerConfig({ ...base, DATOMS_MONTHLY_CREDIT_ALLOWANCE: bad }),
        bad,
      ).toThrow(/DATOMS_MONTHLY_CREDIT_ALLOWANCE/);
    }
  });
});
