import {
  createDataIssueBodySchema,
  DATA_ISSUE_DATA_RANGE_MAX_DAYS,
  DATA_ISSUE_TEXT_MAX_CHARS,
  DATA_ISSUE_TEXT_MAX_LINES,
  DATA_ISSUE_TEXT_RAW_FACTOR,
} from '@nexus/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportDataIssueButton, type ReportTarget } from '../src/features/data-issues';
import { waitText } from '../src/features/data-issues/errors';
import {
  createDataIssuesFake,
  dataIssueHandlers,
  type DataIssuesFake,
  type FakeProblem,
} from '../src/test/dataIssues';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import {
  renderWithDialog,
  setWidth,
  SIGNED_OUT,
  signedIn,
  VIEWER,
  without,
} from './data-issue-helpers';

/** DI-05: the report dialog against the MSW fake of `POST /v1/data-issues` (docs/10). */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const PROJECT = SAMPLE_PROJECTS[0]!;
const ASSET = mockAssets(PROJECT.id)[0]!;
const READ_AT = '2026-12-15T08:10:00.000Z'; // 12:10 in Dubai

const TARGET: ReportTarget = {
  context: 'device_card',
  project: { id: PROJECT.id, name: PROJECT.name },
  asset: { id: ASSET.id, name: ASSET.name },
  parameter: { key: 'fuel_lvl', displayName: 'Fuel level' },
  dataFrom: READ_AT,
  shown: { value: 0, unit: '%', displayFormat: null, at: READ_AT },
};

let fake: DataIssuesFake;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fake = createDataIssuesFake();
  server.use(...dataIssueHandlers(fake));
});
afterEach(async () => {
  // Radix gives focus back in a timeout after the dialog unmounts; it must not land in the next test.
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.useRealTimers();
});

const page = (target: ReportTarget = TARGET) => (
  <main>
    <ReportDataIssueButton target={target} about="Fuel level" />
    <button type="button">Other</button>
  </main>
);
const opener = () => screen.getByRole('button', { name: 'Report a data issue: Fuel level' });
const dialog = () => screen.getByRole('dialog', { name: 'Report a data issue' });
const box = () => within(dialog()).getByRole('textbox', { name: 'Description' });
const send = () => within(dialog()).getByRole('button', { name: /^(Send|Try again)$/ });
const count = () => dialog().querySelector('[data-count]')!.textContent;

async function openDialog(target?: ReportTarget, access = signedIn(VIEWER)) {
  const user = userEvent.setup();
  const view = renderWithDialog(page(target), { access });
  await user.click(opener());
  return { user, ...view };
}
/** Types at once (userEvent.type is slow for long or hostile text). */
const fill = (text: string) => fireEvent.change(box(), { target: { value: text } });

