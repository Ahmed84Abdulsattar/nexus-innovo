import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SITE_RETIRE_BLOCKED_REASONS,
  SYNC_RUN_JOBS,
  type CatalogueSitesDetails,
  type CatalogueSyncDetails,
  type CatalogueWarning,
  type IntegrationHealth,
  type IntegrationRun,
  type JobHealth,
} from '@nexus/shared';
import { IntegrationsPage } from '../src/features/admin/integrations/IntegrationsPage';
import { server } from '../src/test/server';

/** D21-06h: the sites step and the site and project warnings on the catalogue card of integration health. */
const NOW = '2026-12-15T09:00:00.000Z';
const STARTED = '2026-12-14T20:30:00.000Z';
const STARTED_DUBAI = '15 Dec 2026, 00:30:00 (Dubai)';

const sites = (over: Partial<CatalogueSitesDetails> = {}): CatalogueSitesDetails => ({
  state: 'read',
  listed: 12,
  total: 12,
  complete: true,
  inserted: 2,
  updated: 1,
  unchanged: 9,
  reappeared: 3,
  retired: 4,
  invalid: 5,
  ...over,
});
const notRead = (state: 'forbidden' | 'disabled' | 'failed', errorCode?: string) =>
  sites({
    state,
    listed: 0,
    total: null,
    complete: false,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    reappeared: 0,
    retired: 0,
    invalid: 0,
    ...(errorCode ? { errorCode } : {}),
  });
/** `step` null: the run stored no sites step. */
const details = (
  warnings: CatalogueWarning[] = [],
  step: CatalogueSitesDetails | null = sites(),
): CatalogueSyncDetails => ({
  job: 'catalogue_sync',
  seen: 22,
  total: 22,
  complete: true,
  inserted: 0,
  updated: 0,
  unchanged: 22,
  reappeared: 0,
  missed: 0,
  retired: 0,
  linkTodos: 0,
  warnings,
  ...(step ? { sites: step } : {}),
});
const run = (over: Partial<IntegrationRun> = {}): IntegrationRun => ({
  id: '700',
  job: 'catalogue_sync',
  status: 'partial',
  startedAt: STARTED,
  finishedAt: '2026-12-14T20:30:02.000Z',
  durationMs: 2000,
  itemsRead: 22,
  itemsWritten: 0,
  apiCalls: 2,
  creditsUsed: 0,
  lagSeconds: null,
  error: null,
  detailsState: 'ok',
  details: details(),
  ...over,
});

