import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { IntegrationHealth, IntegrationRun } from '@nexus/shared';
import { IntegrationsPage } from '../src/features/admin/integrations/IntegrationsPage';
import { server } from '../src/test/server';

const NOW = '2026-11-27T09:00:00.000Z';
const ago = (seconds: number) => new Date(new Date(NOW).getTime() - seconds * 1000).toISOString();

function run(
  over: Partial<IntegrationRun> & { id: string; job: IntegrationRun['job'] },
): IntegrationRun {
  return {
    status: 'ok',
    startedAt: ago(60),
    finishedAt: ago(59),
    durationMs: 1000,
    itemsRead: 22,
    itemsWritten: 20,
    apiCalls: 1,
    creditsUsed: 22,
    lagSeconds: 12,
    error: null,
    detailsState: 'none',
    details: null,
    ...over,
  };
}

const emptyJob = (
  job: IntegrationHealth['jobs'][number]['job'],
): IntegrationHealth['jobs'][number] => ({
  job,
  lastRun: null,
  lastSuccessAt: null,
  lastCompletedAt: null,
  runs24h: 0,
  failed24h: 0,
  partial24h: 0,
  skipped24h: 0,
  lag: null,
  rollup: null,
  warnings24h: [],
});

function healthy(over: Partial<IntegrationHealth> = {}): IntegrationHealth {
  return {
    generatedAt: NOW,
    sourceSystem: 'datoms',
    jobs: [
      emptyJob('catalogue_sync'),
      emptyJob('asset_state'),
      {
        ...emptyJob('live_poll'),
        lastRun: run({
          id: '90',
          job: 'live_poll',
          status: 'partial',
          detailsState: 'ok',
          details: {
            job: 'live_poll',
            written: 20,
            oldestTsWritten: '2026-11-27T08:59:00.000Z',
            warnings: [{ code: 'slow_poll', durationMs: 70000 }],
          },
        }),
        lastSuccessAt: ago(600),
        lastCompletedAt: ago(60),
        runs24h: 1400,
        failed24h: 2,
        partial24h: 30,
        skipped24h: 1,
        lag: { lagSeconds: 12, measuredAt: ago(60), oldestTsWritten: '2026-11-27T08:59:00.000Z' },
        warnings24h: [{ code: 'slow_poll', runs: 30, lastSeenAt: ago(60) }],
      },
      {
        ...emptyJob('rollup'),
        lastRun: run({
          id: '70',
          job: 'rollup',
          status: 'failed',
          error: { message: 'step failed' },
        }),
        rollup: {
          measuredAt: ago(120),
          doneThroughFiveMin: '2026-11-27T08:55:00.000Z',
          doneThroughHour: null,
          doneThroughDay: null,
          pendingLate: 2,
          retrying: 0,
          budgetReached: false,
          backlogBuckets: null,
        },
      },
      emptyJob('maintenance'),
    ],
    budget: {
      windows: [
        {
          window: '1h',
          calls: 60,
          listCalls: 12,
          bulkCalls: 48,
          credits: 1056,
          errors: 1,
          rateLimited: 0,
        },
        {
          window: '24h',
          calls: 1440,
          listCalls: 288,
          bulkCalls: 1152,
          credits: 25344,
          errors: 3,
          rateLimited: 1,
        },
        {
          window: '30d',
          calls: 43200,
          listCalls: 8640,
          bulkCalls: 34560,
          credits: 760320,
          errors: 9,
          rateLimited: 2,
        },
      ],
      configuredShare: 0.1,
      lastCallAt: ago(30),
      latestRateLimit: {
        at: ago(30),
        endpoint: 'telemetry.bulk',
        unit: 'credits',
        limit: 200,
        remaining: 150,
        reset: null,
      },
    },
    linkTodos: [
      { entityType: 'site', open: 0 },
      { entityType: 'asset', open: 3 },
      { entityType: 'asset_type', open: 0 },
      { entityType: 'status_value', open: 1 },
    ],
    ...over,
  };
}

