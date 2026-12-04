import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '../src/index.js';

/**
 * QA (D21 acceptance 3): 24 hours at 20,000 assets with prod share 1.0. Every minute: the 60 s bulk poll in fleet
 * mode (40 pages of 500 rows, 500 credits each), the 60 s Asset List walk (20 pages, 0 credits); every hour the
 * catalogue walk adds 20 list pages in the same minute. Every call is checked first, exactly like DatomsApi does.
 * Nothing may be refused, the poll must never be slowed down, and no window may pass the 80% slow-down line.
 */
const MIN = 60_000;
const ASSETS = 20_000;
const BULK_PAGES = ASSETS / 500;
const LIST_PAGES = ASSETS / 1000;

describe(
  'QA D21: the budget at 20,000 assets stays under every cap for 24 h',
  { timeout: 120_000 },
  () => {
    it('bulk 60 s + list 60 s + hourly catalogue: never refused, never slowed, peak < 80% of every cap', () => {
      const clock = { t: Date.parse('2026-12-04T00:00:00Z') };
      const b = new BudgetTracker({
        fleetSize: ASSETS,
        maxShare: 1,
        maxShareCeiling: 1,
        now: () => clock.t,
      });
      const peak = new Map<string, number>();
      let refused = 0;
      let slowed = 0;
      for (let minute = 0; minute < 24 * 60; minute++) {
        const start = Date.parse('2026-12-04T00:00:00Z') + minute * MIN;
        // Bulk walk: one page every 250 ms.
        for (let p = 0; p < BULK_PAGES; p++) {
          clock.t = start + p * 250;
          if (!b.check(500, 'bulk').allowed) refused++;
          b.record(clock.t, 500, 1, 'bulk');
        }
        // Asset list walk (status), 15 s into the minute.
        for (let p = 0; p < LIST_PAGES; p++) {
          clock.t = start + 15_000 + p * 250;
          if (!b.check(0, 'assets').allowed) refused++;
          b.record(clock.t, 0, 1, 'assets');
        }
        // Hourly catalogue walk in the same minute.
        if (minute % 60 === 30) {
          for (let p = 0; p < LIST_PAGES; p++) {
            clock.t = start + 30_000 + p * 250;
            if (!b.check(0, 'assets').allowed) refused++;
            b.record(clock.t, 0, 1, 'assets');
          }
        }
        clock.t = start + 59_000;
        if (b.slowdownFactor() !== 1) slowed++;
        for (const u of b.usage()) peak.set(u.name, Math.max(peak.get(u.name) ?? 0, u.fraction));
      }
      expect(refused).toBe(0);
      expect(slowed).toBe(0);
      const out = Object.fromEntries(peak);
      console.log('QA peak fractions at 20,000 assets:', JSON.stringify(out));
      for (const [, v] of peak) expect(v).toBeLessThan(0.8);
      // The numbers the D21-02 docs promise.
      expect(out['assets-requests-1m']).toBeLessThanOrEqual(40 / 60 + 1e-9);
      expect(out['requests-1m']).toBeLessThanOrEqual(40 / 240 + 1e-9);
      expect(out['1m']).toBeLessThanOrEqual(0.25 + 1e-9);
    });
  },
);
