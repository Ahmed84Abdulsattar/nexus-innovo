import type { PermissionKey } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receivedDataIssuesKey } from '../src/api/queries';
import { DATA_ISSUES_TAB, NOTIFICATIONS } from '../src/app/navigation';
import { RequirePermission } from '../src/app/RequirePermission';
import { DataIssuesTab } from '../src/features/data-issues/DataIssuesTab';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import { createReceivedFake, makeReceived, receivedHandlers } from '../src/test/dataIssues';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { OTHER_USER, renderWithDialog, setWidth, signedIn, without } from './data-issue-helpers';

/** DI-06: the "Data issue reports" tab against the MSW fake of the recipients' API (DI-04, docs/10). */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const PATH = '/notifications/data-issues';
const MANAGER: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
  'data_issue.report',
  'data_issue.read',
  'data_issue.resolve',
];
const ASSET = {
  id: 'a1000000-0000-4000-8000-000000000001',
  name: 'Generator 7',
  externalId: '10442',
};
const COLLEAGUE = { id: 'f1000000-0000-4000-8000-0000000000bb', displayName: 'Sara K' };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  setWidth(1440);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  server.events.removeAllListeners();
});

/** The two tabs behind the guards of the app's own table. */
const pages = (
  <Routes>
    {NOTIFICATIONS.tabs.map((tab) => (
      <Route key={tab.to} element={<RequirePermission anyOf={[tab.permission]} />}>
        <Route
          path={tab.to}
          element={tab === DATA_ISSUES_TAB ? <DataIssuesTab /> : <NotificationsPage />}
        />
      </Route>
    ))}
  </Routes>
);

function open(
  options: Parameters<typeof createReceivedFake>[0] = {},
  { path = PATH, access = signedIn(MANAGER) } = {},
) {
  const fake = createReceivedFake(options);
  server.use(...receivedHandlers(fake), ...eventsHandlers(createEventsFake()));
  return { fake, ...renderWithDialog(pages, { path, access }) };
}

const many = (count: number) => Array.from({ length: count }, (_, i) => makeReceived(i + 1));
const rows = async () =>
  within(await screen.findByRole('list', { name: 'Data issue reports' })).getAllByRole('article');
const row = (text: string) => screen.getByText(text).closest('article')!;
const pair = (scope: HTMLElement, label: string) =>
  within(scope).getByText(label).nextElementSibling as HTMLElement;
const url = () => screen.getByTestId('where').textContent;
const tabLink = (name: string | RegExp) =>
  within(screen.getByRole('navigation', { name: 'Notification lists' })).getByRole('link', {
    name,
  });
const press = (name: string | RegExp, scope: HTMLElement = document.body) =>
  userEvent.click(within(scope).getByRole('button', { name }));
/** The page's own message line (the loading states are `status` too). */
const said = () => document.querySelector('main > p[role="status"]')?.textContent;
const axeClean = async () => {
  const result = await axe.run(document.body, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
};

describe.each([1440, 390])('at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it('shows each report as stored, newest first, with "—" for what is missing', async () => {
    open(
      {
        reports: [
          makeReceived(120, {
            description: 'Project only',
            reporter: { id: COLLEAGUE.id, displayName: null },
          }),
          makeReceived(30, {
            asset: ASSET,
            parameter: { key: 'fuel_lvl', displayName: 'Fuel level' },
            dataFrom: '2026-12-15T07:00:00.000Z',
            dataTo: '2026-12-15T07:50:00.000Z',
            context: 'explorer',
            description: 'Fuel reads zero',
            status: 'resolved',
            resolvedAt: '2026-12-15T08:20:00.000Z',
            resolvedBy: COLLEAGUE,
            resolutionNote: 'Sensor replaced',
            read: true,
          }),
        ],
      },
      { path: `${PATH}?status=all` },
    );
    const [first, second] = await rows();
    expect(first).toHaveTextContent('Reported 15 Dec 2026, 12:00');
    expect(pair(first!, 'Project')).toHaveTextContent(SAMPLE_PROJECTS[0]!.name);
    expect(pair(first!, 'Parameter')).toHaveTextContent('Fuel level');
    expect(pair(first!, 'Time of the data')).toHaveTextContent(
      '15 Dec 2026, 11:00 to 15 Dec 2026, 11:50',
    );
    expect(pair(first!, 'Reported by')).toHaveTextContent('Demo Viewer');
    expect(first).toHaveTextContent('Resolved 15 Dec 2026, 12:20 by Sara K');
    expect(within(first!).getByText('Sensor replaced')).toBeInTheDocument();
    expect(within(first!).getByText('Read')).toBeInTheDocument();
    expect(within(first!).getByRole('link', { name: 'Generator 7' })).toHaveAttribute(
      'href',
      `/assets/${ASSET.id}`,
    );

    expect(within(second!).getByText('Unread')).toBeInTheDocument();
    expect(within(second!).getByText('Open')).toBeInTheDocument();
    for (const label of ['Asset', 'Parameter', 'Time of the data', 'Reported by'])
      expect(pair(second!, label)).toHaveTextContent('—');
    expect(second).not.toHaveTextContent('Note');
    expect(
      screen.getByText(
        'Reports sent by Nexus users about data they saw. They are not DATOMS events and do not change any data.',
      ),
    ).toBeInTheDocument();
    await axeClean();
  });

  it('is axe clean with an opened report and the dialog', async () => {
    open({ reports: [makeReceived(5)] });
    await rows();
    await press('Details');
    await axeClean();
    await press('Mark resolved');
    await axeClean();
  });
});