function show(lastRun: IntegrationRun | null, codes24h: string[] = []) {
  const jobs = SYNC_RUN_JOBS.map((job): JobHealth => ({
    job,
    lastRun: job === 'catalogue_sync' ? lastRun : null,
    lastSuccessAt: null,
    lastCompletedAt: job === 'live_poll' ? '2026-12-15T08:59:00.000Z' : null,
    runs24h: 0,
    failed24h: 0,
    partial24h: 0,
    skipped24h: 0,
    lag: null,
    rollup: null,
    warnings24h:
      job === 'catalogue_sync'
        ? codes24h.map((code) => ({ code, runs: 2, lastSeenAt: STARTED }))
        : [],
    notShownRun: null,
  }));
  const health: IntegrationHealth = {
    generatedAt: NOW,
    sourceSystem: 'datoms',
    enabled: true,
    jobs,
    budget: { windows: [], configuredShare: null, lastCallAt: null, latestRateLimit: null },
    linkTodos: [],
  };
  server.use(http.get('*/v1/admin/integrations/health', () => HttpResponse.json(health)));
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <IntegrationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
const card = async () =>
  (await screen.findByRole('heading', { name: 'Catalogue sync', level: 2 })).closest(
    'section',
  ) as HTMLElement;
const valueOf = (node: HTMLElement, label: string) =>
  within(node).getByText(label).nextElementSibling as HTMLElement;
const OFF = /^DATOMS sites are/;

function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the sites step', () => {
  it('read: the counts of the run and a link to the sites', async () => {
    show(run());
    const row = valueOf(await card(), 'Sites, last run');
    expect(row).toHaveTextContent('12 listed of 12, complete');
    expect(row).toHaveTextContent(
      '2 new, 1 changed, 9 unchanged, 3 came back, 4 retired, 5 not usable',
    );
    expect(within(row).getByRole('link', { name: 'See the DATOMS sites' })).toHaveAttribute(
      'href',
      '/admin/linking?tab=sites',
    );
    expect(screen.queryByRole('group', { name: OFF })).toBeNull();
  });

  it('a total DATOMS did not give is said so, not guessed', async () => {
    show(run({ details: details([], sites({ total: null, complete: false })) }));
    expect(valueOf(await card(), 'Sites, last run')).toHaveTextContent(
      '12 listed (DATOMS gave no total), not complete',
    );
  });

  it('failed: "—" with the code, none of the stored zeros, and no switched-off note', async () => {
    show(
      run({
        details: details(
          [{ code: 'sites_failed', errorCode: 'HttpError.503' }],
          notRead('failed', 'HttpError.503'),
        ),
      }),
    );
    const node = await card();
    const row = valueOf(node, 'Sites, last run');
    expect(row).toHaveTextContent('—');
    expect(row).toHaveTextContent('could not be read or stored (HttpError.503)');
    expect(row).not.toHaveTextContent('listed');
    expect(valueOf(node, 'Warnings, last run')).toHaveTextContent('could not be read');
    expect(screen.queryByRole('group', { name: OFF })).toBeNull();
  });

  it('failed after the list was read: the counts DATOMS gave, and that storing failed', async () => {
    show(
      run({
        details: details([{ code: 'sites_failed', errorCode: 'error' }], {
          ...notRead('failed', 'error'),
          listed: 0,
          total: 0,
        }),
      }),
    );
    const node = await card();
    // An empty list is an answer too: the total says DATOMS gave it.
    const row = valueOf(node, 'Sites, last run');
    expect(row).toHaveTextContent(/^0 listed of 0/);
    expect(row).toHaveTextContent(
      'DATOMS gave the list, but Nexus could not finish storing it (error). No site was retired.',
    );
    expect(valueOf(node, 'Warnings, last run')).toHaveTextContent(
      'DATOMS gave the site list, but Nexus could not finish storing it (error).',
    );
  });

  it.each([
    ['never ran', null, 'no run recorded'],
    ['no details', run({ detailsState: 'none', details: null }), 'no details stored'],
    ['unreadable', run({ detailsState: 'unreadable', details: null }), 'details not readable'],
    // An older run, or a caller the API does not send the sites to.
    ['no sites step', run({ details: details([], null) }), 'no sites step recorded'],
  ])('%s: "—" with the reason', async (_name, last, note) => {
    show(last, ['sites_forbidden']);
    const row = valueOf(await card(), 'Sites, last run');
    expect(row).toHaveTextContent('—');
    expect(row).toHaveTextContent(note);
    // The note is never derived from the 24 h codes.
    expect(screen.queryByRole('group', { name: OFF })).toBeNull();
  });
});

describe.each([390, 1440])('sites not read, at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it.each([
    {
      state: 'forbidden' as const,
      warnings: [{ code: 'sites_forbidden' as const }],
      title: 'DATOMS sites are not read',
      body: 'lacks the sites read permission (Q77). Sites still come from the asset list',
      code: 'sites_forbidden',
    },
    {
      state: 'forbidden' as const,
      warnings: [],
      title: 'DATOMS sites are not read',
      body: 'sites read permission',
      code: 'sites_forbidden',
    },
    {
      state: 'disabled' as const,
      warnings: [],
      title: 'DATOMS sites are switched off',
      body: 'the setting catalogue.sites_enabled',
      code: 'disabled',
    },
  ])(
    '$state, $warnings.length warnings: one note with the recorded code and time, axe clean',
    async ({ state, warnings, title, body, code }) => {
      const { container } = show(run({ details: details(warnings, notRead(state)) }));
      const node = await card();
      const note = within(node).getByRole('group', { name: OFF });
      expect(note).toHaveAccessibleName(title);
      expect(note).toHaveTextContent(body);
      expect(note).toHaveTextContent(`Recorded as ${code} by the run at ${STARTED_DUBAI}.`);
      const row = valueOf(node, 'Sites, last run');
      expect(row).toHaveTextContent('—');
      // The zeros the worker stores for a list it did not read are not shown as counts.
      expect(row).not.toHaveTextContent('0');
      const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
      expect(result.violations.map((v) => v.id)).toEqual([]);
    },
  );
});

