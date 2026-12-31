import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATALOGUE_SITES_STATES,
  catalogueSyncDetailsSchema,
  catalogueWarningSchema,
  SITE_RETIRE_BLOCKED_REASONS,
  SYNC_RUN_JOBS,
  type BudgetUsage,
  type CatalogueSitesDetails,
  type CatalogueSyncDetails,
  type CatalogueWarning,
  type IntegrationHealth,
  type IntegrationRun,
  type JobHealth,
} from '@nexus/shared';
import { AccessProvider, type Access } from '../src/auth';
import { IntegrationsPage } from '../src/features/admin/integrations/IntegrationsPage';
import { server } from '../src/test/server';

/**
 * QA of D21-06h: the sites parts of integration health with what the worker stores
 * (packages/connectors/core/src/catalogue/sync.ts `runSitesStep`, packages/shared/src/sync-run.ts). The code lists
 * come from the shared schema, so a new code without words fails here.
 */
const NOW = '2026-12-15T09:00:00.000Z';
// 20:30 UTC is the next day in Dubai.
const STARTED = '2026-12-14T20:30:00.000Z';
const STARTED_DUBAI = '15 Dec 2026, 00:30:00 (Dubai)';

/** `emptySitesDetails()` of the worker, then what a walk adds. */
const step = (over: Partial<CatalogueSitesDetails> = {}): CatalogueSitesDetails => ({
  state: 'read',
  listed: 0,
  total: null,
  complete: false,
  inserted: 0,
  updated: 0,
  unchanged: 0,
  reappeared: 0,
  retired: 0,
  invalid: 0,
  ...over,
});

/** One warning of every code, with the fields the worker sends. */
const WARNINGS: { [C in CatalogueWarning['code']]: Extract<CatalogueWarning, { code: C }> } = {
  retire_blocked: {
    code: 'retire_blocked',
    wouldRetire: 9,
    active: 22,
    fraction: 9 / 22,
    maxFraction: 0.2,
  },
  incomplete_walk: { code: 'incomplete_walk', seen: 17, total: 22 },
  duplicate_ids: { code: 'duplicate_ids', count: 2 },
  invalid_rows: { code: 'invalid_rows', count: 3 },
  capped: { code: 'capped' },
  creation_capped: { code: 'creation_capped', count: 4 },
  sites_forbidden: { code: 'sites_forbidden' },
  sites_incomplete: { code: 'sites_incomplete', listed: 3, total: 5 },
  site_retire_blocked: {
    code: 'site_retire_blocked',
    wouldRetire: 2,
    maxPerRun: 1,
    reason: 'over_cap',
  },
  sites_failed: { code: 'sites_failed', errorCode: 'DatomsApiError:429' },
  project_write_refused: { code: 'project_write_refused', count: 1 },
  project_write_busy: { code: 'project_write_busy', count: 2 },
  projects_retired: { code: 'projects_retired', count: 2 },
};
const CODES = catalogueWarningSchema.options.map((o) => o.shape.code.value);

