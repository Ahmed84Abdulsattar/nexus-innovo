import {
  MODULE_KEYS,
  projectOverviewSchema,
  type ModuleSummary,
  type PermissionKey,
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
  SiteLayoutSummaryProvider,
  newSummaryRequest,
  type ModuleSummaryProvider,
} from '../src/modules/modules/module-summaries.js';
import type {
  ModulesRepository,
  OverviewHeaderRow,
  SiteLayoutCounts,
} from '../src/modules/modules/modules.repository.js';
import { ModulesService } from '../src/modules/modules/modules.service.js';
import { MAX_ANSWER_TEXT, clipOrNull, clipText } from '../src/common/text/clip-text.js';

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
  const header: OverviewHeaderRow = {
    id: PROJECT,
    name: 'Example Project',
    code: 'EX-01',
    state: 'active',
    type: 'residential',
    districtId: '0193a7c2-0000-7000-8000-0000000000d1',
    district: 'Dubai',
    emirate: 'Dubai',
    clientName: null,
    consultantName: null,
    managerName: null,
    latitude: 25.045,
    longitude: 55.262,
    equipmentCount: 3,
  };

  const calls = { rules: 0, assetCounts: 0 };
  const repository = (
    feeds: ModuleFeed[] | null,
    flags: [string, boolean][] = [],
    found: OverviewHeaderRow = header,
    siteLayout: SiteLayoutCounts = { models: 0, buildings: 0, levels: 0, zones: 0 },
  ): ModulesRepository => ({
    siteLayoutCounts: () => Promise.resolve(siteLayout),
    rules: () => {
      calls.rules += 1;
      return Promise.resolve({ flags: new Map(flags), staleAfterSeconds: 300 });
    },
    feeds: () => Promise.resolve(feeds),
    overview: () => Promise.resolve(feeds === null ? null : { header: found, feeds }),
    assetCounts: () => {
      calls.assetCounts += 1;
      return Promise.resolve({
        equipment: {
          total: 12,
          byStatus: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((label, i) => ({
            label,
            count: i === 3 ? 4 : 1,
          })),
        },
        energy: { total: 1, byStatus: [{ label: 'Running', count: 1 }] },
      });
    },
  });
  const service = (repo: ModulesRepository, providers: ModuleSummaryProvider[]) =>
    new ModulesService(repo, providers);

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
  });

  it('one overview loads the rules once, and equipment and energy share one count of the assets', async () => {
    const repo = repository([feed(), feed({ moduleKey: 'energy' })]);
    calls.rules = 0;
    calls.assetCounts = 0;
    const overview = await service(repo, [
      new AssetCountSummaryProvider('equipment', repo),
      new AssetCountSummaryProvider('energy', repo),
    ]).overview(access, PROJECT);
    expect(calls).toEqual({ rules: 1, assetCounts: 1 });
    expect(overview?.summaries.equipment?.headline).toEqual({ value: 12, label: 'assets' });
    expect(overview?.summaries.energy).toMatchObject({
      headline: { value: 1, label: 'assets' },
      lines: [{ label: 'Running', value: 1 }],
    });
  });

  it('the header and the module rows clip over-long stored text, never failing the answer', async () => {
    const long = 'n'.repeat(599) + '😀' + 'tail';
    const repo = repository(
      [feed({ sourceName: 'S'.repeat(700), sourceSystem: 'c'.repeat(150) })],
      [],
      { ...header, clientName: long, consultantName: 'x'.repeat(601), managerName: 'short' },
    );
    const overview = await service(repo, []).overview(access, PROJECT);
    expect(() => projectOverviewSchema.parse(overview)).not.toThrow();
    // The emoji would be cut in half at 600: it is dropped whole.
    expect(overview?.project.clientName).toBe('n'.repeat(599));
    expect(overview?.project.consultantName).toHaveLength(600);
    expect(overview?.project.managerName).toBe('short');
    expect(overview?.modules[0]?.sourceName).toHaveLength(600);
    expect(overview?.modules[0]?.sourceSystem).toHaveLength(100);
    expect(overview?.project.liveSources[0]).toHaveLength(600);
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

  it('the site layout box: the counts as read, ok when any is above 0, no_data when all are 0 (Q710)', async () => {
    const layout = feed({
      moduleKey: 'site_layout',
      feedKind: 'static',
      sourceSystem: 'f',
      sourceName: 'Forma',
    });
    const flags: [string, boolean][] = [['project.bim', true]];
    const withModel = repository([layout], flags, header, {
      models: 2,
      buildings: 2,
      levels: 31,
      zones: 0,
    });
    const overview = await service(withModel, [new SiteLayoutSummaryProvider(withModel)]).overview(
      access,
      PROJECT,
    );
    expect(() => projectOverviewSchema.parse(overview)).not.toThrow();
    expect(overview?.summaries.site_layout).toEqual({
      state: 'ok',
      headline: { value: 2, label: 'models' },
      valueOrigin: 'counted',
      asOf: '2027-01-14T10:02:11.000Z',
      lines: [
        { label: 'buildings', value: 2 },
        { label: 'levels', value: 31 },
        { label: 'zones', value: 0 },
      ],
    });
    // The header carries the type and the district id as stored.
    expect(overview?.project).toMatchObject({ type: 'residential', districtId: header.districtId });

    const empty = repository([layout], flags);
    const none = await service(empty, [new SiteLayoutSummaryProvider(empty)]).overview(
      access,
      PROJECT,
    );
    expect(none?.summaries.site_layout).toMatchObject({
      state: 'no_data',
      headline: { value: 0, label: 'models' },
    });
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

describe('clipText', () => {
  it('returns text that fits as it is, and cuts longer text to the bound', () => {
    expect(clipText('abc', 3)).toBe('abc');
    expect(clipText('abcd', 3)).toBe('abc');
    expect(clipText('', 3)).toBe('');
    expect(clipText('x'.repeat(MAX_ANSWER_TEXT + 5))).toHaveLength(MAX_ANSWER_TEXT);
    expect(clipOrNull(null)).toBeNull();
    expect(clipOrNull('abcd', 2)).toBe('ab');
  });

  it('never leaves half of a surrogate pair', () => {
    const face = '😀'; // two UTF-16 units
    expect(clipText(`ab${face}c`, 3)).toBe('ab'); // the cut falls inside the pair: the pair is dropped
    expect(clipText(`ab${face}c`, 4)).toBe(`ab${face}`); // the cut falls after the pair: it is kept
    expect(clipText(face, 1)).toBe('');
    expect(clipText(face, 0)).toBe('');
  });
});

describe('newSummaryRequest', () => {
  it('runs a load once per key and gives every caller the same result, also a failure', async () => {
    const request = newSummaryRequest();
    let runs = 0;
    const load = () => {
      runs += 1;
      return Promise.resolve(runs);
    };
    expect(await Promise.all([request.once('a', load), request.once('a', load)])).toEqual([1, 1]);
    expect(await request.once('b', load)).toBe(2);
    const failing = () => Promise.reject(new Error('down'));
    await expect(request.once('c', failing)).rejects.toThrow('down');
    await expect(request.once('c', load)).rejects.toThrow('down');
    // Another request starts clean.
    expect(await newSummaryRequest().once('a', load)).toBe(3);
  });
});
