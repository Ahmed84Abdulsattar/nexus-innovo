import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventsSyncDetails, IntegrationHealth, IntegrationRun } from '@nexus/shared';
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
  notShownRun: null,
});

/** Typed details of an events-sync run as the worker stores them (D21-03g, ADR 0015). */
const eventsRunDetails = (over: Partial<EventsSyncDetails> = {}): EventsSyncDetails => ({
  job: 'events_sync',
  mode: 'live',
  state: 'on',
  windows: [
    {
      kind: 'catchup',
      from: '2026-11-27T06:00:00.000Z',
      to: '2026-11-27T08:45:00.000Z',
      pages: 2,
      complete: true,
    },
    {
      kind: 'poll',
      from: '2026-11-27T08:45:00.000Z',
      to: '2026-11-27T09:00:00.000Z',
      pages: 1,
      complete: false,
    },
  ],
  calls: 3,
  received: 12,
  inserted: 9,
  alreadyStored: 3,
  linked: 2,
  unresolved: 1,
  invalid: 0,
  paramsDropped: 0,
  positionRedacted: 0,
  historySkipped: 0,
  timeChanged: 0,
  readThrough: '2026-11-27T08:45:00.000Z',
  warnings: [{ code: 'unresolved_entities', count: 1 }],
  ...over,
});

/** A skipped events run that recorded the "off" state (`events_forbidden` or `events_disabled`). */
const eventsOffRun = (state: 'forbidden' | 'disabled'): IntegrationRun =>
  run({
    id: '501',
    job: 'events_sync',
    status: 'skipped',
    startedAt: '2026-11-27T08:30:00.000Z',
    finishedAt: '2026-11-27T08:30:01.000Z',
    itemsRead: 0,
    itemsWritten: 0,
    apiCalls: state === 'forbidden' ? 1 : 0,
    creditsUsed: 0,
    lagSeconds: null,
    detailsState: 'ok',
    details: eventsRunDetails({
      state,
      windows: [],
      calls: state === 'forbidden' ? 1 : 0,
      received: 0,
      inserted: 0,
      alreadyStored: 0,
      linked: 0,
      unresolved: 0,
      warnings: [{ code: state === 'forbidden' ? 'events_forbidden' : 'events_disabled' }],
    }),
  });

function withEvents(h: IntegrationHealth, lastRun: IntegrationRun | null): IntegrationHealth {
  return {
    ...h,
    jobs: h.jobs.map((j) => (j.job === 'events_sync' ? { ...j, lastRun } : j)),
  };
}

