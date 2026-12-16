import { cleanDataIssueText } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receivedDataIssuesKey } from '../src/api/queries';
import { makeReceived } from '../src/test/dataIssues';
import { server } from '../src/test/server';
import { setWidth } from './data-issue-helpers';
import {
  COLLEAGUE,
  many,
  noteBox,
  NOW,
  openTab,
  PATH,
  press,
  row,
  rows,
  said,
} from './qa-di-06-helpers';

/** QA DI-06: read state and resolving when there are many reports, two people or a slow answer. */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  setWidth(1440);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const confirmMark = async (name: string) => {
  await press(name);
  const dialog = screen.getByRole('alertdialog');
  await press(name, dialog);
  return dialog;
};
/** "Load more" until there is no more. */
const loadAll = async (total: number) => {
  for (let shown = 50; shown < total; shown += 50) {
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText(new RegExp(`^${Math.min(total, shown + 50)} reports shown`));
  }
};
const badges = (text: 'Read' | 'Unread') => screen.queryAllByText(text, { exact: true }).length;

describe('many unread reports', () => {
  it('"Mark these read" over 200: the API’s batches, and only what was loaded', async () => {
    const { fake } = openTab({ reports: many(260) }, { path: `${PATH}?range=7d` });
    await rows();
    await loadAll(250);
    await press('Mark these read');
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('the 250 unread reports loaded in this list');
    await press('Mark these read', dialog);
    await waitFor(() => expect(said()).toBe('250 reports marked read.'));
    const sent = fake.marked as { ids: string[] }[];
    expect(sent.map((body) => body.ids.length)).toEqual([200, 50]);
    expect(fake.reports.filter((r) => !r.read)).toHaveLength(10);
  }, 60_000);

  it('the second batch fails: says how many are read and how many are not known, then finishes', async () => {
    const { fake } = openTab({ reports: many(250) }, { path: `${PATH}?range=7d` });
    await rows();
    await loadAll(250);
    let calls = 0;
    server.use(
      http.post('*/v1/data-issues/read', ({ request }) => {
        calls += 1;
        return calls === 2
          ? HttpResponse.json({ status: 503, title: 'Down' }, { status: 503 })
          : fake.markRead(request);
      }),
    );
    const dialog = await confirmMark('Mark these read');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '200 reports were marked read. Nexus did not confirm the rest. Try again.',
    );
    expect(said()).toBe('');
    // The list is asked again behind the dialog, so the next try names and sends only what is left.
    await waitFor(() => expect(dialog).toHaveTextContent('the 50 unread reports'));
    await press('Mark these read', dialog);
    await waitFor(() => expect(said()).toBe('50 reports marked read.'));
    expect(fake.reports.every((r) => r.read)).toBe(true);
  }, 60_000);

  it('"Mark all read" over 1,000 goes on until the API has no more, and adds the answers up', async () => {
    const { fake } = openTab({ reports: many(2_300) }, { path: `${PATH}?unread=1` });
    await rows();
    await confirmMark('Mark all read');
    await waitFor(() => expect(said()).toBe('2300 reports marked read.'));
    expect(fake.marked).toEqual([{ all: true }, { all: true }, { all: true }]);
    expect(await screen.findByText('No unread data issue reports')).toBeInTheDocument();
  }, 60_000);

  it('the API says "more" and marks nothing: it stops and does not claim success', async () => {
    const { fake } = openTab({ reports: many(3) });
    let calls = 0;
    server.use(
      http.post('*/v1/data-issues/read', () => {
        calls += 1;
        return HttpResponse.json({ marked: 0, more: true });
      }),
    );
    await rows();
    const dialog = await confirmMark('Mark all read');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('may or may not');
    expect(calls).toBe(1);
    expect(said()).toBe('');
    expect(fake.reports.some((r) => r.read)).toBe(false);
  });
});

