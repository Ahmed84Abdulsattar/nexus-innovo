import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { myDataIssuesKey } from '../src/api/queries';
import { RequirePermission } from '../src/app/RequirePermission';
import { MyReportsPage } from '../src/features/data-issues/MyReportsPage';
import { createDataIssuesFake, dataIssueHandlers, makeReport } from '../src/test/dataIssues';
import { server } from '../src/test/server';
import { renderWithDialog, setWidth, signedIn, VIEWER, without } from './data-issue-helpers';

/** DI-05: "My reports" against the MSW fake of `GET /v1/data-issues/mine` (docs/10). */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const ASSET = { id: 'a1000000-0000-4000-8000-000000000001', name: 'Generator 7' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  setWidth(1440);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pages = (
  <Routes>
    <Route element={<RequirePermission anyOf={['data_issue.report']} />}>
      <Route path="data-issues/mine" element={<MyReportsPage />} />
    </Route>
  </Routes>
);

function open(reports: Parameters<typeof createDataIssuesFake>[0] = {}, access = signedIn(VIEWER)) {
  const fake = createDataIssuesFake(reports);
  server.use(...dataIssueHandlers(fake));
  return { fake, ...renderWithDialog(pages, { path: '/data-issues/mine', access }) };
}
const rows = async () =>
  within(await screen.findByRole('list', { name: 'Your reports' })).getAllByRole('article');
const pair = (row: HTMLElement, label: string) =>
  within(row).getByText(label).nextElementSibling as HTMLElement;

describe.each([1440, 390])('at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it('shows each report as stored, newest first, with "—" for what it does not name', async () => {
    open({
      reports: [
        makeReport(120, { description: 'Older, project only', context: 'project' }),
        makeReport(30, {
          asset: ASSET,
          parameter: { key: 'fuel_lvl', displayName: 'Fuel level' },
          dataFrom: '2026-12-15T07:50:00.000Z',
          context: 'device_card',
          description: 'Line one\nLine two',
          status: 'resolved',
          resolvedAt: '2026-12-15T08:20:00.000Z',
          resolutionNote: 'Sensor replaced',
        }),
      ],
    });
    const [first, second] = await rows();
    // The status tag and the "Resolved <time>" line.
    expect(within(first!).getAllByText(/^Resolved/)).toHaveLength(2);
    expect(pair(first!, 'Asset')).toHaveTextContent('Generator 7');
    expect(pair(first!, 'Parameter')).toHaveTextContent('Fuel level');
    expect(pair(first!, 'Time of the data')).toHaveTextContent('15 Dec 2026, 11:50');
    expect(pair(first!, 'Sent from')).toHaveTextContent('Device card');
    expect(first).toHaveTextContent('Reported 15 Dec 2026, 12:00');
    expect(first).toHaveTextContent('Resolved 15 Dec 2026, 12:20');
    expect(within(first!).getByText('Sensor replaced')).toBeInTheDocument();

    expect(within(second!).getByText('Open')).toBeInTheDocument();
    for (const label of ['Asset', 'Parameter', 'Time of the data'])
      expect(pair(second!, label)).toHaveTextContent('—');
    expect(second).not.toHaveTextContent('Note');
    expect(screen.getByText(/They are not DATOMS events/)).toBeInTheDocument();
    expect(screen.getByText(/2 reports shown, newest first/)).toHaveTextContent(
      /Reports sent since 16 Sept? 2026, 12:31 \(Dubai time\)\./,
    );
  });

  it('is axe clean', async () => {
    open({ reports: [makeReport(5), makeReport(9, { status: 'resolved', resolvedAt: null })] });
    await rows();
    const result = await axe.run(document.body, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  });
});

it('renders hostile, long and right-to-left text literally, isolated and wrapped', async () => {
  const hostile = `<script>alert(1)</script> https://example.com/x ${'W'.repeat(300)}\nالوقود صفر`;
  open({
    reports: [
      makeReport(5, {
        description: hostile,
        context: 'new_place',
        parameter: { key: 'raw_key_7', displayName: null },
        status: 'resolved',
        resolvedAt: '2026-12-15T08:28:00.000Z',
        resolutionNote: '<a href="https://example.com">تم</a>',
      }),
    ],
  });
  const [row] = await rows();
  const texts = row!.querySelectorAll('[data-user-text]');
  expect(texts).toHaveLength(2);
  expect(texts[0]!.textContent).toBe(hostile);
  expect(texts[1]!.textContent).toBe('<a href="https://example.com">تم</a>');
  for (const text of texts) {
    expect(text.tagName).toBe('BDI');
    expect(text).toHaveAttribute('dir', 'auto');
    // One wrapper for the direction of each line, with nothing but text inside.
    expect(text.children).toHaveLength(1);
    expect(text.firstElementChild!.children).toHaveLength(0);
    expect(text.firstElementChild!.className).toContain('[unicode-bidi:plaintext]');
    expect(text.className).toContain('whitespace-pre-line');
    expect(text.className).toContain('[overflow-wrap:anywhere]');
    expect(text.className).toContain('overflow-hidden');
  }
  expect(within(row!).queryByRole('link')).toBeNull();
  // A context and a parameter this build has no words for are shown as stored.
  expect(pair(row!, 'Sent from')).toHaveTextContent('new_place');
  expect(pair(row!, 'Parameter')).toHaveTextContent('raw_key_7');
});

