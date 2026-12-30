import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SYNC_RUN_JOBS,
  type BudgetWindow,
  type EventsSyncDetails,
  type IntegrationHealth,
  type IntegrationRun,
  type JobHealth,
} from '@nexus/shared';
import { createQueryClient } from '../src/app/queryClient';
import { IntegrationsPage } from '../src/features/admin/integrations/IntegrationsPage';
import { server } from '../src/test/server';

/**
 * QA of D21-03g on the merged branch: the events card for every recorded run status and off state, stale runs, details
 * the page cannot use, Dubai times over a day edge, the keyboard, axe at 390 and 1440 px, and what the budget panel
 * does with `siteCalls` (sent by the API since D21-06g; its column was added by D21-06h).
 */
const NOW = '2026-12-01T09:00:00.000Z';
const at = (secondsAgo: number) => new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();
const DAY = 86_400;
const OFF_NOTE = /DATOMS events are (switched|turned) off/;

const details = (over: Partial<EventsSyncDetails> = {}): EventsSyncDetails => ({
  job: 'events_sync',
  mode: 'live',
  state: 'on',
  windows: [],
  calls: 1,
  received: 0,
  inserted: 0,
  alreadyStored: 0,
  linked: 0,
  unresolved: 0,
  invalid: 0,
  paramsDropped: 0,
  positionRedacted: 0,
  historySkipped: 0,
  timeChanged: 0,
  readThrough: null,
  warnings: [],
  ...over,
});
const off = (state: 'forbidden' | 'disabled') =>
  details({ state, warnings: [{ code: `events_${state}` }] });

const eventsRun = (over: Partial<IntegrationRun> = {}): IntegrationRun => ({
  id: '900',
  job: 'events_sync',
  status: 'ok',
  startedAt: at(60),
  finishedAt: at(59),
  durationMs: 1000,
  itemsRead: 0,
  itemsWritten: 0,
  apiCalls: 1,
  creditsUsed: 0,
  lagSeconds: null,
  error: null,
  detailsState: 'ok',
  details: details(),
  ...over,
});

const job = (name: JobHealth['job'], over: Partial<JobHealth> = {}): JobHealth => ({
  job: name,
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
  ...over,
});

const budgetWindow = (window: BudgetWindow['window'], n: number): BudgetWindow => ({
  window,
  calls: 15 * n,
  listCalls: n,
  eventCalls: 2 * n,
  siteCalls: 3 * n,
  bulkCalls: 9 * n,
  credits: 88 * n,
  errors: 0,
  rateLimited: 0,
});

const health = (events: Partial<JobHealth> = {}): IntegrationHealth => ({
  generatedAt: NOW,
  sourceSystem: 'datoms',
  enabled: true,
  jobs: SYNC_RUN_JOBS.map((name) =>
    name === 'events_sync'
      ? job(name, events)
      : // A poll that completed a minute ago, so no other message is on the page.
        job(name, name === 'live_poll' ? { lastSuccessAt: at(60), lastCompletedAt: at(60) } : {}),
  ),
  budget: {
    windows: [budgetWindow('1h', 7), budgetWindow('24h', 11), budgetWindow('30d', 13)],
    configuredShare: null,
    lastCallAt: null,
    latestRateLimit: null,
  },
  linkTodos: [],
});