function healthy(over: Partial<IntegrationHealth> = {}): IntegrationHealth {
  return {
    generatedAt: NOW,
    sourceSystem: 'datoms',
    enabled: true,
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
      {
        ...emptyJob('events_sync'),
        lastRun: run({
          id: '500',
          job: 'events_sync',
          apiCalls: 3,
          creditsUsed: 0,
          lagSeconds: 900,
          detailsState: 'ok',
          details: eventsRunDetails(),
        }),
        lastSuccessAt: ago(59),
        lastCompletedAt: ago(59),
        runs24h: 1300,
        warnings24h: [{ code: 'unresolved_entities', runs: 4, lastSeenAt: ago(60) }],
      },
    ],
    budget: {
      windows: [
        {
          window: '1h',
          calls: 60,
          listCalls: 12,
          bulkCalls: 40,
          eventCalls: 8,
          credits: 1056,
          errors: 1,
          rateLimited: 0,
        },
        {
          window: '24h',
          calls: 1440,
          listCalls: 288,
          bulkCalls: 960,
          eventCalls: 192,
          credits: 25344,
          errors: 3,
          rateLimited: 1,
        },
        {
          window: '30d',
          calls: 43200,
          listCalls: 8640,
          bulkCalls: 28800,
          eventCalls: 5760,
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
    for (const name of [
      'Catalogue sync',
      'Asset state',
      'Live poll',
      'Rollup',
      'Maintenance',
      'Events sync',
    ]) {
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
    expect(alert).toHaveTextContent(/was 7 min ago at \d/);
    expect(alert).not.toHaveTextContent('ago ago');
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

  describe.each([
    ['phone', 390],
    ['desktop', 1440],
  ])('events calls in the budget panel at %s width (%i px)', (_name, width) => {
    it('shows the events calls per window as the API counted them', async () => {
      setWidth(width);
      mock(healthy());
      setup();
      const budget = (await screen.findByRole('heading', { name: 'DATOMS call budget' })).closest(
        'section',
      ) as HTMLElement;
      // From md up: a column of the table.
      const table = within(budget).getByRole('table');
      expect(within(table).getByRole('columnheader', { name: 'Events calls' })).toBeInTheDocument();
      const row = within(table).getByRole('row', { name: /Last 24 hours/ });
      const cells = within(row).getAllByRole('cell');
      const headers = within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent);
      expect(cells[headers.indexOf('Events calls')]).toHaveTextContent('192');
      expect(cells[headers.indexOf('Bulk reads')]).toHaveTextContent('960');
      // Phones: one card per window with the same numbers.
      const list = within(budget).getByRole('list', { name: 'Calls and credits per window' });
      const month = within(list).getAllByRole('listitem')[2] as HTMLElement;
      expect(month).toHaveTextContent('Last 30 days');
      const label = within(month).getByText('Events calls');
      expect(label.nextElementSibling).toHaveTextContent('5,760');
      // No cap or percentage is worked out.
      expect(budget).not.toHaveTextContent('%');
    });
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

/** PageLayout picks its layout with matchMedia; jsdom has none, so each width is stubbed. */
function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
    return {
      matches: width >= min,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });
  window.innerWidth = width;
}
const originalWidth = window.innerWidth;
afterEach(() => {
  vi.unstubAllGlobals();
  window.innerWidth = originalWidth;
});

describe('events sync card (D21-03g)', () => {
  it('shows the read-through mark, the windows, the counts and the warnings of the last run', async () => {
    mock(healthy());
    setup();
    const events = await card('Events sync');
    expect(within(events).getByText('ok')).toBeInTheDocument();
    const through = within(events).getByText('Events read through')
      .nextElementSibling as HTMLElement;
    expect(through).toHaveTextContent('27 Nov 2026, 12:45:00 (Dubai)');
    const windows = within(events).getByText('Windows, last run').nextElementSibling as HTMLElement;
    expect(within(windows).getAllByRole('listitem')).toHaveLength(2);
    expect(windows).toHaveTextContent(
      'Catchup: 27 Nov 2026, 10:00:00 (Dubai) to 27 Nov 2026, 12:45:00 (Dubai), 2 pages, complete',
    );
    expect(windows).toHaveTextContent('Poll:');
    expect(windows).toHaveTextContent('1 page, not complete');
    const counts = within(events).getByText('Events, last run').nextElementSibling as HTMLElement;
    expect(counts).toHaveTextContent(
      '12 received, 9 new, 3 already stored, 2 linked, 1 unresolved',
    );
    expect(counts).toHaveTextContent('3 DATOMS calls, live mode');
    expect(within(events).getByText('Warnings, last run').nextElementSibling).toHaveTextContent(
      'Unresolved entities (1)',
    );
    expect(within(events).getByText(/in 4 runs/)).toBeInTheDocument();
    // Reading normally: no switched-off note anywhere.
    expect(screen.queryByText(/DATOMS events are (switched|turned) off/)).toBeNull();
  });

  it('shows "—" with a reason when the job never ran or the details cannot be read', async () => {
    mock(withEvents(healthy(), null));
    const first = setup();
    let events = await card('Events sync');
    expect(within(events).getByText('never ran')).toBeInTheDocument();
    const through = within(events).getByText('Events read through')
      .nextElementSibling as HTMLElement;
    expect(through).toHaveTextContent('—');
    expect(through).toHaveTextContent('no run recorded');
    first.unmount();

    mock(
      withEvents(
        healthy(),
        run({ id: '502', job: 'events_sync', detailsState: 'unreadable', details: null }),
      ),
    );
    setup();
    events = await card('Events sync');
    const counts = within(events).getByText('Events, last run').nextElementSibling as HTMLElement;
    expect(counts).toHaveTextContent('—');
    expect(counts).toHaveTextContent('details not readable');
    expect(screen.queryByText(/DATOMS events are (switched|turned) off/)).toBeNull();
  });

  it('shows "—" for the read-through mark before any window was read completely', async () => {
    mock(
      withEvents(
        healthy(),
        run({
          id: '503',
          job: 'events_sync',
          detailsState: 'ok',
          details: eventsRunDetails({ readThrough: null, windows: [], warnings: [] }),
        }),
      ),
    );
    setup();
    const events = await card('Events sync');
    const through = within(events).getByText('Events read through')
      .nextElementSibling as HTMLElement;
    expect(through).toHaveTextContent('—');
    expect(through).toHaveTextContent('no window read completely yet');
    expect(within(events).getByText('Windows, last run').nextElementSibling).toHaveTextContent(
      'None read',
    );
    expect(within(events).getByText('Warnings, last run').nextElementSibling).toHaveTextContent(
      'None recorded',
    );
  });

  describe.each([
    ['phone', 390],
    ['desktop', 1440],
  ])('switched off at %s width (%i px)', (_name, width) => {
    it('events_forbidden: the plain-words message with the time the run recorded it', async () => {
      setWidth(width);
      mock(withEvents(healthy(), eventsOffRun('forbidden')));
      setup();
      const events = await card('Events sync');
      const note = within(events).getByRole('group', { name: 'DATOMS events are switched off' });
      expect(note).toHaveTextContent('The DATOMS key lacks the events permission (events_read)');
      expect(note).toHaveTextContent('Ask DATOMS to add it (Q77)');
      expect(note).toHaveTextContent(
        'Recorded as events_forbidden by the run at 27 Nov 2026, 12:30:00 (Dubai)',
      );
      expect(within(note).getByText(/12:30:00/, { selector: 'time' })).toHaveAttribute(
        'dateTime',
        '2026-11-27T08:30:00.000Z',
      );
      expect(within(events).getByText('skipped')).toBeInTheDocument();
      // Not the stopped-poll alert: that one is only for the live poll.
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('events_disabled: the setting message with the time the run recorded it', async () => {
      setWidth(width);
      mock(withEvents(healthy(), eventsOffRun('disabled')));
      setup();
      const events = await card('Events sync');
      const note = within(events).getByRole('group', { name: 'DATOMS events are turned off' });
      expect(note).toHaveTextContent('Turned off by the setting events.enabled');
      expect(note).toHaveTextContent(
        'Recorded as events_disabled by the run at 27 Nov 2026, 12:30:00 (Dubai)',
      );
      expect(
        within(events).queryByRole('group', { name: 'DATOMS events are switched off' }),
      ).toBeNull();
    });
  });

  it('shows the note from the run state even when the warning list is empty', async () => {
    const off = eventsOffRun('forbidden');
    off.details = { ...(off.details as EventsSyncDetails), warnings: [] };
    mock(withEvents(healthy(), off));
    setup();
    const events = await card('Events sync');
    expect(
      within(events).getByRole('group', { name: 'DATOMS events are switched off' }),
    ).toBeInTheDocument();
  });

  it('never shows the note on another job, even with the same warning code', async () => {
    const h = healthy();
    h.jobs = h.jobs.map((j) =>
      j.job === 'live_poll'
        ? { ...j, warnings24h: [{ code: 'events_forbidden', runs: 1, lastSeenAt: ago(60) }] }
        : j,
    );
    mock(h);
    setup();
    await card('Live poll');
    expect(screen.queryByText(/DATOMS events are (switched|turned) off/)).toBeNull();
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

  it.each([390, 1440])(
    'has no axe violations with the events switched-off note at %i px',
    async (width) => {
      setWidth(width);
      mock(withEvents(healthy(), eventsOffRun('forbidden')));
      const { container } = setup();
      const events = await card('Events sync');
      within(events).getByRole('group', { name: 'DATOMS events are switched off' });
      const results = await axe.run(container, {
        rules: { 'color-contrast': { enabled: false } },
      });
      expect(results.violations.map((v) => v.id)).toEqual([]);
    },
  );
});