it('"Load more" follows the cursor inside the first page window, and stops at the end', async () => {
  const { fake } = open({
    reports: Array.from({ length: 70 }, (_, i) =>
      makeReport(i + 1, { description: `Report ${i}` }),
    ),
  });
  expect(await rows()).toHaveLength(50);
  expect(
    screen.getByText(/50 reports shown, newest first; more are available/),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(async () => expect(await rows()).toHaveLength(70));
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(fake.listed).toHaveLength(2);
  expect(fake.listed[0]).toEqual({});
  expect(Object.keys(fake.listed[1]!).sort()).toEqual(['cursor', 'from', 'to']);
});

it('"Load more" by keyboard keeps the focus, and the last page moves it to its first report (QA B5)', async () => {
  const { fake } = open({ reports: Array.from({ length: 120 }, (_, i) => makeReport(i + 1)) });
  await rows();
  const more = () => screen.getByRole('button', { name: 'Load more' });
  more().focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(async () => expect(await rows()).toHaveLength(100));
  expect(more()).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await waitFor(async () => expect(await rows()).toHaveLength(120));
  expect((await rows())[100]).toHaveFocus();
  expect(fake.listed).toHaveLength(3);
});

it('stays a focusable button while it loads, and asks once', async () => {
  const { fake } = open({ reports: Array.from({ length: 70 }, (_, i) => makeReport(i + 1)) });
  await rows();
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  server.use(
    http.get('*/v1/data-issues/mine', async ({ request }) => {
      await gate;
      return fake.mine(request);
    }),
  );
  screen.getByRole('button', { name: 'Load more' }).focus();
  await userEvent.keyboard('{Enter}');
  const busy = await screen.findByRole('button', { name: 'Loading more reports…' });
  expect(busy).toHaveAttribute('aria-disabled', 'true');
  expect(busy).toBeEnabled();
  expect(busy).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  // Focus the user moves meanwhile is left where it is.
  const elsewhere = screen.getByRole('region', { name: 'Reports' });
  elsewhere.focus();
  release();
  await waitFor(async () => expect(await rows()).toHaveLength(70));
  expect(elsewhere).toHaveFocus();
  expect(fake.listed).toHaveLength(2);
});

it('a report sent from a box names the box; an older one still reads "Project page" (Q152)', async () => {
  open({
    reports: [
      makeReport(1, { context: 'equipment_box' }),
      makeReport(2, { context: 'energy_box' }),
      makeReport(3, { context: 'project' }),
    ],
  });
  expect((await rows()).map((row) => pair(row, 'Sent from').textContent)).toEqual([
    'Equipment box on the project page',
    'Energy box on the project page',
    'Project page',
  ]);
});

it('keeps the rows when "Load more" fails, and the button tries again', async () => {
  const { fake } = open({ reports: Array.from({ length: 51 }, (_, i) => makeReport(i + 1)) });
  await rows();
  server.use(
    http.get('*/v1/data-issues/mine', () => HttpResponse.json({ status: 500 }, { status: 500 }), {
      once: true,
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Service problem');
  expect(await rows()).toHaveLength(50);
  await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(async () => expect(await rows()).toHaveLength(51));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(fake.listed).toHaveLength(2);
});

it('shows loading, then the empty text with the period it looked at', async () => {
  open();
  expect(screen.getByText('Loading your reports')).toBeInTheDocument();
  expect(await screen.findByText('You have not reported any data issues.')).toBeInTheDocument();
  expect(screen.getByText(/^Reports sent since 16 Sept? 2026/)).toBeInTheDocument();
});

it('shows an error with its reference and a working "Try again"', async () => {
  const fake = createDataIssuesFake({ reports: [makeReport(5)] });
  server.use(...dataIssueHandlers(fake));
  server.use(
    http.get(
      '*/v1/data-issues/mine',
      () => HttpResponse.json({ status: 500, correlationId: 'ref-9' }, { status: 500 }),
      { once: true },
    ),
  );
  renderWithDialog(pages, { path: '/data-issues/mine' });
  expect(await screen.findByText('Reference: ref-9')).toBeInTheDocument();
  expect(screen.queryByText('You have not reported any data issues.')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await rows()).toHaveLength(1);
});

it('a failed refresh keeps the reports and says so', async () => {
  const { client } = open({ reports: [makeReport(5)] });
  await rows();
  server.use(http.get('*/v1/data-issues/mine', () => HttpResponse.error()));
  await client.refetchQueries({ queryKey: myDataIssuesKey });
  expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
  expect(await rows()).toHaveLength(1);
});

describe('access', () => {
  it('is the not-found page, with no request, without data_issue.report', async () => {
    const { fake } = open(
      { reports: [makeReport(5)] },
      signedIn(without(VIEWER, 'data_issue.report')),
    );
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(fake.listed).toEqual([]);
  });

  it('drops the cached reports when the project scope changes or the permission goes', async () => {
    const { fake, client, update } = open({ reports: [makeReport(5)] }, signedIn(VIEWER, 'a,b'));
    await rows();
    fake.reports.length = 0; // project b was revoked: the API no longer lists its reports
    update({ access: signedIn(VIEWER, 'a') });
    expect(await screen.findByText('You have not reported any data issues.')).toBeInTheDocument();
    update({ access: signedIn(without(VIEWER, 'data_issue.report')) });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    await waitFor(() => expect(client.getQueryData(myDataIssuesKey)).toBeUndefined());
  });
});