function show(h: IntegrationHealth, runs: IntegrationRun[] = []) {
  server.use(
    http.get('*/v1/admin/integrations/health', () => HttpResponse.json(h)),
    http.get('*/v1/admin/integrations/runs', ({ request }) => {
      const name = new URL(request.url).searchParams.get('job');
      return HttpResponse.json({ items: runs.filter((r) => r.job === name), nextCursor: null });
    }),
  );
  return render(
    <QueryClientProvider client={createQueryClient({ retry: false })}>
      <MemoryRouter initialEntries={['/admin/integrations']}>
        <IntegrationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const section = async (name: string) =>
  (await screen.findByRole('heading', { name, level: 2 })).closest('section') as HTMLElement;
const eventsCard = () => section('Events sync');
const valueOf = (card: HTMLElement, label: string) =>
  within(card).getByText(label).nextElementSibling as HTMLElement;

/** jsdom has no matchMedia; the page layout asks it for the width. */
function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal('innerWidth', width);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('each recorded state', () => {
  it.each(['ok', 'partial', 'failed', 'running', 'skipped'] as const)(
    'a run with status %s and events on: the stored status, and no switched-off note',
    async (status) => {
      show(
        health({
          lastRun: eventsRun({ status, ...(status === 'running' ? { finishedAt: null } : {}) }),
        }),
      );
      const card = await eventsCard();
      // `skipped` is also in the 24 h counts line, so look at the tag beside "Last run".
      const tag = within(card).getByText('Last run').parentElement as HTMLElement;
      expect(tag).toHaveTextContent(`Last run${status}`);
      expect(screen.queryByText(OFF_NOTE)).toBeNull();
      if (status === 'running') expect(card).toHaveTextContent('not finished');
    },
  );

  it.each(['forbidden', 'disabled'] as const)(
    'state %s: one note, in words, with the code as the run recorded it',
    async (state) => {
      show(
        health({
          lastRun: eventsRun({ status: 'skipped', details: off(state) }),
          warnings24h: [{ code: `events_${state}`, runs: 1, lastSeenAt: at(60) }],
        }),
      );
      const notes = within(await eventsCard()).getAllByRole('group', { name: OFF_NOTE });
      expect(notes).toHaveLength(1);
      expect(notes[0]).toHaveTextContent(
        `Recorded as events_${state} by the run at 01 Dec 2026, 12:59:00 (Dubai)`,
      );
      expect(notes[0]).toHaveTextContent(
        state === 'forbidden' ? 'Ask DATOMS to add it (Q77)' : 'the setting events.enabled',
      );
    },
  );

  it('read again after being off: no note, the old code stays only in the 24 h warnings', async () => {
    show(
      health({
        lastRun: eventsRun({ details: details({ readThrough: at(120) }) }),
        warnings24h: [{ code: 'events_forbidden', runs: 3, lastSeenAt: at(7200) }],
      }),
    );
    const card = await eventsCard();
    expect(screen.queryByText(OFF_NOTE)).toBeNull();
    expect(valueOf(card, 'Warnings, last run')).toHaveTextContent('None recorded');
    const warnings = within(card).getByRole('region', { name: 'Events sync warnings' });
    expect(warnings).toHaveTextContent('Events forbidden');
    expect(warnings).toHaveTextContent('in 3 runs, last 01 Dec 2026, 11:00:00 (Dubai)');
  });
});

describe('stale runs', () => {
  it('a note from a run of three days ago carries that time, and the last success its age', async () => {
    show(
      health({
        lastRun: eventsRun({
          status: 'skipped',
          startedAt: at(3 * DAY),
          finishedAt: at(3 * DAY),
          details: off('forbidden'),
        }),
        lastSuccessAt: at(5 * DAY),
        lastCompletedAt: at(5 * DAY),
      }),
    );
    const card = await eventsCard();
    expect(within(card).getByRole('group', { name: OFF_NOTE })).toHaveTextContent(
      'by the run at 28 Nov 2026, 13:00:00 (Dubai)',
    );
    expect(valueOf(card, 'Last run started')).toHaveTextContent('28 Nov 2026, 13:00:00 (Dubai)');
    expect(valueOf(card, 'Last success')).toHaveTextContent('5 d ago');
    expect(valueOf(card, 'Last 24 hours')).toHaveTextContent(
      '0 runs, 0 failed, 0 partial, 0 skipped',
    );
    // Only the live poll has a stopped alert (R-61).
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('details the page cannot use', () => {
  it.each([
    ['none', 'no details stored'],
    ['unreadable', 'details not readable'],
    ['too_large', 'details too large to show'],
  ] as const)(
    'detailsState %s: "—" with the reason, no counts and no note',
    async (state, reason) => {
      show(
        health({
          lastRun: eventsRun({ status: 'skipped', detailsState: state, details: null }),
          warnings24h: [{ code: 'events_forbidden', runs: 1, lastSeenAt: at(60) }],
        }),
      );
      const card = await eventsCard();
      const row = valueOf(card, 'Events, last run');
      expect(row).toHaveTextContent('—');
      expect(row).toHaveTextContent(reason);
      expect(card).not.toHaveTextContent('received');
      expect(within(card).queryByText('Events read through')).toBeNull();
      // The note is never derived from the 24 h codes.
      expect(screen.queryByText(OFF_NOTE)).toBeNull();
    },
  );

  it('details this page does not know (a newer API) read as not readable, and the page stays up', async () => {
    show(
      health({
        lastRun: eventsRun({
          details: { ...off('forbidden'), warnings: [{ code: 'brand_new_code' }] },
        }),
      }),
    );
    expect(valueOf(await eventsCard(), 'Events, last run')).toHaveTextContent(
      'details not readable',
    );
    expect(screen.queryByText(OFF_NOTE)).toBeNull();
    expect(await section('DATOMS call budget')).toBeInTheDocument();
  });
});

it('times are Dubai times over a day and month edge, whatever offset was stored', async () => {
  show(
    health({
      lastRun: eventsRun({
        details: details({
          readThrough: '2026-11-30T20:00:00.000Z',
          windows: [
            {
              kind: 'sweep',
              from: '2026-11-30T19:59:59.000Z',
              to: '2026-12-01T00:30:00.000+04:00',
              pages: 0,
              complete: false,
            },
          ],
        }),
      }),
    }),
  );
  const card = await eventsCard();
  const through = valueOf(card, 'Events read through');
  expect(through).toHaveTextContent('01 Dec 2026, 00:00:00 (Dubai)');
  expect(within(through).getAllByText(/Dubai/, { selector: 'time' })[0]).toHaveAttribute(
    'datetime',
    '2026-11-30T20:00:00.000Z',
  );
  expect(valueOf(card, 'Windows, last run')).toHaveTextContent(
    'Sweep: 30 Nov 2026, 23:59:59 (Dubai) to 01 Dec 2026, 00:30:00 (Dubai), 0 pages, not complete',
  );
});

describe.each([390, 1440])('at %i px', (width) => {
  const violations = async (node: HTMLElement) =>
    (await axe.run(node, { rules: { 'color-contrast': { enabled: false } } })).violations.map(
      (v) => v.id,
    );

  it.each([
    ['never ran', null],
    ['disabled', eventsRun({ status: 'skipped', details: off('disabled') })],
    ['unreadable details', eventsRun({ detailsState: 'unreadable', details: null })],
    ['failed with an error', eventsRun({ status: 'failed', error: { message: 'HTTP 502' } })],
  ])('has no axe violations: %s', async (_name, lastRun) => {
    setWidth(width);
    const { container } = show(health({ lastRun }));
    await eventsCard();
    expect(await violations(container)).toEqual([]);
  });

  it('keyboard: the note is no tab stop; a run opens with Enter, closes with Escape and gives the focus back', async () => {
    setWidth(width);
    const run = eventsRun({
      id: '901',
      status: 'skipped',
      startedAt: '2026-11-30T20:00:00.000Z',
      details: off('forbidden'),
    });
    show(health({ lastRun: run }), [run]);
    const user = userEvent.setup();
    const card = await eventsCard();
    const note = within(card).getByRole('group', { name: OFF_NOTE });
    expect(note).not.toHaveAttribute('tabindex');
    expect(note.querySelector('a, button, [tabindex]')).toBeNull();

    // jsdom does not toggle <details> from the keyboard; a native summary needs no test of that.
    await user.click(within(card).getByText('Run history: events sync'));
    // Phone cards and the desktop table are both in the DOM (CSS picks one): the last one is the phone card.
    const buttons = await within(card).findAllByRole('button', { name: 'Details of run 901' });
    const button = buttons[width === 390 ? buttons.length - 1 : 0] as HTMLElement;
    button.focus();
    await user.keyboard('{Enter}');
    const drawer = await screen.findByRole('dialog');
    expect(drawer).toHaveTextContent('Events sync run 901');
    expect(drawer).toHaveTextContent('01 Dec 2026, 00:00:00 (Dubai)');
    expect(drawer).toHaveTextContent('events_forbidden');
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(await violations(drawer)).toEqual([]);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(button).toHaveFocus();
  });
});

describe('budget panel with sites calls in the answer (column: D21-06h)', () => {
  it('shows every count it has a label for as the API sent it, and never folds sites calls into another', async () => {
    show(health());
    const panel = await section('DATOMS call budget');
    const table = within(panel).getByRole('table');
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    const list = within(panel).getByRole('list', { name: 'Calls and credits per window' });
    for (const [i, n] of [7, 11, 13].entries()) {
      const cells = within(within(table).getAllByRole('row')[i + 1] as HTMLElement)
        .getAllByRole('cell')
        .map((c) => c.textContent);
      const phone = within(list).getAllByRole('listitem')[i] as HTMLElement;
      for (const [label, value] of [
        ['Calls', 15 * n],
        ['Bulk reads', 9 * n],
        ['Asset list', n],
        ['Events calls', 2 * n],
        ['Credits', 88 * n],
      ] as const) {
        const text = new Intl.NumberFormat('en-GB').format(value);
        expect(cells[headers.indexOf(label)], label).toBe(text);
        expect(within(phone).getByText(label).nextElementSibling, label).toHaveTextContent(text);
      }
    }
    expect(panel).not.toHaveTextContent('%');
  });

  it('D21-06h: a "Sites calls" column, so the parts shown add up to "Calls"', async () => {
    show(health());
    const panel = await section('DATOMS call budget');
    const table = within(panel).getByRole('table');
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    const list = within(panel).getByRole('list', { name: 'Calls and credits per window' });
    const toNumber = (text: string | null | undefined) => Number((text ?? '').replace(/,/g, ''));
    const PARTS = ['Bulk reads', 'Asset list', 'Events calls', 'Sites calls'];
    for (const [i, n] of [7, 11, 13].entries()) {
      const cells = within(within(table).getAllByRole('row')[i + 1] as HTMLElement).getAllByRole(
        'cell',
      );
      const phone = within(list).getAllByRole('listitem')[i] as HTMLElement;
      const inTable = (label: string) => toNumber(cells[headers.indexOf(label)]?.textContent);
      const onPhone = (label: string) =>
        toNumber(within(phone).getByText(label).nextElementSibling?.textContent);
      for (const read of [inTable, onPhone]) {
        expect(read('Sites calls')).toBe(3 * n);
        expect(PARTS.reduce((sum, label) => sum + read(label), 0)).toBe(read('Calls'));
      }
    }
  });

  it('D21-06h: "—", never 0, when the answer has no sites count (an older API)', async () => {
    const h = health();
    for (const w of h.budget!.windows) delete w.siteCalls;
    show(h);
    const panel = await section('DATOMS call budget');
    const list = within(panel).getByRole('list', { name: 'Calls and credits per window' });
    const first = within(list).getAllByRole('listitem')[0] as HTMLElement;
    expect(within(first).getByText('Sites calls').nextElementSibling).toHaveTextContent(
      '—Not reported',
    );
  });
});