async function axeClean() {
  const result = await axe.run(document.body, {
    // jsdom has no layout: contrast is checked by test/tokens-contrast and the e2e spec.
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
}

async function failWith(failure: FakeProblem | 'network', target?: ReportTarget) {
  fake.failNext(failure);
  const view = await openDialog(target);
  fill('Fuel reads 0 but the tank is full');
  await view.user.click(send());
  const alert = await within(dialog()).findByRole('alert');
  // The rule for every error: the typed text stays.
  expect(box()).toHaveValue('Fuel reads 0 but the tank is full');
  expect(within(dialog()).getByText('Your text is kept.')).toBeInTheDocument();
  return { ...view, alert };
}

describe('the button', () => {
  it.each([
    ['without data_issue.report', signedIn(without(VIEWER, 'data_issue.report'))],
    ['with data_issue.read only', signedIn(['project.read', 'data_issue.read'])],
    ['signed out', SIGNED_OUT],
  ])('is not there %s', (_name, access) => {
    renderWithDialog(page(), { access });
    expect(screen.queryByRole('button', { name: /Report a data issue/ })).toBeNull();
  });

  it('closes the dialog when the permission goes', async () => {
    const { update } = await openDialog();
    expect(dialog()).toBeInTheDocument();
    update({ access: signedIn(without(VIEWER, 'data_issue.report')) });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('what will be sent', () => {
  it('names project, asset, parameter and Dubai time, and shows the value as the page does, not sent', async () => {
    const { user } = await openDialog();
    const sent = within(dialog()).getByRole('region', { name: 'What will be sent' });
    for (const text of [PROJECT.name, ASSET.name, 'Fuel level', 'Device card'])
      expect(within(sent).getByText(text)).toBeInTheDocument();
    expect(within(sent).getByText('15 Dec 2026, 12:10')).toHaveAttribute('datetime', READ_AT);
    expect(within(sent).queryByText('0 %')).toBeNull();
    // A reported 0 stays 0.
    expect(dialog().querySelector('[data-shown-value]')).toHaveTextContent(
      'Value on the page: 0 %, 15 Dec 2026, 12:10. For your reference; the value is not sent.',
    );
    expect(
      within(dialog()).getByText(
        /Do not include personal information\. Nexus does not change DATOMS/,
      ),
    ).toBeInTheDocument();

    fill('Tank is full');
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted).toEqual([
      {
        projectId: PROJECT.id,
        assetId: ASSET.id,
        parameterKey: 'fuel_lvl',
        dataFrom: READ_AT,
        context: 'device_card',
        description: 'Tank is full',
      },
    ]);
  });

  it('shows "—" for what is missing, sends none of it, and never a guess', async () => {
    const { user } = await openDialog({
      context: 'project',
      project: { id: PROJECT.id, name: null },
    });
    const sent = within(dialog()).getByRole('region', { name: 'What will be sent' });
    expect(within(sent).getAllByText('—')).toHaveLength(4);
    expect(dialog().querySelector('[data-shown-value]')).toBeNull();
    fill('Counts look wrong');
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted).toEqual([
      { projectId: PROJECT.id, context: 'project', description: 'Counts look wrong' },
    ]);
  });

  it('says "Name not known" for an asset that is sent without a name, never that there is none', async () => {
    const { user } = await openDialog({ ...TARGET, asset: { id: ASSET.id, name: null } });
    const asset = within(dialog()).getByText('Asset').nextElementSibling;
    expect(asset).toHaveTextContent(/^— ?Name not known$/);
    fill('No name');
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted[0]).toMatchObject({ assetId: ASSET.id });
  });

  it('keeps sending a time it said it sends, also when the clock would refuse it later', async () => {
    const dataFrom = new Date(
      NOW.getTime() - DATA_ISSUE_DATA_RANGE_MAX_DAYS * 86_400_000,
    ).toISOString();
    const { user } = await openDialog({
      ...TARGET,
      shown: undefined,
      dataFrom,
      dataTo: NOW.toISOString(),
    });
    const sent = within(dialog()).getByRole('region', { name: 'What will be sent' });
    const said = sent.textContent;
    vi.setSystemTime(NOW.getTime() + 86_400_000);
    fill('Open since yesterday');
    expect(sent.textContent).toBe(said);
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted[0]).toMatchObject({ dataFrom, dataTo: NOW.toISOString() });
  });

  it('shows the raw key when the parameter has no name', async () => {
    await openDialog({ ...TARGET, parameter: { key: 'raw_key_7', displayName: null } });
    expect(within(dialog()).getByText('raw_key_7')).toBeInTheDocument();
  });

  it.each([
    [
      'a range longer than a report may name',
      new Date(NOW.getTime() - (DATA_ISSUE_DATA_RANGE_MAX_DAYS + 1) * 86_400_000).toISOString(),
      NOW.toISOString(),
    ],
    ['a range that ends in the future', READ_AT, '2026-12-16T08:00:00.000Z'],
    ['a reading from the future', '2026-12-16T08:00:00.000Z', undefined],
  ])('leaves %s out and says so before the user types', async (_name, dataFrom, dataTo) => {
    const { user } = await openDialog({ ...TARGET, shown: undefined, dataFrom, dataTo });
    expect(within(dialog()).getByText(/The time on the page is not sent/)).toHaveTextContent(
      `a range of at most ${DATA_ISSUE_DATA_RANGE_MAX_DAYS} days`,
    );
    fill('Strange');
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted[0]).not.toHaveProperty('dataFrom');
    expect(fake.posted[0]).not.toHaveProperty('dataTo');
  });
});

describe('the description', () => {
  it('counts the characters as the API stores them (NFC, cleaned, code points)', async () => {
    await openDialog();
    expect(count()).toBe('0 of 1,000 characters');
    fill('  ab‮c\u{1F600}  ');
    expect(count()).toBe('4 of 1,000 characters');
    // 400 x U+FB2C is 1,200 code points after NFC (DI-02 QA note).
    fill('שּׁ'.repeat(400));
    expect(count()).toBe('1,200 of 1,000 characters');
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(
      `Must be at most ${DATA_ISSUE_TEXT_MAX_CHARS} characters.`,
    );
  });

  it('accepts the longest text and refuses one character or line more, with no request', async () => {
    const { user } = await openDialog();
    fill('x'.repeat(DATA_ISSUE_TEXT_MAX_CHARS));
    expect(within(dialog()).queryByRole('alert')).toBeNull();
    for (const bad of [
      'x'.repeat(DATA_ISSUE_TEXT_MAX_CHARS + 1),
      'x'.repeat(DATA_ISSUE_TEXT_RAW_FACTOR * DATA_ISSUE_TEXT_MAX_CHARS + 1),
      Array.from({ length: DATA_ISSUE_TEXT_MAX_LINES + 1 }, () => 'x').join('\n'),
    ]) {
      fill(bad);
      await user.click(send());
      expect(box()).toHaveAttribute('aria-invalid', 'true');
      expect(box()).toHaveFocus();
      expect(box()).toHaveValue(bad);
    }
    expect(fake.posted).toEqual([]);
  });

  it.each(['', '   \n ', '​‮'])(
    'refuses the empty text %j only once Send is pressed',
    async (text) => {
      const { user } = await openDialog();
      fill(text);
      expect(within(dialog()).queryByRole('alert')).toBeNull();
      await user.click(send());
      expect(within(dialog()).getByRole('alert')).toHaveTextContent('Must not be empty.');
      expect(box()).toHaveFocus();
      expect(fake.posted).toEqual([]);
    },
  );

  it('sends hostile text cleaned, as plain text, and keeps the line breaks', async () => {
    const { user } = await openDialog();
    fill('<img src=x onerror=alert(1)>\n‮evil‬ https://example.com');
    expect(dialog().querySelector('img')).toBeNull();
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect((fake.posted[0] as { description: string }).description).toBe(
      '<img src=x onerror=alert(1)>\nevil https://example.com',
    );
    expect(createDataIssueBodySchema.safeParse(fake.posted[0]).success).toBe(true);
  });
});

describe('sending', () => {
  it('stores one report for a double click, and is read-only while sending', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/v1/data-issues', async ({ request }) => {
        await gate;
        return fake.create(request);
      }),
    );
    await openDialog();
    fill('Twice');
    const button = send();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveTextContent('Sending…'));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(box()).toHaveAttribute('readonly');
    fireEvent.click(button);
    release();
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted).toHaveLength(1);
  });

  it('201: says sent, moves focus there and links to My reports', async () => {
    const { user } = await openDialog();
    fill('New');
    await user.click(send());
    const message = await within(dialog()).findByText(/^Sent\. You can follow it in/);
    expect(message).toHaveFocus();
    await user.click(within(dialog()).getByRole('link', { name: 'My reports' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/data-issues/mine');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('200: the same report again within a minute is the stored one, so it is a success too', async () => {
    const { user } = await openDialog();
    for (let i = 0; i < 2; i += 1) {
      if (i > 0) await user.click(opener());
      // Sent text is no longer a draft.
      expect(box()).toHaveValue('');
      fill('Same');
      await user.click(send());
      await within(dialog()).findByText(/^Sent\./);
      await user.click(within(dialog()).getByRole('button', { name: 'Close' }));
    }
    expect(fake.posted).toHaveLength(2);
    expect(fake.reports).toHaveLength(1);
  });
});

describe('refusals', () => {
  it('404 says one thing for project and asset, and that nothing was sent', async () => {
    const { alert } = await failWith({ status: 404 }, { ...TARGET, dataFrom: undefined });
    expect(alert).toHaveTextContent(
      'This project or asset is no longer available to you. Nothing was sent.',
    );
    expect(alert).toHaveTextContent('Reference: mock-correlation-id');
  });

  it('404 with a time also names the other reason the API has (Q110)', async () => {
    const { alert } = await failWith({ status: 404 });
    expect(alert).toHaveTextContent(
      'or the time is from before the asset joined this project. Nothing was sent.',
    );
  });

  it('409 data_busy: nothing stored, and "Try again" sends the same text', async () => {
    const { alert, user } = await failWith({ status: 409, code: 'data_busy' });
    expect(alert).toHaveTextContent('Nexus was busy and nothing was stored. Try again.');
    expect(send()).toHaveTextContent('Try again');
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted).toHaveLength(2);
    expect(fake.posted[1]).toEqual(fake.posted[0]);
  });

  it('422 on the description shows at the box, with focus there, until the text changes', async () => {
    fake.failNext({
      status: 422,
      errors: [{ path: 'description', message: 'Must be at most 20 lines.' }],
    });
    const { user } = await openDialog();
    fill('Hello');
    await user.click(send());
    await waitFor(() => expect(box()).toHaveAttribute('aria-invalid', 'true'));
    expect(box()).toHaveAccessibleDescription(/Must be at most 20 lines\./);
    await waitFor(() => expect(box()).toHaveFocus());
    expect(box()).toHaveValue('Hello');
    fill('Hello again');
    expect(box()).not.toHaveAttribute('aria-invalid');
    expect(within(dialog()).queryByRole('alert')).toBeNull();
  });

  it('422 on the parameter and an unknown field are named in words', async () => {
    const { alert } = await failWith({
      status: 422,
      errors: [
        { path: 'parameterKey', message: 'Parameter not available for this asset.' },
        { path: 'constructor', message: 'Odd.' },
      ],
    });
    expect(alert).toHaveTextContent(
      'Nothing was stored. Parameter: Parameter not available for this asset. Odd.',
    );
  });

  it('429 data_issue_rate_limited gives the Retry-After wait in minutes', async () => {
    const { alert } = await failWith({
      status: 429,
      code: 'data_issue_rate_limited',
      retryAfter: 601,
    });
    expect(alert).toHaveTextContent(
      'You have sent many reports recently. Try again in 11 minutes. Nothing was stored.',
    );
  });

  it('429 from the flood guard (no code) does not blame the number of reports', async () => {
    const { alert } = await failWith({ status: 429, retryAfter: 5 });
    expect(alert).toHaveTextContent('too many requests from you. Try again in 1 minute.');
    expect(alert).not.toHaveTextContent('many reports');
  });

  it('429 without Retry-After gives no made-up time', async () => {
    const { alert } = await failWith({ status: 429, code: 'data_issue_rate_limited' });
    expect(alert).toHaveTextContent('Try again later.');
  });

  it.each<[string, FakeProblem | 'network']>([
    ['no answer', 'network'],
    ['a 500', { status: 500 }],
    ['a 503', { status: 503 }],
  ])('%s: says it may or may not be stored, and offers to try again', async (_name, failure) => {
    const { alert } = await failWith(failure);
    expect(alert).toHaveTextContent('it may or may not have been stored');
    expect(alert).not.toHaveTextContent(/Nothing was (sent|stored)/);
    expect(send()).toHaveTextContent('Try again');
  });

  it.each([
    [401, 'Your sign-in has ended. Nothing was sent.'],
    [403, 'You can no longer send data issue reports. Nothing was sent.'],
  ])('%i is said plainly', async (status, text) => {
    const { alert } = await failWith({ status });
    expect(alert).toHaveTextContent(text);
  });

  it('rounds the wait up, and gives hours for a long one', () => {
    expect([0, 60, 61, 3600, 3660, 86_400].map(waitText)).toEqual([
      'in 1 minute',
      'in 1 minute',
      'in 2 minutes',
      'in 1 h',
      'in 1 h 1 min',
      'in 24 h',
    ]);
  });
});