function mock(health: IntegrationHealth, runs: IntegrationRun[] = []) {
  const calls: string[] = [];
  server.use(
    http.get('*/v1/admin/integrations/health', () => {
      calls.push('health');
      return HttpResponse.json(health);
    }),
    http.get('*/v1/admin/integrations/runs', ({ request }) => {
      const url = new URL(request.url);
      calls.push(`runs ${url.searchParams.toString()}`);
      const status = url.searchParams.get('status');
      const items = runs.filter(
        (r) => r.job === url.searchParams.get('job') && (!status || r.status === status),
      );
      return HttpResponse.json({ items, nextCursor: null });
    }),
  );
  return calls;
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/admin/integrations']}>
        <IntegrationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), ...utils };
}

const card = async (name: RegExp | string) =>
  (await screen.findByRole('heading', { name, level: 2 })).closest('section') as HTMLElement;

describe('integration health page', () => {
  it('shows any warning code in words, also one this version does not know', async () => {
    const health = healthy();
    health.jobs[0]!.warnings24h = ['projects_retired', 'some_future_code'].map((code) => ({
      code,
      runs: 1,
      lastSeenAt: ago(60),
    }));
    mock(health);
    setup();
    const sync = await card('Catalogue sync');
    expect(within(sync).getByText('Projects retired')).toBeInTheDocument();
    expect(within(sync).getByText('Some future code')).toBeInTheDocument();
  });

  it('shows one card per job with the stored status, last success, lag and warnings', async () => {
    mock(healthy());
    setup();
    for (const name of ['Catalogue sync', 'Asset state', 'Live poll', 'Rollup', 'Maintenance']) {
      expect(await card(name)).toBeInTheDocument();
    }
    const poll = await card('Live poll');
    expect(within(poll).getByText('partial')).toBeInTheDocument();
    expect(within(poll).getByText('1 min ago')).toBeInTheDocument();
    expect(within(poll).getByText('12 s')).toBeInTheDocument();
    expect(within(poll).getAllByText(/Dubai/, { selector: 'time' }).length).toBeGreaterThan(0);
    expect(within(poll).getByText('Slow poll')).toBeInTheDocument();
    expect(within(poll).getByText(/in 30 runs/)).toBeInTheDocument();
    expect(
      within(poll).getByText(/1400 runs, 2 failed, 30 partial, 1 skipped/),
    ).toBeInTheDocument();
    // A poll completed 1 minute ago: no stopped banner.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows "—" and a reason, never 0, for what was never recorded', async () => {
    mock(healthy());
    setup();
    const maintenance = await card('Maintenance');
    expect(within(maintenance).getByText('never ran')).toBeInTheDocument();
    const last = within(maintenance).getByText('Last success').nextElementSibling as HTMLElement;
    expect(last).toHaveTextContent('—');
    expect(last).toHaveTextContent('no run recorded');
    const rollup = await card('Rollup');
    expect(
      within(rollup).getByText('Last run error (as the worker stored it)'),
    ).toBeInTheDocument();
    expect(within(rollup).getByText('step failed')).toBeInTheDocument();
    expect(rollup).toHaveTextContent('1 hour: —');
  });

  it('shows a red alert when the live poll has not completed for more than 5 minutes', async () => {
    const h = healthy();
    const poll = h.jobs.find((j) => j.job === 'live_poll');
    if (poll) poll.lastCompletedAt = ago(7 * 60);
    mock(h);
    setup();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Live poll has not completed in the last 5 minutes');
    expect(alert).toHaveTextContent('7 min ago');
  });

  it('shows the alert when the live poll never completed', async () => {
    const h = healthy();
    h.jobs = h.jobs.map((j) => (j.job === 'live_poll' ? emptyJob('live_poll') : j));
    mock(h);
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('No finished run is recorded');
  });

  it('shows the budget windows as stored and the newest rate limit', async () => {
    mock(healthy());
    setup();
    const budget = (await screen.findByRole('heading', { name: 'DATOMS call budget' })).closest(
      'section',
    ) as HTMLElement;
    const row = within(budget).getByRole('row', { name: /Last 24 hours/ });
    expect(row).toHaveTextContent('1,440');
    expect(row).toHaveTextContent('25,344');
    expect(budget).toHaveTextContent('Configured share0.1');
    expect(budget).toHaveTextContent('limit 200, remaining 150, reset —');
  });

  it('lists open link to-dos by kind with links to the linking screen', async () => {
    mock(healthy());
    setup();
    const list = await screen.findByRole('list', { name: 'Open link to-dos by kind' });
    const assets = within(list).getByRole('link', { name: /Asset\b.*3 open/ });
    expect(assets).toHaveAttribute('href', '/admin/linking?kind=asset');
    expect(within(list).getByRole('link', { name: /^Site:\s*0 open$/ })).toBeInTheDocument();
  });

  it('shows the error with a retry when the API fails', async () => {
    server.use(
      http.get('*/v1/admin/integrations/health', () =>
        HttpResponse.json(
          { title: 'Internal Server Error', status: 500 },
          { status: 500, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    );
    setup();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('run history', () => {
  const runs = [
    run({
      id: '90',
      job: 'live_poll',
      status: 'partial',
      detailsState: 'ok',
      details: {
        job: 'live_poll',
        written: 20,
        oldestTsWritten: '2026-11-27T08:59:00.000Z',
        warnings: [{ code: 'slow_poll', durationMs: 70000 }],
      },
    }),
    run({
      id: '89',
      job: 'live_poll',
      status: 'failed',
      lagSeconds: null,
      error: { message: 'upstream refused' },
    }),
  ];

  it('is fetched only when opened, and filters by status through the API', async () => {
    const calls = mock(healthy(), runs);
    const { user } = setup();
    const poll = await card('Live poll');
    expect(calls.some((c) => c.startsWith('runs'))).toBe(false);
    await user.click(within(poll).getByText(/Run history: live poll/));
    await waitFor(() =>
      expect(
        within(poll).getAllByRole('button', { name: /Details of run/ }).length,
      ).toBeGreaterThan(0),
    );
    expect(calls.find((c) => c.startsWith('runs'))).toContain('job=live_poll');
    await user.selectOptions(within(poll).getByLabelText('Status'), 'failed');
    await waitFor(() => expect(calls.some((c) => c.includes('status=failed'))).toBe(true));
  });

  it('opens a drawer with the typed details, the error and Dubai times', async () => {
    mock(healthy(), runs);
    const { user } = setup();
    const poll = await card('Live poll');
    await user.click(within(poll).getByText(/Run history: live poll/));
    const buttons = await within(poll).findAllByRole('button', { name: 'Details of run 90' });
    await user.click(buttons[0] as HTMLElement);
    const drawer = await screen.findByRole('dialog');
    expect(drawer).toHaveTextContent('Live poll run 90');
    expect(within(drawer).getByText('Written')).toBeInTheDocument();
    expect(within(drawer).getByText('Oldest ts written')).toBeInTheDocument();
    expect(drawer).toHaveTextContent('(Dubai)');
    expect(drawer).toHaveTextContent('slow_poll');
  });

  it('shows the stored error of a failed run in the drawer', async () => {
    mock(healthy(), runs);
    const { user } = setup();
    const poll = await card('Live poll');
    await user.click(within(poll).getByText(/Run history: live poll/));
    const buttons = await within(poll).findAllByRole('button', { name: 'Details of run 89' });
    await user.click(buttons[0] as HTMLElement);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('group', { name: 'Error' })).toHaveTextContent(
      'upstream refused',
    );
    expect(drawer).toHaveTextContent('no typed details');
  });
});

describe('accessibility', () => {
  it('has no axe violations with a history open', async () => {
    mock(healthy(), [run({ id: '1', job: 'live_poll' })]);
    const { user, container } = setup();
    const poll = await card('Live poll');
    await user.click(within(poll).getByText(/Run history: live poll/));
    await within(poll).findAllByRole('button', { name: 'Details of run 1' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
