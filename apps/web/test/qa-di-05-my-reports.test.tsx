import type { MyDataIssueItem, PermissionKey } from '@nexus/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { Route, RouterProvider, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_REFRESH_MS, myDataIssuesKey } from '../src/api/queries';
import { MyReportsPage } from '../src/features/data-issues/MyReportsPage';
import { createDataIssuesFake, dataIssueHandlers, makeReport } from '../src/test/dataIssues';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, VIEWER, without } from './data-issue-helpers';

/**
 * QA DI-05: "My reports" at the edges (page sizes, equal times, refresh, reopened reports, an asset that moved or
 * retired, other people's fields), and the feature in the whole app: who reaches it, and that sending a report
 * leaves DATOMS events and data alone.
 */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const PROJECT = SAMPLE_PROJECTS[0]!;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  sessionStorage.clear();
});

const page = (
  <Routes>
    <Route path="data-issues/mine" element={<MyReportsPage />} />
  </Routes>
);
function open(reports: MyDataIssueItem[]) {
  const fake = createDataIssuesFake({ reports });
  server.use(...dataIssueHandlers(fake));
  return { fake, ...renderWithDialog(page, { path: '/data-issues/mine' }) };
}
const rows = async () =>
  within(await screen.findByRole('list', { name: 'Your reports' })).getAllByRole('article');
const texts = async () =>
  (await rows()).map((row) => row.querySelector('[data-user-text]')!.textContent);
const loadMore = () => screen.queryByRole('button', { name: 'Load more' });
const many = (count: number, at: (i: number) => number) =>
  Array.from({ length: count }, (_, i) => makeReport(at(i), { description: `No. ${i}` }));

describe('paging at the edges', () => {
  it.each([
    [1, false],
    [49, false],
    [50, false],
    [51, true],
  ])('%i reports: "Load more" offered: %s', async (count, more) => {
    open(many(count, (i) => i + 1));
    expect(await rows()).toHaveLength(Math.min(count, 50));
    expect(loadMore() !== null).toBe(more);
    expect(
      screen.getByText(count === 1 ? /^1 report shown, newest/ : /reports shown, newest/),
    ).toBeInTheDocument();
  });

  it('100 reports: the second page is full and is the last', async () => {
    const { fake } = open(many(100, (i) => i + 1));
    await rows();
    await userEvent.click(loadMore()!);
    await waitFor(async () => expect(await rows()).toHaveLength(100));
    expect(loadMore()).toBeNull();
    expect(fake.listed).toHaveLength(2);
  });

  it('equal times across the page border: every report once, in the order of the API', async () => {
    const { fake } = open(many(60, () => 5));
    await rows();
    await userEvent.click(loadMore()!);
    await waitFor(async () => expect(await rows()).toHaveLength(60));
    const expected = [...fake.reports]
      .sort((a, b) => b.id.localeCompare(a.id))
      .map((r) => r.description);
    expect(await texts()).toEqual(expected);
    expect(new Set(expected).size).toBe(60);
  });

  it('a double press on "Load more" adds one page, with every report once', async () => {
    open(many(120, (i) => i + 1));
    await rows();
    const button = loadMore()!;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(async () => expect(await rows()).toHaveLength(100));
    expect(new Set(await texts()).size).toBe(100);
  });

  it('a refresh with two pages open keeps both, and a new report comes first, once', async () => {
    const { fake, client } = open(many(70, (i) => i + 1));
    await rows();
    await userEvent.click(loadMore()!);
    await waitFor(async () => expect(await rows()).toHaveLength(70));
    vi.setSystemTime(NOW.getTime() + 30_000);
    fake.reports.push(makeReport(0, { description: 'Just now' }));
    await act(() => client.refetchQueries({ queryKey: myDataIssuesKey }));
    await waitFor(async () => expect(await rows()).toHaveLength(71));
    const shown = await texts();
    expect(shown[0]).toBe('Just now');
    expect(new Set(shown).size).toBe(71);
  });
});