describe.each([1440, 390])('a 404 to a report with a time (Q141), at %i px', (width) => {
  beforeEach(() => setWidth(width));
  afterEach(() => vi.unstubAllGlobals());
  const TEXT = 'Fuel reads 0 but the tank is full';
  const withoutTime = () =>
    within(dialog()).queryByRole('button', { name: 'Send without the time' });
  const NO_TIME = {
    projectId: PROJECT.id,
    assetId: ASSET.id,
    parameterKey: 'fuel_lvl',
    context: 'device_card',
    description: TEXT,
  };

  it('offers the same report without the time, says what changes, and sends exactly that', async () => {
    const { user } = await failWith({ status: 404 });
    expect(withoutTime()).toHaveAccessibleDescription(
      'You can send the same report without the time, 15 Dec 2026, 12:10. Nothing else changes.',
    );
    await user.click(withoutTime()!);
    const message = await within(dialog()).findByText(/^Sent without the time\./);
    expect(message).toHaveFocus();
    expect(fake.posted).toEqual([{ ...NO_TIME, dataFrom: READ_AT }, NO_TIME]);
    expect(fake.reports).toHaveLength(1);
    expect(fake.reports[0]).toMatchObject({ dataFrom: null, dataTo: null, description: TEXT });
  });

  it('leaves out both ends of a range', async () => {
    const dataTo = '2026-12-15T08:20:00.000Z';
    const { user } = await failWith({ status: 404 }, { ...TARGET, shown: undefined, dataTo });
    expect(withoutTime()).toHaveAccessibleDescription(/15 Dec 2026, 12:10 to 15 Dec 2026, 12:20/);
    await user.click(withoutTime()!);
    await within(dialog()).findByText(/^Sent without the time\./);
    expect(fake.posted).toEqual([{ ...NO_TIME, dataFrom: READ_AT, dataTo }, NO_TIME]);
  });

  it('works by keyboard, and a second 404 is the plain message with no such button', async () => {
    const { user } = await failWith({ status: 404 });
    fake.failNext({ status: 404 });
    withoutTime()!.focus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(within(dialog()).getByRole('alert')).toHaveTextContent(
        'This project or asset is no longer available to you. Nothing was sent.',
      ),
    );
    expect(within(dialog()).getByRole('alert')).not.toHaveTextContent('joined');
    expect(withoutTime()).toBeNull();
    // The pressed button is gone; the keyboard is on Send, and the text and the choice are kept.
    expect(send()).toHaveFocus();
    expect(box()).toHaveValue(TEXT);
    const sent = within(dialog()).getByRole('region', { name: 'What will be sent' });
    expect(sent).toHaveTextContent(
      'You chose to send the report without the time, 15 Dec 2026, 12:10.',
    );
    await user.keyboard('{Enter}');
    await within(dialog()).findByText(/^Sent without the time\./);
    expect(fake.posted.slice(1)).toEqual([NO_TIME, NO_TIME]);
  });

  it('sends once for a double press, with either button, and is read-only meanwhile', async () => {
    await failWith({ status: 404 });
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/v1/data-issues', async ({ request }) => {
        await gate;
        return fake.create(request);
      }),
    );
    const button = withoutTime()!;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(within(dialog()).getByText('Sending…').closest('button')).toHaveFocus(),
    );
    expect(box()).toHaveAttribute('readonly');
    fireEvent.click(within(dialog()).getByText('Sending…'));
    release();
    await within(dialog()).findByText(/^Sent without the time\./);
    expect(fake.posted).toHaveLength(2);
    expect(fake.reports).toHaveLength(1);
  });

  it('no answer, then "Try again" inside a minute: still without the time, stored once', async () => {
    const { user } = await failWith({ status: 404 });
    // Stored, but the answer is lost on the way.
    server.use(
      http.post(
        '*/v1/data-issues',
        async ({ request }) => {
          await fake.create(request);
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    await user.click(withoutTime()!);
    await waitFor(() => expect(send()).toHaveTextContent('Try again'));
    expect(withoutTime()).toBeNull();
    await user.click(send());
    await within(dialog()).findByText(/^Sent without the time\./);
    expect(fake.posted.slice(1)).toEqual([NO_TIME, NO_TIME]);
    expect(fake.reports).toHaveLength(1);
  });

  it('is not offered when no time was sent, or for another refusal', async () => {
    const first = await failWith({ status: 404 }, { ...TARGET, dataFrom: null });
    expect(withoutTime()).toBeNull();
    first.unmount();
    // Left out already, because the API would refuse it (Q140).
    const second = await failWith(
      { status: 404 },
      { ...TARGET, dataFrom: '2026-12-16T08:00:00.000Z' },
    );
    expect(withoutTime()).toBeNull();
    second.unmount();
    await failWith({ status: 409, code: 'data_busy' });
    expect(withoutTime()).toBeNull();
  });

  it('is axe clean with the button', async () => {
    await failWith({ status: 404 });
    await axeClean();
  });
});

describe('the typed text is never lost', () => {
  it('survives Cancel, Esc and the link, for the same subject only', async () => {
    const { user, update } = await openDialog();
    fill('Half written');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(opener());
    expect(box()).toHaveValue('Half written');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));

    update({ children: page({ ...TARGET, parameter: { key: 'watt', displayName: 'Power' } }) });
    await user.click(opener());
    expect(box()).toHaveValue('');
    await user.keyboard('{Escape}');

    // A newer packet is still the same subject.
    update({ children: page({ ...TARGET, dataFrom: '2026-12-15T08:20:00.000Z' }) });
    await user.click(opener());
    expect(box()).toHaveValue('Half written');
  });

  it('survives a refresh that takes the opener away; focus then goes to the page', async () => {
    const { user, update } = await openDialog();
    fill('Still here');
    update({ children: <main>Project not found</main> });
    expect(box()).toHaveValue('Still here');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('is dropped at sign-out, so the next person never sees it', async () => {
    const { user, update } = await openDialog();
    fill('Private');
    update({ access: { ...SIGNED_OUT, signOuts: 1 } });
    update({ access: { ...signedIn(VIEWER), signOuts: 1 } });
    await user.click(opener());
    expect(box()).toHaveValue('');
  });
});

describe('a click outside', () => {
  const clickOutside = () => {
    const overlay = document.querySelector('[data-report-dialog]')!.previousElementSibling!;
    fireEvent.pointerDown(overlay);
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
  };

  it('closes the form (the draft is kept), but not a report on its way or just sent', async () => {
    const { user } = await openDialog();
    fill('Outside');
    clickOutside();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(opener());
    expect(box()).toHaveValue('Outside');

    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/v1/data-issues', async ({ request }) => {
        await gate;
        return fake.create(request);
      }),
    );
    fireEvent.click(send());
    await within(dialog()).findByText('Sending…');
    clickOutside();
    expect(dialog()).toBeInTheDocument();
    release();
    await within(dialog()).findByText(/^Sent\./);
    clickOutside();
    expect(dialog()).toBeInTheDocument();
    await user.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('keyboard and accessibility', () => {
  it('opens and sends by keyboard, keeps Tab inside and gives focus back to the opener', async () => {
    const user = userEvent.setup();
    renderWithDialog(page());
    opener().focus();
    await user.keyboard('{Enter}');
    expect(box()).toHaveFocus();
    await user.keyboard('By keyboard');
    for (let i = 0; i < 8; i += 1) {
      await user.tab();
      expect(dialog()).toContainElement(document.activeElement as HTMLElement);
    }
    await user.keyboard('{Escape}');
    await waitFor(() => expect(opener()).toHaveFocus());

    await user.keyboard('{Enter}');
    send().focus();
    await user.keyboard('{Enter}');
    await within(dialog()).findByText(/^Sent\./);
    expect(fake.posted).toHaveLength(1);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(opener()).toHaveFocus());
  });

  it('is axe clean: form, refusal and success', async () => {
    const { user } = await failWith({ status: 409, code: 'data_busy' });
    await axeClean();
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    await axeClean();
  });
});
