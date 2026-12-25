import {
  MODULE_KEYS,
  projectOverviewSchema,
  type ModuleSummary,
  type PermissionKey,
  type ProjectLiveDetail,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import type { AccessContext } from '../src/common/auth/access-context.js';
import {
  countsForLive,
  isReportingNow,
  isStale,
  liveFields,
  parseFeeds,
  staleLimitSeconds,
  visibleFeeds,
  type ModuleFeed,
} from '../src/modules/modules/freshness.js';
import { MODULE_NAMES, MODULE_TAB_ORDER } from '../src/modules/modules/module-catalogue.js';
import {
  AssetCountSummaryProvider,
  type ModuleSummaryProvider,
} from '../src/modules/modules/module-summaries.js';
import type { ModulesRepository } from '../src/modules/modules/modules.repository.js';
import { ModulesService } from '../src/modules/modules/modules.service.js';
import type { ProjectsRepository } from '../src/modules/projects/projects.repository.js';

/** P2-03: the staleness rule `max(display.stale_after_seconds, 2 x poll interval)`, at its edges. No database. */

const feed = (over: Partial<ModuleFeed> = {}): ModuleFeed => ({
  moduleKey: 'equipment',
  sourceSystem: 'datoms',
  sourceName: 'DATOMS IoT Platform',
  feedKind: 'live',
  pollIntervalSeconds: 60,
  lastDataAt: '2027-01-14T10:02:11.000Z',
  ageSeconds: 30,
  ...over,
});

describe('the stale limit of a feed', () => {
  it('is display.stale_after_seconds while twice the poll interval is smaller', () => {
    expect(staleLimitSeconds(300, 60)).toBe(300);
    expect(staleLimitSeconds(300, 149)).toBe(300);
  });
  it('is the same at the point where the two are equal', () => {
    expect(staleLimitSeconds(300, 150)).toBe(300);
  });
  it('is twice the poll interval once that is larger', () => {
    expect(staleLimitSeconds(300, 151)).toBe(302);
    expect(staleLimitSeconds(300, 900)).toBe(1800);
  });
  it('is display.stale_after_seconds alone when no interval is known', () => {
    expect(staleLimitSeconds(300, null)).toBe(300);
    expect(staleLimitSeconds(300, Number.NaN)).toBe(300);
  });
});

describe('stale', () => {
  it('is false at the limit exactly and true just after it', () => {
    expect(isStale(feed({ ageSeconds: 300 }), 300)).toBe(false);
    expect(isStale(feed({ ageSeconds: 300.001 }), 300)).toBe(true);
    expect(isStale(feed({ ageSeconds: 299.999 }), 300)).toBe(false);
  });
  it('uses twice the poll interval when that is the larger limit', () => {
    const slow = { pollIntervalSeconds: 900 };
    expect(isStale(feed({ ...slow, ageSeconds: 301 }), 300)).toBe(false);
    expect(isStale(feed({ ...slow, ageSeconds: 1800 }), 300)).toBe(false);
    expect(isStale(feed({ ...slow, ageSeconds: 1800.5 }), 300)).toBe(true);
  });
  it('uses display.stale_after_seconds alone when the worker has written no interval yet', () => {
    expect(isStale(feed({ pollIntervalSeconds: null, ageSeconds: 300 }), 300)).toBe(false);
    expect(isStale(feed({ pollIntervalSeconds: null, ageSeconds: 301 }), 300)).toBe(true);
  });
  it('follows a changed setting at once (worked out when read, nothing stored)', () => {
    const f = feed({ ageSeconds: 400 });
    expect(isStale(f, 300)).toBe(true);
    expect(isStale(f, 600)).toBe(false);
  });
  it('is never true for a feed with no data yet: that is "no data", not "old data"', () => {
    const none = feed({ lastDataAt: null, ageSeconds: null });
    expect(isStale(none, 300)).toBe(false);
    expect(isReportingNow(none, 300)).toBe(false);
  });
  it('is never true for a catalogue or a static feed, however old', () => {
    for (const feedKind of ['catalogue', 'static'] as const) {
      const old = feed({ feedKind, pollIntervalSeconds: null, ageSeconds: 10_000_000 });
      expect(isStale(old, 300)).toBe(false);
      expect(countsForLive(old)).toBe(false);
      expect(isReportingNow(old, 300)).toBe(false);
    }
  });
  it('a device time a little ahead of the clock is fresh, not stale', () => {
    const ahead = feed({ ageSeconds: -45 });
    expect(isStale(ahead, 300)).toBe(false);
    expect(isReportingNow(ahead, 300)).toBe(true);
  });
});

describe('the live fields of a project', () => {
  it('no feed: not live, no time, no source', () => {
    expect(liveFields([], 300)).toEqual({ live: false, lastDataAt: null, liveSources: [] });
  });
  it('one fresh live feed makes the project live and names its source', () => {
    expect(liveFields([feed()], 300)).toEqual({
      live: true,
      lastDataAt: '2027-01-14T10:02:11.000Z',
      liveSources: ['DATOMS IoT Platform'],
    });
  });
  it('a stale feed keeps its time and names no source', () => {
    expect(liveFields([feed({ ageSeconds: 7200 })], 300)).toEqual({
      live: false,
      lastDataAt: '2027-01-14T10:02:11.000Z',
      liveSources: [],
    });
  });
  it('a feed with no data yet gives null, never a zero or a guess', () => {
    expect(liveFields([feed({ lastDataAt: null, ageSeconds: null })], 300)).toEqual({
      live: false,
      lastDataAt: null,
      liveSources: [],
    });
  });
  it('takes the newest time over the live feeds; each reporting source once, sorted', () => {
    const fields = liveFields(
      [
        feed({ ageSeconds: 7200, lastDataAt: '2027-01-14T08:00:00.000Z' }),
        feed({ moduleKey: 'energy', ageSeconds: 20, lastDataAt: '2027-01-14T10:02:21.000Z' }),
        feed({ sourceSystem: 'b', sourceName: 'B source', ageSeconds: 100, lastDataAt: 'x' }),
        feed({ moduleKey: 'trips', sourceSystem: 'a', sourceName: 'A source', ageSeconds: 50 }),
        feed({ moduleKey: 'energy', sourceSystem: 'a', sourceName: 'A source', ageSeconds: 60 }),
      ],
      300,
    );
    expect(fields).toEqual({
      live: true,
      lastDataAt: '2027-01-14T10:02:21.000Z',
      liveSources: ['A source', 'B source', 'DATOMS IoT Platform'],
    });
  });
  it('a static or catalogue feed never makes a pin blink and never gives the time', () => {
    const fields = liveFields(
      [
        feed({
          moduleKey: 'materials',
          feedKind: 'static',
          pollIntervalSeconds: null,
          ageSeconds: 5,
        }),
        feed({ moduleKey: 'cctv', feedKind: 'catalogue', ageSeconds: 5 }),
      ],
      300,
    );
    expect(fields).toEqual({ live: false, lastDataAt: null, liveSources: [] });
  });
});

describe('which feeds a caller may see', () => {
  const all = MODULE_KEYS.map((moduleKey) => feed({ moduleKey }));
  const read = new Set<PermissionKey>(['project.read']);
  const keys = (feeds: ModuleFeed[]) => feeds.map((f) => f.moduleKey);

  it('with no flag row at all: only the modules that have no flag (default deny)', () => {
    expect(keys(visibleFeeds(all, new Map(), read))).toEqual(['equipment', 'energy']);
  });
  it('a flag that is off hides its module; one that is on lists it', () => {
    const flags = new Map([
      ['project.bim', true],
      ['project.trips', false],
      ['project.materials', true],
    ]);
    expect(keys(visibleFeeds(all, flags, read))).toEqual([
      'site_layout',
      'equipment',
      'energy',
      'materials',
    ]);
  });
  it('cctv needs cctv.view as well as its flag', () => {
    const flags = new Map([['project.cctv', true]]);
    expect(keys(visibleFeeds(all, flags, read))).not.toContain('cctv');
    const withCctv = new Set<PermissionKey>(['project.read', 'cctv.view']);
    expect(keys(visibleFeeds(all, flags, withCctv))).toContain('cctv');
    expect(keys(visibleFeeds(all, new Map(), withCctv))).not.toContain('cctv');
  });
  it('a caller without project.read sees none', () => {
    expect(visibleFeeds(all, new Map(), new Set<PermissionKey>(['portfolio.read']))).toEqual([]);
  });
});

describe('reading the rows the database returns', () => {
  it('keeps a known row and drops a module key or a feed kind this build does not know', () => {
    const rows = [
      {
        k: 'equipment',
        c: 'datoms',
        n: 'DATOMS',
        f: 'live',
        p: 60,
        t: '2027-01-14T10:02:11.000Z',
        a: 12.5,
      },
      { k: 'weather', c: 'x', n: 'X', f: 'live', p: 60, t: null, a: null },
      { k: 'energy', c: 'datoms', n: 'DATOMS', f: 'push', p: 60, t: null, a: null },
      { k: 'materials', c: 'sheet', n: 'Sheet', f: 'static', p: null, t: null, a: null },
      null,
      'text',
    ];
    expect(parseFeeds(rows)).toEqual([
      feed({ sourceName: 'DATOMS', ageSeconds: 12.5 }),
      feed({
        moduleKey: 'materials',
        sourceSystem: 'sheet',
        sourceName: 'Sheet',
        feedKind: 'static',
        pollIntervalSeconds: null,
        lastDataAt: null,
        ageSeconds: null,
      }),
    ]);
    expect(parseFeeds(null)).toEqual([]);
    expect(parseFeeds({})).toEqual([]);
  });
});

describe('module names and tab order', () => {
  it('every module key has a name and a place', () => {
    expect([...MODULE_TAB_ORDER].sort()).toEqual([...MODULE_KEYS].sort());
    for (const key of MODULE_KEYS) expect(MODULE_NAMES[key].length).toBeGreaterThan(0);
  });
});

describe('the modules service', () => {
  const PROJECT = '0193a7c2-0000-7000-8000-000000000001';
  const access: AccessContext = {
    userId: PROJECT,
    roles: [],
    permissions: new Set<PermissionKey>(['project.read']),
    allProjects: true,
    projectIds: new Set(),
  };
  const detail = {
    id: PROJECT,
    name: 'Example Project',
    code: 'EX-01',
    state: 'active',
    type: null,
    districtId: null,
    district: 'Dubai',
    emirate: 'Dubai',
    latitude: 25.045,
    longitude: 55.262,
    equipmentCount: 3,
    address: null,
    timezone: 'Asia/Dubai',
    boundary: null,
    clientName: null,
    consultantName: null,
    managerName: null,
    updatedAt: '2027-01-10T08:00:00.000Z',
    sourceSites: [],
    live: false,
    lastDataAt: null,
    liveSources: [],
  } as ProjectLiveDetail;

  const repository = (
    feeds: ModuleFeed[] | null,
    flags: [string, boolean][] = [],
  ): ModulesRepository => ({
    rules: () => Promise.resolve({ flags: new Map(flags), staleAfterSeconds: 300 }),
    feeds: () => Promise.resolve(feeds),
    assetCounts: (_a, _p, energyOnly) =>
      Promise.resolve(
        energyOnly
          ? { total: 1, byStatus: [{ label: 'Running', count: 1 }] }
          : {
              total: 12,
              byStatus: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((label, i) => ({
                label,
                count: i === 3 ? 4 : 1,
              })),
            },
      ),
  });
  const projects = (found: ProjectLiveDetail | null) =>
    ({ find: () => Promise.resolve(found) }) as unknown as ProjectsRepository;
  const service = (repo: ModulesRepository, providers: ModuleSummaryProvider[], found = detail) =>
    new ModulesService(repo, projects(found), providers);

  it('lists the feeds in tab order, whatever order the rows come in', async () => {
    const repo = repository(
      [
        feed({
          moduleKey: 'materials',
          feedKind: 'static',
          sourceSystem: 's',
          sourceName: 'Sheet',
        }),
        feed({ moduleKey: 'energy' }),
        feed({ moduleKey: 'equipment', sourceSystem: 'z', sourceName: 'Z source' }),
        feed({ moduleKey: 'equipment' }),
        feed({
          moduleKey: 'site_layout',
          feedKind: 'static',
          sourceSystem: 'f',
          sourceName: 'Forma',
        }),
      ],
      [
        ['project.bim', true],
        ['project.materials', true],
      ],
    );
    const result = await service(repo, []).modules(access, PROJECT.toUpperCase());
    expect(result?.projectId).toBe(PROJECT);
    expect(result?.modules.map((m) => [m.key, m.sourceName, m.name])).toEqual([
      ['site_layout', 'Forma', 'Site layout'],
      ['equipment', 'DATOMS IoT Platform', 'Equipment'],
      ['equipment', 'Z source', 'Equipment'],
      ['energy', 'DATOMS IoT Platform', 'Energy'],
      ['materials', 'Sheet', 'Materials'],
    ]);
    expect(result?.live).toBe(true);
  });

  it('answers null when the project is not found or out of scope', async () => {
    expect(await service(repository(null), []).modules(access, PROJECT)).toBeNull();
    expect(await service(repository(null), []).overview(access, PROJECT)).toBeNull();
    expect(
      await service(repository([feed()]), [], null as unknown as ProjectLiveDetail).overview(
        access,
        PROJECT,
      ),
    ).toBeNull();
  });

  it('one failing summary does not fail the overview, and its error is not shown', async () => {
    const repo = repository([feed(), feed({ moduleKey: 'energy' })]);
    const failing: ModuleSummaryProvider = {
      key: 'energy',
      summary: () => Promise.reject(new Error('connection to 10.0.0.5 refused')),
    };
    const overview = await service(repo, [
      new AssetCountSummaryProvider('equipment', repo),
      failing,
    ]).overview(access, PROJECT);
    expect(() => projectOverviewSchema.parse(overview)).not.toThrow();
    expect(Object.keys(overview?.summaries ?? {})).toEqual(['equipment', 'energy']);
    expect(overview?.summaries.energy).toEqual({ state: 'error' });
    expect(JSON.stringify(overview)).not.toContain('10.0.0.5');
    const equipment = overview?.summaries.equipment as ModuleSummary;
    expect(equipment.state).toBe('ok');
    expect(equipment.headline).toEqual({ value: 12, label: 'assets' });
    expect(equipment.valueOrigin).toBe('counted');
    // At most six lines: the labels with the most assets first, then by label.
    expect(equipment.lines).toEqual([
      { label: 'd', value: 4 },
      { label: 'a', value: 1 },
      { label: 'b', value: 1 },
      { label: 'c', value: 1 },
      { label: 'e', value: 1 },
      { label: 'f', value: 1 },
    ]);
    // The header's live fields come from the same rows as the modules list.
    expect(overview?.project).toMatchObject({
      id: PROJECT,
      live: true,
      lastDataAt: '2027-01-14T10:02:11.000Z',
      liveSources: ['DATOMS IoT Platform'],
    });
  });

  it('a module with no data yet has state no_data and a null time', async () => {
    const repo = repository([feed({ lastDataAt: null, ageSeconds: null })]);
    const overview = await service(repo, [
      new AssetCountSummaryProvider('equipment', repo),
    ]).overview(access, PROJECT);
    expect(overview?.summaries.equipment).toMatchObject({ state: 'no_data', asOf: null });
    expect(overview?.project).toMatchObject({ live: false, lastDataAt: null, liveSources: [] });
    expect(overview?.modules[0]).toMatchObject({ stale: false, lastDataAt: null });
  });

  it('a listed module whose summary is not built yet shows an error box, never a made-up figure', async () => {
    const repo = repository(
      [feed({ moduleKey: 'trips', sourceSystem: 't', sourceName: 'Trips source' })],
      [['project.trips', true]],
    );
    const overview = await service(repo, []).overview(access, PROJECT);
    expect(overview?.summaries).toEqual({ trips: { state: 'error' } });
  });
});