it('shows people’s text literally, isolated and cut until opened, with no status colour', async () => {
  const hostile = `<img src=x onerror=alert(1)> https://example.com ${'W'.repeat(200)}\nالوقود صفر`;
  open(
    {
      reports: [
        makeReceived(5, {
          description: hostile,
          status: 'resolved',
          resolvedAt: '2026-12-15T08:29:00.000Z',
          resolvedBy: COLLEAGUE,
          resolutionNote: '<b>تم</b>',
        }),
      ],
    },
    { path: `${PATH}?status=all` },
  );
  const [report] = await rows();
  expect(report!.querySelector('img, b, a')).toBeNull();
  expect(report!.textContent).toContain(hostile);
  expect(report!.textContent).toContain('<b>تم</b>');
  expect(report!.querySelectorAll('.line-clamp-3')).toHaveLength(2);
  expect(report!.innerHTML).not.toMatch(/status-|state-/);
  await press('Details', report);
  expect(report!.querySelector('.line-clamp-3')).toBeNull();
});

it('gives no asset link without asset.read', async () => {
  open(
    { reports: [makeReceived(5, { asset: ASSET })] },
    { access: signedIn(without(MANAGER, 'asset.read')) },
  );
  const [report] = await rows();
  expect(within(report!).queryByRole('link')).toBeNull();
  expect(pair(report!, 'Asset')).toHaveTextContent('Generator 7');
});

describe('filters', () => {
  it('each one goes to the URL and to the API; "Clear filters" resets them', async () => {
    const { fake } = open({ reports: [makeReceived(5)] });
    await rows();
    expect(fake.listed.at(-1)).toEqual({ status: 'open' });
    const project = SAMPLE_PROJECTS[0]!;
    await screen.findByRole('option', { name: project.name });
    await userEvent.selectOptions(screen.getByLabelText('Project'), project.id);
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'Open and resolved');
    await userEvent.selectOptions(screen.getByLabelText('Reported'), 'Last 7 days');
    await waitFor(() =>
      expect(fake.listed.at(-1)).toEqual({
        status: 'all',
        projectId: project.id,
        from: '2026-12-08T08:30:00.000Z',
      }),
    );
    expect(url()).toBe(`${PATH}?project=${project.id}&status=all&range=7d`);
    await press('Clear filters');
    await waitFor(() => expect(url()).toBe(PATH));
  });

  it('custom dates are whole Dubai days', async () => {
    const { fake } = open({}, { path: `${PATH}?range=custom&from=2026-12-01&to=2026-12-02` });
    await screen.findByText('No open data issue reports');
    expect(fake.listed.at(-1)).toEqual({
      status: 'open',
      from: '2026-11-30T20:00:00.000Z',
      to: '2026-12-02T20:00:00.000Z',
    });
  });

  it.each([
    '?project=1&status=closed&range=1y&unread=yes',
    '?range=custom&from=2026-12-05&to=2026-12-01',
    '?range=custom&from=2024-01-01&to=2026-12-01',
    '?range=toString',
  ])('a malformed value is ignored: %s', async (query) => {
    const { fake } = open({}, { path: `${PATH}${query}` });
    await screen.findByText('No open data issue reports');
    expect(fake.listed).toEqual([{ status: 'open' }]);
  });

  it('"Unread only" leaves the period to the API and names its window, not a fixed number', async () => {
    const { fake } = open({
      reports: [makeReceived(5), makeReceived(60 * 24 * 40)],
      windowDays: 45,
    });
    expect(await rows()).toHaveLength(1);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    await waitFor(async () => expect(await rows()).toHaveLength(2));
    expect(fake.listed.at(-1)).toEqual({ status: 'open', unread: 'true' });
    expect(screen.getByRole('note')).toHaveTextContent('unread for 45 days after it was sent');
    expect(screen.getByRole('option', { name: 'Last 45 days' })).toBeInTheDocument();
  });
});

