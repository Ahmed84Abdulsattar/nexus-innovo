import { describe, expect, it } from 'vitest';
import { createDatomsConnector, parseMonthlyAllowance } from '../src/index.js';

/** Security review M1: DATOMS_MONTHLY_CREDIT_ALLOWANCE (Q5) reaches the budget tracker. */
describe('the monthly credit allowance', () => {
  it('blank or absent means unset: no monthly window at all', () => {
    expect(parseMonthlyAllowance(undefined)).toBeUndefined();
    expect(parseMonthlyAllowance('')).toBeUndefined();
    expect(parseMonthlyAllowance('   ')).toBeUndefined();
    const h = createDatomsConnector({ env: {}, maxShare: 1, maxShareCeiling: 1 });
    expect(h.usage().map((u) => u.name)).not.toContain('monthly-allowance');
  });

  it('a number above 0 becomes a 30-day cap, times the share', () => {
    expect(parseMonthlyAllowance(' 15000000 ')).toBe(15_000_000);
    const h = createDatomsConnector({
      env: { DATOMS_MONTHLY_CREDIT_ALLOWANCE: '15000000' },
      maxShare: 0.1,
      maxShareCeiling: 0.1,
    });
    expect(h.usage().find((u) => u.name === 'monthly-allowance')).toMatchObject({
      cap: 1_500_000,
      used: 0,
    });
  });

  it('an explicit option wins over the environment', () => {
    const h = createDatomsConnector({
      env: { DATOMS_MONTHLY_CREDIT_ALLOWANCE: '1000' },
      maxShare: 1,
      maxShareCeiling: 1,
      monthlyAllowance: 5000,
    });
    expect(h.usage().find((u) => u.name === 'monthly-allowance')?.cap).toBe(5000);
  });

  it('anything else fails when the connector is built, without echoing the value', () => {
    for (const bad of ['0', '-1', 'abc', 'Infinity', 'NaN', '1e400', '15M']) {
      expect(() => parseMonthlyAllowance(bad), bad).toThrow(/DATOMS_MONTHLY_CREDIT_ALLOWANCE/);
      let message = '';
      try {
        createDatomsConnector({
          env: { DATOMS_MONTHLY_CREDIT_ALLOWANCE: bad },
          maxShare: 1,
          maxShareCeiling: 1,
        });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, bad).toMatch(/must be a number above 0/);
      if (bad.length > 2) expect(message).not.toContain(bad);
    }
  });
});