describe('a report that was resolved here without being read', () => {
  /** `unread`: the API's answer says "not read" (since Q210 only for a change that somebody else had made already). */
  const resolveFirst = async (fake: ReturnType<typeof openTab>['fake'], unread = false) => {
    if (unread)
      server.use(
        http.patch('*/v1/data-issues/:id', async ({ request, params }) => {
          const answer = (await (await fake.patch(request, String(params['id']))).json()) as object;
          fake.reports[0] = { ...fake.reports[0]!, read: false };
          return HttpResponse.json({ ...answer, read: false });
        }),
      );
    await press('Mark resolved', row('Unseen'));
    await press('Mark resolved', screen.getByRole('dialog'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await within(row('Unseen')).findByText(/no longer matches the filters/);
  };

  it('resolving marks it read for who resolved it, by the API’s answer (Q210)', async () => {
    const { fake } = openTab({ reports: [makeReceived(5, { description: 'Unseen' })] });
    await rows();
    await resolveFirst(fake);
    expect(fake.marked).toEqual([]);
    expect(within(row('Unseen')).getByText('Read')).toBeInTheDocument();
    expect(within(row('Unseen')).queryByRole('button', { name: 'Mark read' })).toBeNull();
  });

  it('BUG B1: "Mark these read" marks it, and its row says so', async () => {
    const { fake } = openTab(
      { reports: [makeReceived(5, { description: 'Unseen' })] },
      { path: `${PATH}?range=7d` },
    );
    await rows();
    await resolveFirst(fake, true);
    await press('Mark these read');
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('the 1 unread report loaded in this list');
    await press('Mark these read', dialog);
    await waitFor(() => expect(said()).toBe('1 report marked read.'));
    expect(fake.reports[0]!.read).toBe(true);
    await waitFor(() => expect(within(row('Unseen')).getByText('Read')).toBeInTheDocument());
  });

  it('BUG B2: "Mark all read" does not stay offered for a report it can never mark', async () => {
    const { fake } = openTab({ reports: [makeReceived(5, { description: 'Unseen' })] });
    await rows();
    await resolveFirst(fake, true);
    // The tab already counts none, and the API's "mark all" is for open reports only.
    expect(screen.getByRole('link', { name: 'Data issue reports, no unread' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark all read' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('the list is read again while a change is on its way', () => {
  it('BUG B3: the API’s answer to the change stays on the row, also when the next read fails', async () => {
    const { client, fake } = openTab({ reports: [makeReceived(5, { description: 'Mine' })] });
    await rows();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.patch('*/v1/data-issues/:id', async ({ request, params }) => {
        await held;
        return fake.patch(request, String(params['id']));
      }),
    );
    await press('Mark resolved');
    await press('Mark resolved', screen.getByRole('dialog'));
    // The 60 s refresh lands first (the report is still open), then the change is confirmed, then the network is gone.
    vi.setSystemTime(NOW.getTime() + 60_000);
    const before = fake.listed.length;
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    expect(fake.listed.length).toBeGreaterThan(before);
    server.use(http.get('*/v1/data-issues', () => HttpResponse.error()));
    release();
    await waitFor(() => expect(said()).toBe('The report is resolved.'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.reports[0]!.status).toBe('resolved');
    expect(within(row('Mine')).getByText('Resolved', { exact: true })).toBeInTheDocument();
    expect(within(row('Mine')).getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('a colleague opens it again: the row follows the API, not what was changed here', async () => {
    const { client, fake } = openTab({ reports: [makeReceived(5, { description: 'Shared' })] });
    await rows();
    await press('Mark resolved');
    await press('Mark resolved', screen.getByRole('dialog'));
    await within(row('Shared')).findByText(/no longer matches/);
    fake.reports[0] = {
      ...fake.reports[0]!,
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
    };
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    await waitFor(() =>
      expect(within(row('Shared')).getByText('Open', { exact: true })).toBeInTheDocument(),
    );
    expect(within(row('Shared')).queryByText(/no longer matches/)).toBeNull();
  });
});

describe('two people, and the note', () => {
  const type = (value: string) => fireEvent.change(noteBox(), { target: { value } });
  const send = () => press('Mark resolved', screen.getByRole('dialog'));

  it('somebody else resolved it while the list showed it open: no note typed, nothing is called lost', async () => {
    const report = makeReceived(5);
    const { fake } = openTab({ reports: [report] });
    await rows();
    await press('Mark resolved');
    fake.reports[0] = {
      ...report,
      status: 'resolved',
      resolvedAt: NOW.toISOString(),
      resolvedBy: COLLEAGUE,
      resolutionNote: null,
    };
    await send();
    const answer = await screen.findByRole('dialog', { name: 'Already resolved' });
    expect(answer).toHaveTextContent('You changed nothing.');
    expect(answer).toHaveTextContent('by Sara K');
    expect(answer).not.toHaveTextContent('not saved');
  });

  it('somebody else opened it again while the dialog asked: it stays open and no second change is said', async () => {
    const report = makeReceived(5, {
      status: 'resolved',
      resolvedAt: NOW.toISOString(),
      resolvedBy: COLLEAGUE,
      resolutionNote: 'Their note',
      description: 'Both',
    });
    const { fake } = openTab({ reports: [report] }, { path: `${PATH}?status=all` });
    await rows();
    await press('Reopen');
    fake.reports[0] = {
      ...report,
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
    };
    await press('Reopen', screen.getByRole('alertdialog'));
    await waitFor(() => expect(said()).toBe('The report is open.'));
    expect(within(row('Both')).getByText('Open', { exact: true })).toBeInTheDocument();
  });

  it('the project was retired while the note was typed: refused, the note kept, and the row goes', async () => {
    const { client, fake } = openTab({ reports: [makeReceived(5, { description: 'Gone' })] });
    await rows();
    await press('Mark resolved');
    type('Long note');
    fake.reports.length = 0;
    await send();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This report is no longer available to you. Nothing was changed.',
    );
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    expect(noteBox()).toHaveValue('Long note');
    expect(screen.getByText('Your note is kept.')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('No open data issue reports')).toBeInTheDocument();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it.each([
    ['1,000 emoji', '\u{1F6A7}'.repeat(1_000), '1,000 of 1,000'],
    ['a text that grows when stored (NFC)', 'שּׁ'.repeat(333), '999 of 1,000'],
    ['20 lines with CR LF and tabs', Array(20).fill('a\tb').join('\r\n'), '79 of 1,000'],
    ['bidi and zero-width characters', '\u202eabc\u200b\u2066d\u2069', '4 of 1,000'],
  ])(
    '%s: counted as stored, stored, and known as this person’s own note',
    async (_n, raw, count) => {
      const { fake } = openTab({ reports: [makeReceived(5)] });
      await rows();
      await press('Mark resolved');
      type(raw);
      expect(screen.getByRole('dialog')).toHaveTextContent(`${count} characters`);
      await send();
      // Closed, not "Already resolved": the stored note is the one that was sent.
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(fake.reports[0]!.resolutionNote).toBe(cleanDataIssueText(raw));
    },
  );

  it.each([
    ['1,001 characters', 'x'.repeat(1_001), /at most 1000 characters/],
    ['400 characters that are 1,200 when stored', 'שּׁ'.repeat(400), /at most 1000 characters/],
    ['21 lines', Array(21).fill('a').join('\n'), /at most 20 lines/],
    ['far too long to count', 'x'.repeat(5_000), /at most 1000 characters/],
  ])('%s never leaves the page', async (_n, raw, text) => {
    const { fake } = openTab({ reports: [makeReceived(5)] });
    await rows();
    await press('Mark resolved');
    type(raw);
    await send();
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(noteBox()).toHaveFocus();
    expect(fake.patched).toEqual([]);
  });

  it('only invisible characters are no note', async () => {
    const { fake } = openTab({ reports: [makeReceived(5)] });
    await rows();
    await press('Mark resolved');
    type('\u200b\u202e \n');
    await send();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.patched[0]!.body).toEqual({ status: 'resolved' });
  });
});

it('opening a report twice quickly asks once, and a resolved one can be read too', async () => {
  const { fake } = openTab(
    {
      reports: [
        makeReceived(5, {
          status: 'resolved',
          resolvedAt: NOW.toISOString(),
          resolvedBy: COLLEAGUE,
        }),
      ],
    },
    { path: `${PATH}?status=all` },
  );
  await rows();
  const button = screen.getByRole('button', { name: 'Details' });
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(badges('Read')).toBe(1));
  expect(fake.marked).toHaveLength(1);
});