describe('custom dates being typed', () => {
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('a year typed digit by digit keeps the fields and the last good dates, and says why', async () => {
    const path = `${PATH}?range=custom&from=2026-12-01&to=2026-12-02`;
    const { fake } = open({}, { path });
    await screen.findByText('No open data issue reports');
    for (const year of ['0002', '0020', '0202']) {
      type('From', `${year}-11-20`);
      expect(screen.getByLabelText('From')).toHaveValue(`${year}-11-20`);
      expect(screen.getByLabelText('From')).toHaveAccessibleDescription(/not a range of at most/);
      expect(url()).toBe(path);
    }
    type('From', '2026-11-20');
    await waitFor(() => expect(url()).toBe(`${PATH}?range=custom&from=2026-11-20&to=2026-12-02`));
    expect(screen.queryByText(/not a range of at most/)).toBeNull();
    expect(fake.listed).toHaveLength(2);
  });

  it('a date and another filter changed at once both stay', async () => {
    open({}, { path: `${PATH}?range=custom&from=2026-12-01&to=2026-12-02` });
    await screen.findByText('No open data issue reports');
    act(() => {
      type('From', '2026-11-20');
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'all' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    });
    expect(url()).toBe(`${PATH}?status=all&range=custom&from=2026-11-20&to=2026-12-02&unread=1`);
  });
});

it('a report from just before the returned window is listed like any other', async () => {
  // The unread list may hold one from less than 1 ms before `window.from`; the API decides, the web filters nothing.
  const report = makeReceived(60 * 24 * 31, { description: 'At the edge' });
  open({}, { path: `${PATH}?unread=1` });
  server.use(
    http.get('*/v1/data-issues', () =>
      HttpResponse.json({
        items: [report],
        nextCursor: null,
        window: { from: '2026-11-15T08:30:00.000Z', to: '2026-12-15T08:30:00.000Z' },
      }),
    ),
  );
  expect(await rows()).toHaveLength(1);
  expect(row('At the edge')).toBeInTheDocument();
});

