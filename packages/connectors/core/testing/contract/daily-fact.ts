import {
  DAILY_FACT_DIMENSIONS,
  DAILY_FACT_MODULE_KEYS,
  MANPOWER_GRAINS,
  VALUE_ORIGINS,
  type DailyFactModuleKey,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import type {
  DailyFactConnector,
  DailyFactWindow,
  SourceDailyFact,
  SourceDailyFactDay,
  SourceDailyFactPage,
} from '../../src/daily-fact-connector.js';
import {
  PERSON_KEY_PATTERN,
  SOURCE_SYSTEM_PATTERN,
  abortedSignal,
  deepKeys,
  drain,
  extraKeys,
  healthViolations,
  isCount,
  isDate,
  isDay,
  isText,
  isTimeZone,
} from './checks.js';

/**
 * The contract every `DailyFactConnector` keeps (ADR 0020 decisions 8 to 10). The same checks run against the
 * synthetic connectors here and against each real connector in its own package:
 *
 *   describeDailyFactConnectorContract('skadai', () => ({ connector, window }));
 *
 * The real connector is given a fake transport by its own tests; the contract never makes a network call.
 */

/** The only keys a fact, a completion marker and a page may have. A new key fails every contract run. */
export const DAILY_FACT_KEYS = [
  'siteExternalId',
  'day',
  'metric',
  'grain',
  'dims',
  'value',
  'manHours',
  'valueOrigin',
  'sourceUpdatedAt',
] as const satisfies readonly (keyof SourceDailyFact)[];
export const DAILY_FACT_DAY_KEYS = [
  'siteExternalId',
  'day',
  'final',
  'sourceUpdatedAt',
] as const satisfies readonly (keyof SourceDailyFactDay)[];
export const DAILY_FACT_PAGE_KEYS = [
  'timeZone',
  'facts',
  'completedDays',
  'invalidRows',
  'attempts',
] as const satisfies readonly (keyof SourceDailyFactPage)[];

/** The dimensions each manpower grain carries, exactly. */
const MANPOWER_GRAIN_DIMS: Record<(typeof MANPOWER_GRAINS)[number], readonly string[]> = {
  total: [],
  company: ['company'],
  trade: ['trade'],
  company_trade: ['company', 'trade'],
};

export interface DailyFactCheckContext {
  moduleKey: DailyFactModuleKey;
  window: DailyFactWindow;
}

/** The rules one fact breaks, as text. Empty means it keeps the contract. */
export function dailyFactViolations(
  fact: SourceDailyFact,
  context: DailyFactCheckContext,
): string[] {
  const out: string[] = [];
  const allowedDims: readonly string[] = DAILY_FACT_DIMENSIONS[context.moduleKey];
  const where = `fact ${String(fact.siteExternalId)} ${String(fact.day)}`;

  const extra = extraKeys(fact, DAILY_FACT_KEYS);
  if (extra.length > 0) out.push(`${where}: unknown keys ${extra.join(', ')}`);

  if (!isText(fact.siteExternalId)) out.push(`${where}: siteExternalId is empty`);
  if (
    context.window.siteExternalId !== undefined &&
    fact.siteExternalId !== context.window.siteExternalId
  ) {
    out.push(`${where}: a site the window did not ask for`);
  }
  if (!isDay(fact.day)) out.push(`${where}: day is not a calendar date YYYY-MM-DD`);
  else if (fact.day < context.window.fromDay || fact.day > context.window.toDay) {
    out.push(`${where}: day outside the window`);
  }
  if (!isText(fact.metric)) out.push(`${where}: metric is empty`);
  if (!isText(fact.grain)) out.push(`${where}: grain is empty`);
  if (!isCount(fact.value)) out.push(`${where}: value is not a whole number >= 0`);
  if (!(VALUE_ORIGINS as readonly string[]).includes(fact.valueOrigin)) {
    out.push(`${where}: valueOrigin is not one of ${VALUE_ORIGINS.join(', ')}`);
  }
  if (fact.sourceUpdatedAt !== undefined && !isDate(fact.sourceUpdatedAt)) {
    out.push(`${where}: sourceUpdatedAt is not a valid Date`);
  }

  if (typeof fact.dims !== 'object' || fact.dims === null || Array.isArray(fact.dims)) {
    out.push(`${where}: dims is not an object`);
  } else {
    for (const [key, value] of Object.entries(fact.dims)) {
      // THE allow-list check: a key outside the module's list never passes (ADR 0020 decision 10).
      if (!allowedDims.includes(key)) {
        out.push(`${where}: dims key "${key}" is not in the ${context.moduleKey} allow-list`);
      }
      if (!isText(value))
        out.push(`${where}: dims.${key} is not a non-empty string (leave it out)`);
    }
    if (context.moduleKey === 'trips') {
      // The trips grain is `total`, or the dims keys present (camelCase, allow-list order) joined with `_`.
      const keys = DAILY_FACT_DIMENSIONS.trips.filter((key) => key in fact.dims);
      const expected = keys.length === 0 ? 'total' : keys.join('_');
      if (fact.grain !== expected) {
        out.push(
          `${where}: grain "${fact.grain}" does not match its dims ("${expected}" expected)`,
        );
      }
    }
    if (context.moduleKey === 'manpower') {
      const grainDims = (MANPOWER_GRAIN_DIMS as Record<string, readonly string[] | undefined>)[
        fact.grain
      ];
      if (!grainDims) {
        out.push(`${where}: grain "${fact.grain}" is not one of ${MANPOWER_GRAINS.join(', ')}`);
      } else if (Object.keys(fact.dims).sort().join() !== [...grainDims].sort().join()) {
        out.push(`${where}: grain "${fact.grain}" must carry exactly [${grainDims.join(', ')}]`);
      }
    }
  }

  if (fact.manHours !== undefined) {
    if (context.moduleKey !== 'manpower')
      out.push(`${where}: manHours on a ${context.moduleKey} fact`);
    if (typeof fact.manHours !== 'number' || !Number.isFinite(fact.manHours) || fact.manHours < 0) {
      out.push(`${where}: manHours is not a number >= 0`);
    }
    // Decision 8: man-hours only ever come from the source's own report.
    if (fact.valueOrigin !== 'source') out.push(`${where}: manHours on a counted fact`);
  }

  const personKeys = [...deepKeys(fact)].filter((key) => PERSON_KEY_PATTERN.test(key));
  if (personKeys.length > 0) out.push(`${where}: person or vehicle keys ${personKeys.join(', ')}`);
  return out;
}

/** The only zone a daily fact page may be in: fromDay, toDay and stored days are Dubai calendar days (Q395). */
export const DAILY_FACT_TIME_ZONE = 'Asia/Dubai';

/** The rules one page breaks, facts included. */
export function dailyFactPageViolations(
  page: SourceDailyFactPage,
  context: DailyFactCheckContext,
): string[] {
  const out: string[] = [];
  const extra = extraKeys(page, DAILY_FACT_PAGE_KEYS);
  if (extra.length > 0) out.push(`page: unknown keys ${extra.join(', ')}`);
  if (!isTimeZone(page.timeZone)) out.push('page: timeZone is not an IANA time zone');
  else if (page.timeZone !== DAILY_FACT_TIME_ZONE) {
    // Q395: window days and stored days are Dubai days; the job refuses any other page.
    out.push(
      `page: time_zone_mismatch (timeZone is ${page.timeZone}, not ${DAILY_FACT_TIME_ZONE})`,
    );
  }
  if (!isCount(page.invalidRows)) out.push('page: invalidRows is not a count');
  if (!isCount(page.attempts)) out.push('page: attempts is not a count');
  if (!Array.isArray(page.facts)) return [...out, 'page: facts is not an array'];
  if (!Array.isArray(page.completedDays)) return [...out, 'page: completedDays is not an array'];
  for (const fact of page.facts) out.push(...dailyFactViolations(fact, context));
  for (const marker of page.completedDays) {
    const where = `marker ${String(marker.siteExternalId)} ${String(marker.day)}`;
    const extraMarker = extraKeys(marker, DAILY_FACT_DAY_KEYS);
    if (extraMarker.length > 0) out.push(`${where}: unknown keys ${extraMarker.join(', ')}`);
    if (!isText(marker.siteExternalId)) out.push(`${where}: siteExternalId is empty`);
    if (!isDay(marker.day)) out.push(`${where}: day is not a calendar date`);
    else if (marker.day < context.window.fromDay || marker.day > context.window.toDay) {
      out.push(`${where}: day outside the window`);
    }
    if (marker.final !== undefined && typeof marker.final !== 'boolean') {
      out.push(`${where}: final is not a boolean`);
    }
    if (marker.sourceUpdatedAt !== undefined && !isDate(marker.sourceUpdatedAt)) {
      out.push(`${where}: sourceUpdatedAt is not a valid Date`);
    }
  }
  return out;
}

/**
 * The rules a whole read breaks: every page, plus what only shows over pages. A site and day is completed at most
 * once, no fact arrives after its day was completed, and no two facts share a key (the table's primary key).
 */
export function dailyFactReadViolations(
  pages: readonly SourceDailyFactPage[],
  context: DailyFactCheckContext,
): string[] {
  const out: string[] = [];
  const completed = new Set<string>();
  const factKeys = new Set<string>();
  const zones = new Set<string>();
  for (const page of pages) {
    out.push(...dailyFactPageViolations(page, context));
    zones.add(page.timeZone);
    for (const fact of Array.isArray(page.facts) ? page.facts : []) {
      const dayKey = `${fact.siteExternalId}|${fact.day}`;
      if (completed.has(dayKey)) out.push(`fact for ${dayKey} after its day was completed`);
      const dims = Object.entries(fact.dims ?? {}).sort(([a], [b]) => a.localeCompare(b));
      const key = JSON.stringify([fact.siteExternalId, fact.day, fact.metric, fact.grain, dims]);
      if (factKeys.has(key)) out.push(`two facts with the same key: ${key}`);
      factKeys.add(key);
    }
    for (const marker of Array.isArray(page.completedDays) ? page.completedDays : []) {
      const dayKey = `${marker.siteExternalId}|${marker.day}`;
      if (completed.has(dayKey)) out.push(`${dayKey} completed twice in one read`);
      completed.add(dayKey);
    }
  }
  if (zones.size > 1) out.push('the pages of one read name different time zones');
  return out;
}

export interface DailyFactContractSubject {
  connector: DailyFactConnector;
  /** A window the connector has something to say about (its fake transport holds it). */
  window: DailyFactWindow;
}

/** Runs the contract against one connector. `make` is called once per test and returns a fresh subject. */
export function describeDailyFactConnectorContract(
  name: string,
  make: () => DailyFactContractSubject | Promise<DailyFactContractSubject>,
): void {
  describe(`DailyFactConnector contract: ${name}`, () => {
    it('names its source system and one daily fact module', async () => {
      const { connector } = await make();
      expect(connector.sourceSystem).toMatch(SOURCE_SYSTEM_PATTERN);
      expect(DAILY_FACT_MODULE_KEYS).toContain(connector.moduleKey);
    });

    it('returns counts only: every fact keeps the contract and every dims key is in the allow-list', async () => {
      const { connector, window } = await make();
      const pages = await drain(connector.readDailyFacts(window));
      expect(dailyFactReadViolations(pages, { moduleKey: connector.moduleKey, window })).toEqual(
        [],
      );
    });

    it('says which days are complete, and the subject is not empty', async () => {
      const { connector, window } = await make();
      const pages = await drain(connector.readDailyFacts(window));
      // A contract run that reads nothing proves nothing.
      expect(pages.flatMap((p) => p.completedDays).length).toBeGreaterThan(0);
    });

    it('carries no person and no vehicle at any depth', async () => {
      const { connector, window } = await make();
      const pages = await drain(connector.readDailyFacts(window));
      const keys = [...deepKeys(pages.flatMap((p) => p.facts))];
      expect(keys.filter((key) => PERSON_KEY_PATTERN.test(key))).toEqual([]);
    });

    it('reads one site only when the window names one', async () => {
      const { connector, window } = await make();
      const all = await drain(connector.readDailyFacts(window));
      const site = all.flatMap((p) => p.completedDays)[0]?.siteExternalId;
      expect(site).toBeDefined();
      const one = await drain(connector.readDailyFacts({ ...window, siteExternalId: site! }));
      const context = {
        moduleKey: connector.moduleKey,
        window: { ...window, siteExternalId: site! },
      };
      expect(dailyFactReadViolations(one, context)).toEqual([]);
      expect(new Set(one.flatMap((p) => p.completedDays).map((d) => d.siteExternalId))).toEqual(
        new Set([site]),
      );
    });

    it('starts no read when the signal is already aborted', async () => {
      const { connector, window } = await make();
      await expect(
        drain(connector.readDailyFacts(window, { signal: abortedSignal() })),
      ).rejects.toThrow();
    });

    it('answers health with a fixed code, never a message', async () => {
      const { connector } = await make();
      expect(healthViolations(await connector.health())).toEqual([]);
    });

    it('lists unique sites when it has a site list', async () => {
      const { connector } = await make();
      if (!connector.listSites) return;
      const catalogue = await connector.listSites();
      expect(typeof catalogue.complete).toBe('boolean');
      const ids = catalogue.sites.map((s) => s.externalId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every(isText)).toBe(true);
    });
  });
}