const details = (
  warnings: CatalogueWarning[] = [],
  sites: CatalogueSitesDetails | null = step({ listed: 4, total: 4, complete: true, unchanged: 4 }),
): CatalogueSyncDetails =>
  // Parsed, so the tests only ever use what the worker's own schema accepts.
  catalogueSyncDetailsSchema.parse({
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
    ...(sites ? { sites } : {}),
    mode: 'live',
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

const NO_BUDGET: BudgetUsage = {
  windows: [],
  configuredShare: null,
  lastCallAt: null,
  latestRateLimit: null,
};

const ADMIN: Access = {
  status: 'signed-in',
  permissions: ['admin.integrations'],
  allProjects: true,
};

function show(
  lastRun: IntegrationRun | null,
  {
    codes24h = [],
    budget = NO_BUDGET,
    access = ADMIN,
  }: { codes24h?: string[]; budget?: BudgetUsage; access?: Access } = {},
) {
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
        ? codes24h.map((code) => ({ code, runs: 1, lastSeenAt: STARTED }))
        : [],
    notShownRun: null,
  }));
  const health: IntegrationHealth = {
    generatedAt: NOW,
    sourceSystem: 'datoms',
    enabled: true,
    jobs,
    budget,
    linkTodos: [],
  };
  server.use(
    http.get('*/v1/admin/integrations/health', () => HttpResponse.json(health)),
    http.get('*/v1/admin/integrations/runs', () =>
      HttpResponse.json({ items: lastRun ? [lastRun] : [], nextCursor: null }),
    ),
  );
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AccessProvider access={access}>
        <MemoryRouter>
          <IntegrationsPage />
        </MemoryRouter>
      </AccessProvider>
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

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('every warning code of the catalogue run', () => {
  it('the samples cover the schema', () => {
    expect(Object.keys(WARNINGS).sort()).toEqual([...CODES].sort());
  });

  it.each(CODES)('%s in the last run: shown in words, never as a raw code', async (code) => {
    show(run({ details: details([WARNINGS[code]]) }));
    const item = within(valueOf(await card(), 'Warnings, last run')).getByRole('listitem');
    expect(item.textContent!.length).toBeGreaterThan(5);
    expect(item).not.toHaveTextContent(/undefined|null|NaN|\[object/);
    expect(item.textContent).not.toMatch(/[a-z]_[a-z]+_?[a-z]* ?\(/);
  });

  it.each(CODES.filter((c) => /^(site|project)/.test(c)))(
    '%s in the last 24 hours: what it means is said',
    async (code) => {
      show(run(), { codes24h: [code] });
      const list = within(await card()).getByRole('region', { name: 'Catalogue sync warnings' });
      const item = within(list).getByRole('listitem');
      expect(item.querySelector('p')!.textContent!.length).toBeGreaterThan(40);
      expect(item).toHaveTextContent(`in 1 run, last ${STARTED_DUBAI}`);
    },
  );

  it('BUG B3: the codes of the asset walk (older than D21-06) are explained too, with their counts', async () => {
    const codes = CODES.filter((c) => !/^(site|project)/.test(c));
    expect(codes).toHaveLength(6);
    show(run({ details: details([WARNINGS.retire_blocked, WARNINGS.incomplete_walk]) }), {
      codes24h: codes,
    });
    const node = await card();
    const last = valueOf(node, 'Warnings, last run').textContent;
    const list = within(node).getByRole('region', { name: 'Catalogue sync warnings' });
    const unexplained = within(list)
      .getAllByRole('listitem')
      .filter((li) => li.querySelector('p') === null)
      .map((li) => li.firstElementChild!.textContent);
    expect({ unexplained, last }).toEqual({
      unexplained: [],
      // 9 assets would have been retired; 17 of 22 were seen.
      last: expect.stringMatching(/9[\s\S]*17/),
    });
  });

  it('unknown codes: words only, HTML as text, no guess', async () => {
    const { container } = show(run(), { codes24h: ['some_future_code', 'constructor'] });
    const list = within(await card()).getByRole('region', { name: 'Catalogue sync warnings' });
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Some future code');
    expect(items[1]).toHaveTextContent('Constructor');
    expect(container.querySelectorAll('[aria-label="Catalogue sync warnings"] p')).toHaveLength(0);
  });

  it('a last run with a code this web does not know (a newer worker): "—", not a broken page', async () => {
    const raw = { ...details(), warnings: [{ code: 'some_future_code' }] };
    show(run({ details: raw as unknown as IntegrationRun['details'] }));
    // The health answer is checked by the same schema, so either the card says so or the page shows an error.
    const shown = await Promise.race([
      card().then((node) => valueOf(node, 'Sites, last run').textContent),
      screen.findByRole('alert').then((node) => node.textContent),
    ]);
    expect(shown).toMatch(/not readable|went wrong/i);
    expect(screen.queryByRole('group', { name: OFF })).toBeNull();
  });
});

describe('the sites step, every state', () => {
  it.each(CATALOGUE_SITES_STATES.filter((s) => s !== 'read'))(
    '%s: the list was not read, so no count is shown and never "0 sites"',
    async (state) => {
      const warnings: CatalogueWarning[] =
        state === 'forbidden'
          ? [WARNINGS.sites_forbidden]
          : state === 'failed'
            ? [WARNINGS.sites_failed]
            : [];
      show(
        run({
          details: details(
            warnings,
            step({ state, ...(state === 'failed' ? { errorCode: 'DatomsApiError:429' } : {}) }),
          ),
        }),
      );
      const node = await card();
      const row = valueOf(node, 'Sites, last run');
      expect(row).toHaveTextContent(/^—/);
      expect(row).toHaveTextContent('not read');
      expect(row.textContent!.replace('DatomsApiError:429', '')).not.toMatch(/\d/);
      expect(node).not.toHaveTextContent(/\b0 sites?\b/);
      const note = screen.queryByRole('group', { name: OFF });
      if (state === 'failed') expect(note).toBeNull();
      else expect(note).toHaveTextContent(`by the run at ${STARTED_DUBAI}.`);
    },
  );

  it('BUG B4: a list that was read but could not be stored is not called "not read"', async () => {
    // runSitesStep(): the walk ended, then `upsertSites` failed on the database. `listed` and `total` are kept and
    // the code is the database error's name, so DATOMS did give the list.
    const errorCode = 'error';
    show(
      run({
        details: details(
          [{ code: 'sites_failed', errorCode }],
          step({ state: 'failed', listed: 412, total: 412, errorCode }),
        ),
      }),
    );
    const node = await card();
    expect(valueOf(node, 'Sites, last run')).not.toHaveTextContent('could not be read');
    expect(valueOf(node, 'Warnings, last run')).not.toHaveTextContent('could not be read');
  });

  it.each(['ok', 'failed', 'running', 'skipped'] as const)(
    'a run that is %s and recorded nothing about sites shows no switched-off note',
    async (status) => {
      show(run({ status, detailsState: 'none', details: null }), {
        codes24h: ['sites_forbidden'],
      });
      expect(valueOf(await card(), 'Sites, last run')).toHaveTextContent(/^—/);
      expect(screen.queryByRole('group', { name: OFF })).toBeNull();
    },
  );

  it('the note is gone once a later run read the list, although the 24 h list still has the code', async () => {
    show(run(), { codes24h: ['sites_forbidden'] });
    expect(valueOf(await card(), 'Sites, last run')).toHaveTextContent('4 listed of 4, complete');
    expect(screen.queryByRole('group', { name: OFF })).toBeNull();
  });

  it('"The details of each run give the reason" is true: Run history shows it', async () => {
    const user = userEvent.setup();
    show(run({ details: details([WARNINGS.site_retire_blocked]) }), {
      codes24h: ['site_retire_blocked'],
    });
    const node = await card();
    expect(node).toHaveTextContent('The details of each run give the reason.');
    await user.click(within(node).getByText('Run history: catalogue sync'));
    await user.click(
      (await within(node).findAllByRole('button', { name: 'Details of run 700' }))[0]!,
    );
    const drawer = await screen.findByRole('dialog');
    expect(drawer).toHaveTextContent('over_cap');
    expect(drawer).toHaveTextContent('Would retire2');
  });

  it.each([...SITE_RETIRE_BLOCKED_REASONS, undefined])(
    'retirement stopped (%s): nothing retired, and the advice names DATOMS, a setting or the action',
    async (reason) => {
      for (const wouldRetire of [1, 2]) {
        const warning: CatalogueWarning = {
          code: 'site_retire_blocked',
          wouldRetire,
          maxPerRun: 1,
          ...(reason ? { reason } : {}),
        };
        const { unmount } = show(run({ details: details([warning]) }));
        const text = valueOf(await card(), 'Warnings, last run');
        expect(text).toHaveTextContent('nothing was retired');
        expect(text).toHaveTextContent(wouldRetire === 1 ? /\b1 site\b/ : /\b2 sites\b/);
        expect(text).not.toHaveTextContent(/screen|Admin,/);
        // D21-06j: the admin action, except for an empty list, which makes no site retirable (Q131).
        const byHand = reason !== undefined && reason !== 'empty_walk';
        expect(text.textContent.includes('retire it by hand under Linking, DATOMS sites')).toBe(
          byHand,
        );
        // Q300: the way to those sites; an empty list makes none missing.
        const link = within(text).queryByRole('link', { name: 'See the missing sites' });
        if (reason === 'empty_walk') expect(link).toBeNull();
        else expect(link).toHaveAttribute('href', '/admin/linking?tab=sites&status=missing');
        unmount();
      }
    },
  );
});

it.each([
  ['no role with all projects', { ...ADMIN, allProjects: false }],
  ['no admin.integrations', { ...ADMIN, permissions: [] }],
] as [string, Access][])('%s: no link to the missing sites', async (_, access) => {
  show(run({ details: details([WARNINGS.site_retire_blocked]) }), { access });
  const text = valueOf(await card(), 'Warnings, last run');
  expect(text).toHaveTextContent('nothing was retired');
  expect(within(text).queryByRole('link')).toBeNull();
});

describe('budget: the parts add up to the calls', () => {
  const PARTS = ['Bulk reads', 'Asset list', 'Events calls', 'Sites calls'] as const;
  const window = (
    name: '1h' | '24h' | '30d',
    [bulkCalls, listCalls, eventCalls, siteCalls]: [number, number, number, number],
  ): BudgetUsage['windows'][number] => ({
    window: name,
    calls: bulkCalls + listCalls + eventCalls + siteCalls,
    bulkCalls,
    listCalls,
    eventCalls,
    siteCalls,
    credits: 0,
    errors: 0,
    rateLimited: 0,
  });
  const toNumber = (text: string | null | undefined) => {
    const clean = (text ?? '').replace(/,/g, '');
    return /^\d+$/.test(clean) ? Number(clean) : NaN;
  };

  it('with no calls, with only sites calls, and with thousands; in the table and on the phone', async () => {
    show(run(), {
      budget: {
        ...NO_BUDGET,
        windows: [
          window('1h', [0, 0, 0, 0]),
          window('24h', [0, 0, 0, 24]),
          window('30d', [43_200, 2_880, 1_440, 720]),
        ],
      },
    });
    const panel = (await screen.findByRole('heading', { name: 'DATOMS call budget' })).closest(
      'section',
    ) as HTMLElement;
    const table = within(panel).getByRole('table');
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    const phone = within(
      within(panel).getByRole('list', { name: 'Calls and credits per window' }),
    ).getAllByRole('listitem');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    for (const [i, calls] of [0, 24, 48_240].entries()) {
      const cells = within(rows[i]!).getAllByRole('cell');
      const inTable = (label: string) => toNumber(cells[headers.indexOf(label)]?.textContent);
      const onPhone = (label: string) =>
        toNumber(within(phone[i]!).getByText(label).nextElementSibling?.textContent);
      for (const read of [inTable, onPhone]) {
        expect(read('Calls')).toBe(calls);
        expect(PARTS.reduce((sum, part) => sum + read(part), 0)).toBe(calls);
      }
    }
  });

  it('a missing sites count is "—" in the table and on the phone, and the known zeros stay zeros', async () => {
    const w = window('1h', [0, 0, 0, 0]);
    delete w.siteCalls;
    show(run(), { budget: { ...NO_BUDGET, windows: [w] } });
    const panel = (await screen.findByRole('heading', { name: 'DATOMS call budget' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(panel).getAllByText('Not reported')).toHaveLength(2);
    const cells = within(within(panel).getAllByRole('row')[1]!).getAllByRole('cell');
    expect(cells.map((c) => c.textContent)).toEqual([
      'Last hour',
      '0',
      '0',
      '0',
      '0',
      '—Not reported',
      '0',
      '0',
      '0',
    ]);
  });

  it('no window at all: no number is made up', async () => {
    show(run());
    const panel = (await screen.findByRole('heading', { name: 'DATOMS call budget' })).closest(
      'section',
    ) as HTMLElement;
    expect(within(panel).getAllByRole('row')).toHaveLength(1);
    expect(panel.textContent!.replace(/\(429\)|30 days/g, '')).not.toMatch(/\d/);
  });
});