describe('marking read', () => {
  it('nothing is marked read by being shown, focused or scrolled past', async () => {
    const { fake } = open({ reports: many(8) });
    for (const report of await rows()) {
      report.focus();
      fireEvent.scroll(report);
      fireEvent.mouseOver(report);
    }
    fireEvent.scroll(window);
    expect(fake.marked).toEqual([]);
    expect(screen.getAllByText('Unread')).toHaveLength(8);
  });

  it('opening a report marks that one; opening it again asks nothing', async () => {
    const [a, b] = [makeReceived(1, { description: 'A' }), makeReceived(2, { description: 'B' })];
    const { fake } = open({ reports: [a, b] });
    await rows();
    await press('Details', row('A'));
    await waitFor(() => expect(within(row('A')).getByText('Read')).toBeInTheDocument());
    expect(within(row('B')).getByText('Unread')).toBeInTheDocument();
    await press('Hide details', row('A'));
    await press('Details', row('A'));
    expect(fake.marked).toEqual([{ ids: [a.id] }]);
    // The tab's count is the API's, asked again.
    await waitFor(() => expect(tabLink('Data issue reports, 1 unread')).toBeInTheDocument());
  });

  it('a report opened in the unread list stays until the filters change', async () => {
    const { fake } = open(
      { reports: [makeReceived(1, { description: 'A' }), makeReceived(2, { description: 'B' })] },
      { path: `${PATH}?unread=1` },
    );
    await rows();
    await press('Details', row('A'));
    await waitFor(() => expect(fake.listed).toHaveLength(2));
    expect(await within(row('A')).findByText(/no longer matches the filters/)).toBeInTheDocument();
    expect(within(row('A')).getByRole('button', { name: 'Hide details' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Reported'), 'Last 7 days');
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    expect(screen.queryByText('A')).toBeNull();
  });

  it('"Mark read" by keyboard leaves the focus on the report', async () => {
    open({ reports: [makeReceived(1)] });
    const [report] = await rows();
    within(report!).getByRole('button', { name: 'Mark read' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(within(report!).getByText('Read')).toBeInTheDocument());
    expect(report).toHaveFocus();
    expect(said()).toBe('Report marked read.');
  });

  it.each([
    [{ status: 409, code: 'data_busy' }, /Nexus was busy\. Nothing was marked read\./],
    [{ status: 500 }, /may or may not be marked read/],
    ['network' as const, /may or may not be marked read/],
    [{ status: 403 }, /can no longer read data issue reports/],
  ])('a failure (%o) says so and leaves the report unread', async (failure, text) => {
    const { fake } = open({ reports: [makeReceived(1)] });
    fake.failNext(failure);
    const [report] = await rows();
    await press('Details', report);
    expect(await within(report!).findByRole('alert')).toHaveTextContent(text);
    expect(within(report!).getByText('Unread')).toBeInTheDocument();
    expect(said()).toBe('');
    await press('Mark read', report);
    await waitFor(() => expect(within(report!).getByText('Read')).toBeInTheDocument());
    expect(within(report!).queryByRole('alert')).toBeNull();
  });

  it('a report the API ignored is not called read', async () => {
    const { fake } = open({ reports: [makeReceived(1)] });
    const [report] = await rows();
    fake.reports.length = 0;
    await press('Mark read', report);
    expect(await screen.findByText('No open data issue reports')).toBeInTheDocument();
    expect(said()).toBe('');
  });
});

describe('"Mark all read"', () => {
  const markAll = async () => {
    await press(
      await screen.findByRole('button', { name: 'Mark all read' }).then(() => 'Mark all read'),
    );
    return screen.findByRole('alertdialog', { name: 'Mark all read?' });
  };

  it('asks first, then calls the API until no more are left', async () => {
    const { fake } = open({ reports: many(5), markAllMax: 2 });
    await rows();
    const dialog = await markAll();
    expect(dialog).toHaveTextContent(
      'every open report of the last 30 days of all your projects as read, for you only, also any sent since this list was loaded',
    );
    expect(fake.marked).toEqual([]);
    await press('Mark all read', dialog);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fake.marked).toEqual([{ all: true }, { all: true }, { all: true }]);
    expect(said()).toBe('5 reports marked read.');
    await waitFor(() => expect(screen.queryByText('Unread')).toBeNull());
    const button = screen.getByRole('button', { name: 'Mark all read' });
    await waitFor(() => expect(button).toHaveFocus());
    expect(button).toHaveAttribute('aria-disabled', 'true');
  });

  it('with a project, only that project', async () => {
    const project = SAMPLE_PROJECTS[0]!;
    const { fake } = open({ reports: many(1) }, { path: `${PATH}?project=${project.id}` });
    await rows();
    const dialog = await markAll();
    await waitFor(() => expect(dialog).toHaveTextContent(`of ${project.name} as read`));
    await press('Mark all read', dialog);
    await waitFor(() => expect(fake.marked).toEqual([{ all: true, projectId: project.id }]));
  });

  it('stops half-way: the dialog stays and says how many were marked', async () => {
    const { fake } = open({ reports: many(5), markAllMax: 2 });
    let calls = 0;
    server.use(
      http.post('*/v1/data-issues/read', ({ request }) =>
        (calls += 1) === 1 ? fake.markRead(request) : HttpResponse.json({}, { status: 500 }),
      ),
    );
    await rows();
    const dialog = await markAll();
    await press('Mark all read', dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '2 reports were marked read. Nexus did not confirm the rest.',
    );
    expect(said()).toBe('');
  });

  it.each(['status=all', 'range=7d', 'status=resolved'])(
    'a view that does not hold every unread report (%s) marks the loaded ones only',
    async (query) => {
      const report = makeReceived(1, query === 'status=resolved' ? { status: 'resolved' } : {});
      const { fake } = open({ reports: [report] }, { path: `${PATH}?${query}` });
      await rows();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Mark these read' })).not.toHaveAttribute(
          'aria-disabled',
        ),
      );
      await press('Mark these read');
      const dialog = screen.getByRole('alertdialog', { name: 'Mark these read?' });
      expect(dialog).toHaveTextContent('the 1 unread report loaded in this list');
      await press('Mark these read', dialog);
      await waitFor(() => expect(fake.marked).toEqual([{ ids: [report.id] }]));
    },
  );

  it('an unread window longer than the list makes it "Mark these read"', async () => {
    open({ reports: many(1), windowDays: 60 });
    await rows();
    expect(await screen.findByRole('button', { name: 'Mark these read' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    expect(await screen.findByRole('button', { name: 'Mark all read' })).toBeInTheDocument();
  });
});

describe('resolve and reopen', () => {
  const resolveDialog = () => screen.getByRole('dialog', { name: 'Mark resolved' });
  const note = () => screen.getByRole('textbox', { name: 'Note (optional)' });

  it('resolves with a note, shows the answer, and gives the focus back', async () => {
    const report = makeReceived(5, { description: 'Broken' });
    const { fake } = open({ reports: [report] });
    await rows();
    await press('Mark resolved');
    expect(note()).toHaveFocus();
    await userEvent.type(note(), '  Sensor replaced  ');
    await press('Mark resolved', resolveDialog());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.patched).toEqual([
      { id: report.id, body: { status: 'resolved', note: 'Sensor replaced' } },
    ]);
    // The open list no longer holds it, but it stays in place as the API answered.
    await waitFor(() => expect(fake.listed.length).toBeGreaterThan(1));
    expect(row('Broken')).toHaveTextContent(/Resolved 15 Dec 2026, 12:30 by Demo .*\(you\)/);
    expect(row('Broken')).toHaveTextContent('Sensor replaced');
    expect(said()).toBe('The report is resolved.');
    expect(within(row('Broken')).getByRole('button', { name: 'Reopen' })).toHaveFocus();
  });

  it('resolves without a note, once for a double press', async () => {
    const { fake } = open({ reports: [makeReceived(5)] });
    await rows();
    await press('Mark resolved');
    await userEvent.type(note(), '   ');
    const confirm = within(resolveDialog()).getByRole('button', { name: 'Mark resolved' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.patched.map((p) => p.body)).toEqual([{ status: 'resolved' }]);
  });

  it('someone else was first: shows their resolution, and that this note was not saved', async () => {
    const report = makeReceived(5);
    const { fake } = open({ reports: [report] });
    await rows();
    await press('Mark resolved');
    await userEvent.type(note(), 'My long note');
    fake.reports[0] = {
      ...report,
      status: 'resolved',
      resolvedAt: '2026-12-15T08:29:00.000Z',
      resolvedBy: COLLEAGUE,
      resolutionNote: 'Their note',
    };
    await press('Mark resolved', resolveDialog());
    const answer = await screen.findByRole('dialog', { name: 'Already resolved' });
    expect(answer).toHaveTextContent('Your note was not saved.');
    expect(answer).toHaveTextContent('Resolved 15 Dec 2026, 12:29 by Sara K');
    expect(within(answer).getByText('Their note')).toBeInTheDocument();
    expect(within(answer).getByText('My long note')).toBeInTheDocument();
    expect(answer).not.toHaveTextContent('(you)');
    await axeClean();
    await press('Close', answer);
    expect((await rows())[0]).toHaveTextContent('by Sara K');
  });

  it.each([
    [{ status: 409, code: 'data_busy' }, /Nexus was busy\. Nothing was changed\. Try again\./],
    [{ status: 500 }, /may or may not have been stored/],
    ['network' as const, /may or may not have been stored/],
    [{ status: 404 }, /This report is no longer available to you\. Nothing was changed\./],
    [{ status: 403 }, /You can no longer resolve data issue reports/],
    [{ status: 401 }, /Your sign-in has ended/],
    [{ status: 422, errors: [{ path: 'note', message: 'Bad note.' }] }, /Correct the note/],
  ])('%o keeps the typed note, also after closing', async (failure, text) => {
    const { fake } = open({ reports: [makeReceived(5)] });
    fake.failNext(failure);
    await rows();
    await press('Mark resolved');
    await userEvent.type(note(), 'Typed note');
    await press('Mark resolved', resolveDialog());
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map((a) => a.textContent).join(' ')).toMatch(text);
    expect(note()).toHaveValue('Typed note');
    expect(said()).toBe('');
    await userEvent.keyboard('{Escape}');
    await press('Mark resolved');
    expect(note()).toHaveValue('Typed note');
    await press('Mark resolved', resolveDialog());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.reports[0]).toMatchObject({ status: 'resolved', resolutionNote: 'Typed note' });
  });

  it('stored but not confirmed: "try again" is this person’s own resolution', async () => {
    const { fake } = open({ reports: [makeReceived(5)] });
    server.use(
      http.patch(
        '*/v1/data-issues/:id',
        async ({ request, params }) => {
          await fake.patch(request, String(params['id']));
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    await rows();
    await press('Mark resolved');
    await userEvent.type(note(), 'Once');
    await press('Mark resolved', resolveDialog());
    expect(await screen.findByRole('alert')).toHaveTextContent('may or may not');
    await press('Mark resolved', resolveDialog());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(said()).toBe('The report is resolved.');
  });

  it('the typed note is not offered to the next person', async () => {
    const { update } = open({ reports: [makeReceived(5)] });
    await rows();
    await press('Mark resolved');
    await userEvent.type(note(), 'Half a note');
    update({ access: signedIn(MANAGER, 'all', OTHER_USER) });
    expect(screen.queryByRole('dialog')).toBeNull();
    await rows();
    await press('Mark resolved');
    expect(note()).toHaveValue('');
  });

  it('reopens after a confirmation; the report stays read (Q122)', async () => {
    const report = makeReceived(5, {
      description: 'Again',
      status: 'resolved',
      resolvedAt: '2026-12-15T08:29:00.000Z',
      resolvedBy: COLLEAGUE,
      resolutionNote: 'Their note',
      read: true,
    });
    const { fake } = open({ reports: [report] }, { path: `${PATH}?status=resolved` });
    await rows();
    fake.failNext({ status: 409, code: 'data_busy' });
    await press('Reopen');
    const dialog = screen.getByRole('alertdialog', { name: 'Reopen this report?' });
    expect(dialog).toHaveTextContent('Their note');
    await press('Reopen', dialog);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Nothing was changed');
    await press('Reopen', dialog);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(fake.patched.at(-1)).toEqual({ id: report.id, body: { status: 'open' } });
    expect(within(row('Again')).getByText('Open')).toBeInTheDocument();
    expect(within(row('Again')).getByText('Read')).toBeInTheDocument();
    expect(row('Again')).not.toHaveTextContent('Their note');
    expect(within(row('Again')).getByRole('button', { name: 'Mark resolved' })).toHaveFocus();
  });
});

describe('access', () => {
  const asked = () => {
    const seen: string[] = [];
    server.events.on('request:start', ({ request }) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith('/v1/data-issues')) seen.push(pathname);
    });
    return seen;
  };

  it('resolving needs both keys (Q118): without resolve there is no button', async () => {
    open(
      { reports: [makeReceived(5)] },
      { access: signedIn(without(MANAGER, 'data_issue.resolve')) },
    );
    await rows();
    expect(screen.getByRole('button', { name: 'Mark read' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark resolved' })).toBeNull();
  });

  it('without data_issue.read, resolve alone included, there is no page and no request', async () => {
    const seen = asked();
    open({ reports: [makeReceived(5)] }, { access: signedIn(without(MANAGER, 'data_issue.read')) });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(seen).toEqual([]);
  });

  it('the events page of a user without it has the events tab only, and asks nothing', async () => {
    const seen = asked();
    open({}, { path: '/notifications', access: signedIn(without(MANAGER, 'data_issue.read')) });
    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    expect(tabLink('DATOMS events')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: /^Data issue reports/ })).toBeNull();
    expect(seen).toEqual([]);
  });

  it('with data_issue.read only there is no events tab, and /notifications is not found', async () => {
    const only = signedIn(without(MANAGER, 'events.read'));
    const { unmount } = open({}, { access: only });
    await screen.findByText('No open data issue reports');
    expect(screen.queryByRole('link', { name: 'DATOMS events' })).toBeNull();
    unmount();
    open({}, { path: '/notifications', access: only });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('the rows and their cache go with the permission', async () => {
    const { client, update } = open({ reports: [makeReceived(5, { description: 'Secret' })] });
    await rows();
    update({ access: signedIn(without(MANAGER, 'data_issue.read')) });
    expect(screen.queryByText('Secret')).toBeNull();
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: receivedDataIssuesKey })).toEqual([]),
    );
  });

  it.each([
    ['another project scope', signedIn(MANAGER, 'p1')],
    ['another person with the same scope', signedIn(MANAGER, 'p1,p2', OTHER_USER)],
  ])('%s never sees the rows of before, changed ones included', async (_name, next) => {
    const { fake, update } = open(
      { reports: [makeReceived(5, { description: 'Secret' })] },
      { path: `${PATH}?unread=1`, access: signedIn(MANAGER, 'p1,p2') },
    );
    await rows();
    await press('Details');
    await screen.findByText(/no longer matches the filters/);
    fake.reports.length = 0;
    update({ access: next });
    // At once, before the API has answered.
    expect(screen.queryByText('Secret')).toBeNull();
    expect(await screen.findByText('No unread data issue reports')).toBeInTheDocument();
  });
});

describe('the tabs', () => {
  it('a capped count shows as more than 99', async () => {
    open({ reports: many(130) });
    expect(
      await screen.findByRole('link', { name: 'Data issue reports, more than 99 unread' }),
    ).toHaveTextContent('99+');
  });

  it('a count that is not loaded or failed is never 0', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    open({ reports: [makeReceived(1)] }, { path: `${PATH}?unread=1` });
    server.use(
      http.get('*/v1/data-issues/unread-count', async () => {
        await gate;
        return HttpResponse.json({}, { status: 503 });
      }),
    );
    expect(tabLink('Data issue reports')).toHaveTextContent(/^Data issue reports$/);
    release();
    expect(
      await screen.findByRole('link', { name: 'Data issue reports, unread count not available' }),
    ).toHaveTextContent('—');
    // Without the API's answer, nothing is said about how long a report stays unread.
    await rows();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByText(/Reports sent since/)).toBeNull();
  });

  it('switching by keyboard keeps the focus on the tab', async () => {
    open({ reports: [makeReceived(1)] });
    await rows();
    tabLink('DATOMS events').focus();
    await userEvent.keyboard('{Enter}');
    expect(url()).toBe('/notifications');
    expect(tabLink('DATOMS events')).toHaveFocus();
    tabLink(/^Data issue reports/).focus();
    await userEvent.keyboard('{Enter}');
    expect(url()).toBe(PATH);
    expect(tabLink(/^Data issue reports/)).toHaveFocus();
  });
});