describe('what a report shows over time', () => {
  it('is asked again every 60 s: open, resolved with a note, open again without it', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      now: NOW,
      shouldAdvanceTime: true,
    });
    const { fake } = open([makeReport(5, { description: 'Mine' })]);
    const tick = () => act(() => vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS));
    expect(within((await rows())[0]!).getByText('Open')).toBeInTheDocument();

    Object.assign(fake.reports[0]!, {
      status: 'resolved',
      resolvedAt: '2026-12-15T08:30:20.000Z',
      resolutionNote: 'Sensor replaced',
    });
    await tick();
    expect(await screen.findByText('Sensor replaced')).toBeInTheDocument();
    expect(screen.queryByText('Open')).toBeNull();

    Object.assign(fake.reports[0]!, { status: 'open', resolvedAt: null, resolutionNote: null });
    await tick();
    expect(await screen.findByText('Open')).toBeInTheDocument();
    expect(screen.queryByText('Sensor replaced')).toBeNull();
    expect((await rows())[0]).not.toHaveTextContent(/Resolved|Note/);
    expect(fake.listed).toHaveLength(3);
  });

  it('resolved with no note says "—", never an invented one', async () => {
    open([makeReport(5, { status: 'resolved', resolvedAt: '2026-12-15T08:29:00.000Z' })]);
    const [row] = await rows();
    expect(within(row!).getByText('No note')).toBeInTheDocument();
    expect(row).toHaveTextContent('Resolved 15 Dec 2026, 12:29');
  });

  it('an asset that moved or retired keeps its report with the project it was filed under, and no dead link', async () => {
    const asset = mockAssets(PROJECT.id)[0]!;
    open([
      makeReport(5, {
        asset: { id: asset.id, name: 'Renamed in DATOMS' },
        dataFrom: '2026-12-14T20:30:00.000Z',
        dataTo: '2026-12-15T07:30:00.000Z',
      }),
    ]);
    const [row] = await rows();
    expect(row).toHaveTextContent(PROJECT.name);
    expect(row).toHaveTextContent('Renamed in DATOMS');
    // The Dubai day, not the UTC one.
    expect(row).toHaveTextContent('15 Dec 2026, 00:30 to 15 Dec 2026, 11:30');
    expect(within(row!).queryAllByRole('link')).toEqual([]);
  });

  it('never shows a person: not the resolver, not a reporter, even if an answer carried them', async () => {
    const report = {
      ...makeReport(5, { status: 'resolved', resolvedAt: '2026-12-15T08:29:00.000Z' }),
      resolvedBy: { id: PROJECT.id, displayName: 'Somebody Else' },
      reporter: { id: PROJECT.id, displayName: 'Another Person' },
    };
    open([report]);
    await rows();
    expect(document.body).not.toHaveTextContent(/Somebody Else|Another Person/);
  });

  it.each([403, 404])('a refresh answered with %i hides the reports', async (status) => {
    const { client } = open([makeReport(5, { description: 'No longer yours' })]);
    await rows();
    server.use(http.get('*/v1/data-issues/mine', () => HttpResponse.json({ status }, { status })));
    await act(() => client.refetchQueries({ queryKey: myDataIssuesKey }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('No longer yours')).toBeNull();
    expect(screen.queryByText('You have not reported any data issues.')).toBeNull();
  });
});

describe('in the whole app', () => {
  const ADMIN: PermissionKey[] = [...VIEWER, 'events.read', 'data_issue.read', 'explorer.use'];

  /** Signs in locally with these permissions, opens `path` and records every request. */
  async function openApp(path: string, permissions: PermissionKey[] | null) {
    const fake = createDataIssuesFake({ reports: [makeReport(5, { description: 'Mine' })] });
    const requests: string[] = [];
    server.use(
      ...dataIssueHandlers(fake),
      http.post('*/v1/dev/token', () =>
        HttpResponse.json({
          tokenType: 'Bearer',
          accessToken: 'test',
          expiresIn: 3600,
          user: { key: 'viewer', name: 'Demo Viewer' },
        }),
      ),
      http.get('*/v1/me', () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8000-000000000001',
          name: 'Demo Viewer',
          email: null,
          roles: [],
          permissions,
          projectScope: { all: true, projectIds: [] },
        }),
      ),
    );
    const record = ({ request }: { request: Request }) =>
      void requests.push(`${request.method} ${new URL(request.url).pathname}`);
    server.events.on('request:start', record);
    vi.stubEnv('VITE_AUTH_MODE', 'dev');
    vi.resetModules();
    const [{ createTestRouter }, { createQueryClient }, devAuth] = await Promise.all([
      import('../src/app/router'),
      import('../src/app/queryClient'),
      import('../src/auth/devAuth'),
    ]);
    if (permissions) await devAuth.signInAs('viewer');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={createTestRouter(path)} />
      </QueryClientProvider>,
    );
    return { fake, requests };
  }
  afterEach(() => server.events.removeAllListeners());

  it('My reports opens by its address with the key, and the navigation gets no item for it', async () => {
    await openApp('/data-issues/mine', VIEWER);
    expect(await texts()).toEqual(['Mine']);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).queryByRole('link', { name: /report|issue/i })).toBeNull();
    // Nothing on this page can start a report: it is not about one subject.
    expect(screen.queryByRole('button', { name: /^Report a data issue/ })).toBeNull();
  });

  it.each<[string, PermissionKey[] | null]>([
    ['without data_issue.report', without(ADMIN, 'data_issue.report')],
    ['signed out', null],
  ])('%s the address is not found, and nothing is asked', async (_name, permissions) => {
    const { requests } = await openApp('/data-issues/mine', permissions);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText('My reports')).toBeNull();
    // The person's own reports; the bell may ask for the recipients' unread count (DI-07).
    expect(requests.filter((r) => r.includes('data-issues/mine'))).toEqual([]);
  });

  it('sending a report asks for nothing but the report: no event, count, status or value changes', async () => {
    const path = `/projects/${PROJECT.id}/equipment`;
    const { fake, requests } = await openApp(path, ADMIN);
    const name = 'Tower crane TC-01';
    const opener = await screen.findByRole('button', { name: `Report a data issue: ${name}` });
    await waitFor(() => expect(requests).toContain('GET /v1/events/unread-count'));
    const row = opener.closest('tr')!;
    const before = { row: row.textContent, bell: screen.getByRole('banner').textContent };
    requests.length = 0;

    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog');
    expect(dialog).not.toHaveTextContent(/event|alarm|fault|violation|severity|priority/i);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Wrong status' } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await within(dialog).findByText(/^Sent\./);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(fake.posted).toHaveLength(1);
    expect(requests).toEqual(['POST /v1/data-issues']);
    expect({ row: row.textContent, bell: screen.getByRole('banner').textContent }).toEqual(before);
  });
});