describe('warnings in words', () => {
  it('the codes of the asset walk: each with its counts, and no number when there is none', async () => {
    const warnings: CatalogueSyncDetails['warnings'] = [
      { code: 'retire_blocked', wouldRetire: 9, active: 22, fraction: 9 / 22, maxFraction: 0.05 },
      { code: 'incomplete_walk', seen: 17, total: 22 },
      { code: 'incomplete_walk', seen: 17, total: null },
      { code: 'duplicate_ids', count: 2 },
      { code: 'invalid_rows', count: 1 },
      { code: 'capped' },
      { code: 'creation_capped', count: 4 },
    ];
    show(run({ details: details(warnings) }));
    const list = within(valueOf(await card(), 'Warnings, last run'));
    expect(list.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '9 assets of 22 disappeared from DATOMS (40.9%), more than one run may retire (5%); nothing was retired.',
      'The asset list was not complete: 17 read of 22; no asset was retired.',
      'The asset list was not complete: 17 read, and DATOMS gave no total; no asset was retired.',
      '2 rows of the asset list repeated an asset id; the last row of each id was used.',
      '1 row of the asset list could not be used and was left out.',
      'Reading the asset list stopped before its end.',
      '4 new sites got no project in this run, because it reached its limit of new projects; later runs continue.',
    ]);
  });

  it('the last run: each with its count', async () => {
    show(
      run({
        details: details([
          { code: 'projects_retired', count: 1 },
          { code: 'project_write_refused', count: 2 },
          { code: 'project_write_busy', count: 1 },
          { code: 'sites_incomplete', listed: 3, total: null },
          { code: 'invalid_rows', count: 7 },
        ]),
      }),
    );
    const items = within(valueOf(await card(), 'Warnings, last run'))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(items).toEqual([
      '1 project left the maps and lists, because DATOMS stopped listing the site.',
      '2 projects could not be changed and were left as before.',
      '1 project was being changed by someone else; the next run tries again.',
      'The site list was not complete: 3 listed, and DATOMS gave no total.',
      '7 rows of the asset list could not be used and were left out.',
    ]);
  });

  it('an empty site list is named as such: ignored, and no miss', async () => {
    show(
      run({
        details: details(
          [{ code: 'site_retire_blocked', wouldRetire: 8, maxPerRun: 1, reason: 'empty_walk' }],
          sites({ listed: 0, total: 0 }),
        ),
      }),
    );
    const node = await card();
    const text = valueOf(node, 'Warnings, last run');
    expect(text).toHaveTextContent('DATOMS sent an empty site list, although Nexus knows 8 sites');
    expect(text).toHaveTextContent('nothing was retired, and it does not count against any site');
    // Here the 0 is what DATOMS said.
    expect(valueOf(node, 'Sites, last run')).toHaveTextContent('0 listed of 0, complete');
  });

  it('every reason that stops a retirement has its own words', async () => {
    const seen = new Set<string>();
    for (const reason of [...SITE_RETIRE_BLOCKED_REASONS, undefined]) {
      const blocked: CatalogueWarning = {
        code: 'site_retire_blocked',
        wouldRetire: 2,
        maxPerRun: 1,
        ...(reason ? { reason } : {}),
      };
      const { unmount } = show(run({ details: details([blocked]) }));
      const text = valueOf(await card(), 'Warnings, last run').textContent ?? '';
      expect(text).toContain('nothing was retired');
      expect(text).toContain('2 sites');
      seen.add(text);
      unmount();
    }
    expect(seen.size).toBe(5);
  });

  it('the last 24 hours: the codes are explained there too; an unknown one keeps its words', async () => {
    show(run(), [
      'projects_retired',
      'project_write_refused',
      'project_write_busy',
      'site_retire_blocked',
      'some_future_code',
    ]);
    const list = within(await card()).getByRole('region', { name: 'Catalogue sync warnings' });
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Projects retired');
    expect(items[0]).toHaveTextContent('took the projects off the maps and lists');
    expect(items[0]).toHaveTextContent(`in 2 runs, last ${STARTED_DUBAI}`);
    expect(items[1]).toHaveTextContent('left as they are');
    expect(items[2]).toHaveTextContent('The next run tries again');
    expect(items[3]).toHaveTextContent('nothing was retired');
    expect(items[4]).toHaveTextContent('Some future code');
    expect(items[4]!.querySelector('p')).toBeNull();
  });
});