describe('a row that was changed here and left the list', () => {
  const [ONE, TWO] = SAMPLE_PROJECTS.map(({ id, name }) => ({ id, name }));
  /** Counts the reads of the project list; `gone` is the project taken away, `fails` breaks the read. */
  const projectReads = () => {
    const state = { count: 0, gone: '', fails: false };
    server.use(
      http.get('*/v1/projects', () => {
        state.count += 1;
        if (state.fails) return HttpResponse.json({ status: 500 }, { status: 500 });
        return HttpResponse.json({
          items: SAMPLE_PROJECTS.filter((p) => p.id !== state.gone),
          nextCursor: null,
        });
      }),
    );
    return state;
  };
  const readBoth = async (
    path: string,
    reports = [
      makeReceived(1, { description: 'First', project: ONE! }),
      makeReceived(2, { description: 'Second', project: ONE! }),
      makeReceived(3, { description: 'Other', project: TWO! }),
    ],
  ) => {
    const projects = projectReads();
    const opened = open({ reports }, { path });
    await rows();
    for (const text of ['First', 'Second']) {
      await press('Mark read', row(text));
      await within(row(text)).findByText(/no longer matches the filters/);
    }
    const refresh = async () => {
      vi.setSystemTime(Date.now() + 60_000);
      await act(() => opened.client.refetchQueries({ queryKey: receivedDataIssuesKey }));
      await act(() => new Promise((done) => setTimeout(done, 50)));
    };
    return { ...opened, projects, refresh };
  };
  const shown = () => ['First', 'Second'].filter((text) => screen.queryByText(text) !== null);

  it('stays while only "Unread only" explains it; one read of the projects per refresh for all such rows', async () => {
    const { projects, refresh } = await readBoth(`${PATH}?unread=1`);
    await refresh();
    const before = projects.count;
    await refresh();
    expect(shown()).toEqual(['First', 'Second']);
    expect(projects.count).toBe(before + 1);
  });

  it('goes with the next refresh when its project was taken away', async () => {
    const { fake, projects, refresh } = await readBoth(`${PATH}?unread=1`);
    projects.gone = ONE!.id;
    fake.reports.splice(0, 2);
    await refresh();
    expect(shown()).toEqual([]);
    expect(screen.getByText('Other')).toBeInTheDocument();
  });

  it('goes when the projects cannot be read: the page cannot tell', async () => {
    const { projects, refresh } = await readBoth(`${PATH}?unread=1`);
    projects.fails = true;
    await refresh();
    expect(shown()).toEqual([]);
  });

  it('in a list of its one project the list itself is the proof: the projects are not read again', async () => {
    const { projects, refresh } = await readBoth(`${PATH}?unread=1&project=${ONE!.id}`);
    await refresh();
    expect(shown()).toEqual(['First', 'Second']);
    expect(projects.count).toBe(1);
  });
});

