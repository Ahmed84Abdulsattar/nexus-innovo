import { DAILY_FACT_DIMENSIONS, type DailyFactModuleKey } from '@nexus/shared';
import type { ConnectorCallOptions, ConnectorHealth } from '../src/connector-health.js';
import type { ListSitesOptions } from '../src/connector.js';
import type {
  DailyFactConnector,
  DailyFactWindow,
  ReadDailyFactsOptions,
  SourceDailyFact,
  SourceDailyFactDay,
  SourceDailyFactDims,
  SourceDailyFactPage,
} from '../src/daily-fact-connector.js';
import type { SourceSite, SourceSiteCatalogue } from '../src/types.js';
import type {
  SyntheticAttendanceReportAnswer,
  SyntheticPunchesAnswer,
  SyntheticTripRecordsAnswer,
  SyntheticTripsSummaryAnswer,
} from './fixtures/daily-facts.js';

/**
 * A scripted `DailyFactConnector` for tests: no network, no vendor. It serves the days it was given, in pages, and
 * can be told to leave a day incomplete or to fail part way, so a job's "complete reads only" rule can be tested.
 *
 * TEST-ONLY. It must never run in a worker: there is no sample data in any running Nexus (ADR 0020 decision 15).
 */

/** One site and day as the synthetic source holds it. */
export interface SyntheticDailyFactDay {
  siteExternalId: string;
  day: string;
  facts: Omit<SourceDailyFact, 'siteExternalId' | 'day'>[];
  /** Passed through to the completion marker. */
  final?: boolean;
  sourceUpdatedAt?: Date;
  /** The read of this day yields its facts and then no completion marker (a cut read). */
  incomplete?: boolean;
  /** The read of this day yields its first page (when it has more than one) and then throws this. */
  failWith?: Error;
}

export interface SyntheticDailyFactConnectorOptions {
  moduleKey: DailyFactModuleKey;
  /** Default `synthetic_<moduleKey>`. */
  sourceSystem?: string;
  /** Default `Asia/Dubai`. */
  timeZone?: string;
  days?: SyntheticDailyFactDay[];
  /** Leave out for a source with no site list (`listSites` is then absent). */
  sites?: SourceSite[];
  /** Facts per page. Default 2, so even a small day takes more than one page. */
  pageSize?: number;
  health?: Pick<ConnectorHealth, 'ok' | 'code'>;
  now?: () => Date;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

export class SyntheticDailyFactConnector implements DailyFactConnector {
  readonly sourceSystem: string;
  readonly moduleKey: DailyFactModuleKey;
  /** Every `readDailyFacts` window asked for, in order. */
  readonly reads: DailyFactWindow[] = [];
  listSites?: (options?: ListSitesOptions) => Promise<SourceSiteCatalogue>;

  private readonly timeZone: string;
  private readonly pageSize: number;
  private readonly days = new Map<string, SyntheticDailyFactDay>();
  private readonly now: () => Date;
  private healthAnswer: Pick<ConnectorHealth, 'ok' | 'code'>;

  constructor(options: SyntheticDailyFactConnectorOptions) {
    this.moduleKey = options.moduleKey;
    this.sourceSystem = options.sourceSystem ?? `synthetic_${options.moduleKey}`;
    this.timeZone = options.timeZone ?? 'Asia/Dubai';
    this.pageSize = Math.max(1, options.pageSize ?? 2);
    this.now = options.now ?? (() => new Date());
    this.healthAnswer = options.health ?? { ok: true };
    for (const day of options.days ?? []) this.setDay(day);
    const sites = options.sites;
    if (sites) {
      this.listSites = (opts) => {
        opts?.signal?.throwIfAborted();
        return Promise.resolve({
          sites: sites.map((s) => ({ ...s })),
          total: sites.length,
          complete: true,
          invalidRows: 0,
          capped: false,
        });
      };
    }
  }

  /** Adds a day, or restates it (the source changed its figures). */
  setDay(day: SyntheticDailyFactDay): void {
    this.days.set(`${day.siteExternalId}|${day.day}`, {
      ...day,
      facts: day.facts.map((f) => ({ ...f })),
    });
  }

  /** The source no longer answers for this day: a later read has no facts and no marker for it. */
  removeDay(siteExternalId: string, day: string): void {
    this.days.delete(`${siteExternalId}|${day}`);
  }

  setHealth(health: Pick<ConnectorHealth, 'ok' | 'code'>): void {
    this.healthAnswer = health;
  }

  async *readDailyFacts(
    window: DailyFactWindow,
    options: ReadDailyFactsOptions = {},
  ): AsyncIterable<SourceDailyFactPage> {
    const signal = options.signal;
    if (signal?.aborted) throw abortError(signal);
    this.reads.push({ ...window });
    const wanted = [...this.days.values()]
      .filter(
        (d) =>
          d.day >= window.fromDay &&
          d.day <= window.toDay &&
          (window.siteExternalId === undefined || d.siteExternalId === window.siteExternalId),
      )
      .sort(
        (a, b) => a.day.localeCompare(b.day) || a.siteExternalId.localeCompare(b.siteExternalId),
      );

    for (const day of wanted) {
      const facts: SourceDailyFact[] = day.facts.map((f) => ({
        ...f,
        dims: { ...f.dims },
        siteExternalId: day.siteExternalId,
        day: day.day,
      }));
      const chunks: SourceDailyFact[][] = [];
      for (let i = 0; i < facts.length; i += this.pageSize)
        chunks.push(facts.slice(i, i + this.pageSize));
      if (chunks.length === 0) chunks.push([]);
      for (const [index, chunk] of chunks.entries()) {
        // Like a real client: a request is not started after the signal aborted.
        await Promise.resolve();
        if (signal?.aborted) throw abortError(signal);
        const lastChunk = index === chunks.length - 1;
        if (day.failWith && (lastChunk || index === 1)) throw day.failWith;
        const marker: SourceDailyFactDay = {
          siteExternalId: day.siteExternalId,
          day: day.day,
          ...(day.final !== undefined ? { final: day.final } : {}),
          ...(day.sourceUpdatedAt ? { sourceUpdatedAt: day.sourceUpdatedAt } : {}),
        };
        yield {
          timeZone: this.timeZone,
          facts: chunk,
          completedDays: lastChunk && !day.incomplete ? [marker] : [],
          invalidRows: 0,
          attempts: 1,
        };
      }
    }
  }

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth> {
    options?.signal?.throwIfAborted();
    return Promise.resolve({ ...this.healthAnswer, checkedAt: this.now() });
  }
}

// ---------------------------------------------------------------------------------------------
// From a synthetic source answer to days. These do what a real connector does inside its own package: map the
// source's fields, count where the source has no total, and drop everything that names a person or a vehicle.
// ---------------------------------------------------------------------------------------------

const present = (value: string | undefined): value is string => value !== undefined && value !== '';

/** The trips grain of a count: the keys of its dims in allow-list order, joined with `_`, or `total`. */
export function tripGrain(dims: SourceDailyFactDims): string {
  const keys = DAILY_FACT_DIMENSIONS.trips.filter((key) => dims[key] !== undefined);
  return keys.length === 0 ? 'total' : keys.join('_');
}

/** A source that reports trip counts per site and day: figures pass through, `valueOrigin` is `source`. */
export function tripDaysFromSummary(answer: SyntheticTripsSummaryAnswer): SyntheticDailyFactDay[] {
  return answer.days.map((d) => {
    const updatedAt = d.updated_at !== undefined ? new Date(d.updated_at) : undefined;
    return {
      siteExternalId: d.site_id,
      day: d.date,
      ...(d.closed !== undefined ? { final: d.closed } : {}),
      ...(updatedAt ? { sourceUpdatedAt: updatedAt } : {}),
      facts: d.rows.map((r) => {
        const dims: SourceDailyFactDims = {
          ...(present(r.vehicle_class) ? { vehicleClass: r.vehicle_class } : {}),
          ...(present(r.direction) ? { direction: r.direction } : {}),
          ...(present(r.gate) ? { gate: r.gate } : {}),
        };
        return {
          metric: 'trips',
          grain: tripGrain(dims),
          dims,
          value: r.trips,
          valueOrigin: 'source' as const,
          ...(updatedAt ? { sourceUpdatedAt: updatedAt } : {}),
        };
      }),
    };
  });
}

/**
 * A source with single trip records only: the records are counted per vehicle class, direction and gate, in memory,
 * and the plate and the driver are dropped. `valueOrigin` is `counted`.
 */
export function tripDayFromRecords(answer: SyntheticTripRecordsAnswer): SyntheticDailyFactDay {
  const counts = new Map<
    string,
    { vehicleClass?: string; direction?: string; gate?: string; n: number }
  >();
  for (const record of answer.records) {
    const key = JSON.stringify([
      record.vehicle_class ?? '',
      record.direction ?? '',
      record.gate ?? '',
    ]);
    const row = counts.get(key) ?? {
      ...(present(record.vehicle_class) ? { vehicleClass: record.vehicle_class } : {}),
      ...(present(record.direction) ? { direction: record.direction } : {}),
      ...(present(record.gate) ? { gate: record.gate } : {}),
      n: 0,
    };
    row.n += 1;
    counts.set(key, row);
  }
  return {
    siteExternalId: answer.site_id,
    day: answer.date,
    facts: [...counts.values()].map(({ n, ...dims }) => ({
      metric: 'trips',
      grain: tripGrain(dims),
      dims,
      value: n,
      valueOrigin: 'counted' as const,
    })),
  };
}

/** A source with a daily attendance report: its own distinct total and its own groups. `valueOrigin` is `source`. */
export function manpowerDayFromReport(
  answer: SyntheticAttendanceReportAnswer,
): SyntheticDailyFactDay {
  const updatedAt = answer.generated_at !== undefined ? new Date(answer.generated_at) : undefined;
  const base = {
    metric: 'headcount',
    valueOrigin: 'source' as const,
    ...(updatedAt ? { sourceUpdatedAt: updatedAt } : {}),
  };
  const facts: SyntheticDailyFactDay['facts'] = [];
  // No total in the report means no total row: the day's headcount is then unknown, never a sum of groups.
  if (answer.total_present !== undefined) {
    facts.push({
      ...base,
      grain: 'total',
      dims: {},
      value: answer.total_present,
      ...(answer.total_hours !== undefined ? { manHours: answer.total_hours } : {}),
    });
  }
  for (const row of answer.by_company) {
    facts.push({
      ...base,
      grain: 'company',
      dims: { company: row.company },
      value: row.present,
      ...(row.hours !== undefined ? { manHours: row.hours } : {}),
    });
  }
  for (const row of answer.by_trade) {
    facts.push({
      ...base,
      grain: 'trade',
      dims: { trade: row.trade },
      value: row.present,
      ...(row.hours !== undefined ? { manHours: row.hours } : {}),
    });
  }
  return {
    siteExternalId: answer.site_id,
    day: answer.date,
    ...(updatedAt ? { sourceUpdatedAt: updatedAt } : {}),
    facts,
  };
}

/**
 * A source with punches only: different people are counted for the day, per company, per trade and per company and
 * trade, in memory. The day total is its own count, not a sum. Every code, name and punch is dropped before this
 * returns. `valueOrigin` is `counted`; man-hours stay absent (Nexus never works them out).
 */
export function manpowerDayFromPunches(answer: SyntheticPunchesAnswer): SyntheticDailyFactDay {
  const employees = new Map(answer.employees.map((e) => [e.code, e]));
  const total = new Set<string>();
  const groups = {
    company: new Map<string, Set<string>>(),
    trade: new Map<string, Set<string>>(),
    company_trade: new Map<string, Set<string>>(),
  };
  const add = (map: Map<string, Set<string>>, key: string, code: string): void => {
    const set = map.get(key) ?? new Set<string>();
    set.add(code);
    map.set(key, set);
  };
  for (const punch of answer.punches) {
    total.add(punch.code);
    const employee = employees.get(punch.code);
    const company = employee?.company;
    const trade = punch.trade ?? employee?.trade;
    if (present(company)) add(groups.company, company, punch.code);
    if (present(trade)) add(groups.trade, trade, punch.code);
    if (present(company) && present(trade)) {
      add(groups.company_trade, JSON.stringify([company, trade]), punch.code);
    }
  }
  const base = { metric: 'headcount', valueOrigin: 'counted' as const };
  const facts: SyntheticDailyFactDay['facts'] = [
    { ...base, grain: 'total', dims: {}, value: total.size },
  ];
  for (const [company, set] of groups.company) {
    facts.push({ ...base, grain: 'company', dims: { company }, value: set.size });
  }
  for (const [trade, set] of groups.trade) {
    facts.push({ ...base, grain: 'trade', dims: { trade }, value: set.size });
  }
  for (const [key, set] of groups.company_trade) {
    const [company, trade] = JSON.parse(key) as [string, string];
    facts.push({ ...base, grain: 'company_trade', dims: { company, trade }, value: set.size });
  }
  return { siteExternalId: answer.site_id, day: answer.date, facts };
}