describe('states', () => {
  it('"Mark all read" is off when the only unread report is older than the unread window', async () => {
    open(
      { reports: [makeReceived(40 * 24 * 60, { description: 'Old' })] },
      { path: `${PATH}?range=90d` },
    );
    expect(within((await rows())[0]!).getByText('Unread')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('"Load more" follows the cursor and moves the focus to the first new report', async () => {
    const { fake } = open({ reports: many(60) });
    expect(await rows()).toHaveLength(50);
    expect(
      screen.getByText(/50 reports shown, newest first; more are available/),
    ).toBeInTheDocument();
    screen.getByRole('button', { name: 'Load more' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(async () => expect(await rows()).toHaveLength(60));
    expect((await rows())[50]).toHaveFocus();
    expect(Object.keys(fake.listed.at(-1)!).sort()).toEqual(['cursor', 'from', 'status', 'to']);
  });

  it('empty: says what is empty, and "Show all" looks at resolved ones too', async () => {
    open({ reports: [makeReceived(1, { status: 'resolved', description: 'Done' })] });
    expect(await screen.findByText('No open data issue reports')).toBeInTheDocument();
    await press('Show all');
    expect(await screen.findByText('Done')).toBeInTheDocument();
    expect(url()).toBe(`${PATH}?status=all`);
  });

  it('a project the API does not know is not found', async () => {
    open({}, { path: `${PATH}?project=00000000-0000-4000-8000-0000000000ff` });
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
  });

  it('a failed refresh keeps the rows and says so; a 403 hides them', async () => {
    const { client } = open({ reports: [makeReceived(1, { description: 'Kept' })] });
    const fail = (status: number) =>
      server.use(http.get('*/v1/data-issues', () => HttpResponse.json({ status }, { status })));
    await rows();
    fail(500);
    await act(() => client.refetchQueries({ queryKey: receivedDataIssuesKey }));
    expect(await screen.findByText(/Could not refresh/)).toBeInTheDocument();
    expect(screen.getByText('Kept')).toBeInTheDocument();
    fail(403);
    await act(() => client.refetchQueries({ queryKey: receivedDataIssuesKey }));
    await waitFor(() => expect(screen.queryByText('Kept')).toBeNull());
  });
});
