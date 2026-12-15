import type { PermissionKey } from '@nexus/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { Link, Route, RouterProvider, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReportDataIssueButton, type ReportTarget } from '../src/features/data-issues';
import {
  createDataIssuesFake,
  dataIssueHandlers,
  type DataIssuesFake,
} from '../src/test/dataIssues';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, signedIn, VIEWER, without } from './data-issue-helpers';

/**
 * QA DI-05: the typed text, and how often it is sent. The text must outlive every failure, a closed dialog, another
 * page and a session that ended; it must be gone once it is stored, after sign-out and for the next person. One
 * press is one report. Expected texts and lengths are written out here, not worked out with the shared cleaner.
 */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const PROJECT = SAMPLE_PROJECTS[0]!;
const ASSET = mockAssets(PROJECT.id).find((a) => a.name === 'Diesel generator DG-01')!;
const READ_AT = '2026-12-15T08:10:00.000Z';
const TARGET: ReportTarget = {
  context: 'device_card',
  project: { id: PROJECT.id, name: PROJECT.name },
  asset: { id: ASSET.id, name: ASSET.name },
  parameter: { key: 'fuel_lvl', displayName: 'Fuel level' },
  dataFrom: READ_AT,
};

let fake: DataIssuesFake;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fake = createDataIssuesFake();
  server.use(...dataIssueHandlers(fake));
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.useRealTimers();
  vi.unstubAllEnvs();
  sessionStorage.clear();
});

const page = (target: ReportTarget = TARGET) => (
  <main>
    <ReportDataIssueButton target={target} about="Fuel level" />
  </main>
);
const opener = (about = 'Fuel level') =>
  screen.findByRole('button', { name: `Report a data issue: ${about}` });
const dialog = () => screen.getByRole('dialog', { name: 'Report a data issue' });
const box = () => within(dialog()).getByRole('textbox', { name: 'Description' });
const send = () => within(dialog()).getByRole('button', { name: /^(Send|Try again)$/ });
const fill = (text: string) => fireEvent.change(box(), { target: { value: text } });
const descriptions = () => fake.posted.map((b) => (b as { description: string }).description);

/** Every POST waits until `release`; then the fake answers (or the given status does). */
function slowApi() {
  let release = (_status?: number) => {};
  const gate = new Promise<number | undefined>((resolve) => (release = resolve));
  server.use(
    http.post('*/v1/data-issues', async ({ request }) => {
      const status = await gate;
      return status ? HttpResponse.json({ status }, { status }) : fake.create(request);
    }),
  );
  return { release: (status?: number) => release(status) };
}

async function openDialog(target?: ReportTarget) {
  const user = userEvent.setup();
  const view = renderWithDialog(page(target));
  await user.click(await opener());
  return { user, ...view };
}

describe('one press, one report', () => {
  it('Enter on Send and a click at the same moment send once', async () => {
    const api = slowApi();
    const { user } = await openDialog();
    fill('Once');
    send().focus();
    await user.keyboard('{Enter}');
    fireEvent.click(screen.getByText('Sending…'));
    fireEvent.submit(dialog().querySelector('form')!);
    api.release();
    await within(dialog()).findByText(/^Sent\./);
    expect(descriptions()).toEqual(['Once']);
  });

  it('Enter in the description is a new line, never a send', async () => {
    const { user } = await openDialog();
    await user.type(box(), 'One{Enter}Two');
    expect(box()).toHaveValue('One\nTwo');
    expect(fake.posted).toEqual([]);
  });

  it('a retry after a lost answer is the same report, also when the page refreshed meanwhile', async () => {
    const { user, update } = await openDialog();
    // Stored, but the answer never arrives.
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
    fill('Lost answer');
    await user.click(send());
    await waitFor(() => expect(send()).toHaveTextContent('Try again'));
    update({ children: page({ ...TARGET, dataFrom: '2026-12-15T08:29:00.000Z' }) });
    vi.setSystemTime(NOW.getTime() + 30_000);
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    // Byte for byte the same, so the API's duplicate guard sees one report.
    expect(fake.posted[1]).toEqual(fake.posted[0]);
    expect(fake.reports).toHaveLength(1);
  });
});

describe('the text outlives trouble', () => {
  it.each([401, 403, 404, 409, 422, 429, 500, 'network'] as const)(
    'after %s it is there again when the dialog is closed and reopened',
    async (failure) => {
      fake.failNext(failure === 'network' ? failure : { status: failure });
      const { user } = await openDialog();
      fill('Keep me');
      await user.click(send());
      await within(dialog()).findByRole('alert');
      await user.keyboard('{Escape}');
      await user.click(await opener());
      expect(box()).toHaveValue('Keep me');
      // Nothing is left of the old refusal, and nothing was sent again by itself.
      expect(within(dialog()).queryByRole('alert')).toBeNull();
      expect(fake.posted).toHaveLength(1);
    },
  );

  it('another page closes the dialog; the text is there on the way back', async () => {
    const user = userEvent.setup();
    renderWithDialog(
      <Routes>
        <Route
          path="/"
          element={
            <main>
              {page().props.children}
              <Link to="/b">Go</Link>
            </main>
          }
        />
        <Route path="/b" element={<Link to="/">Back</Link>} />
      </Routes>,
    );
    await user.click(await opener());
    fill('Half written');
    fireEvent.click(screen.getByText('Go'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(await screen.findByText('Back'));
    await user.click(await opener());
    expect(box()).toHaveValue('Half written');
  });

  it('closed while it was on its way and then refused: the text is still there', async () => {
    const api = slowApi();
    const { user } = await openDialog();
    fill('Slow and refused');
    await user.click(send());
    await user.keyboard('{Escape}');
    api.release(500);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.click(await opener());
    expect(box()).toHaveValue('Slow and refused');
  });

  it('closed while it was on its way and then stored: the text is gone', async () => {
    const api = slowApi();
    const { user } = await openDialog();
    fill('Slow and stored');
    await user.click(send());
    await user.keyboard('{Escape}');
    api.release();
    await waitFor(() => expect(fake.reports).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await user.click(await opener());
    expect(box()).toHaveValue('');
  });

  it('BUG B1: a new text typed while the last report is still on its way is kept when that one is stored', async () => {
    const api = slowApi();
    const { user } = await openDialog();
    fill('First report');
    await user.click(send());
    await user.keyboard('{Escape}');
    await user.click(await opener());
    fill('A second, different problem');
    api.release();
    await waitFor(() => expect(fake.reports).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(box()).toHaveValue('A second, different problem');
    await user.keyboard('{Escape}');
    await user.click(await opener());
    expect(box()).toHaveValue('A second, different problem');
  });

  it('the permission goes while it is on its way and it is refused: the text is kept for when it is back', async () => {
    const api = slowApi();
    const { user, update } = await openDialog();
    fill('Permission went');
    await user.click(send());
    update({ access: signedIn(without(VIEWER, 'data_issue.report')) });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /Report a data issue/ })).toBeNull();
    api.release(403);
    await new Promise((resolve) => setTimeout(resolve, 50));
    update({ access: signedIn(VIEWER) });
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(await opener());
    expect(box()).toHaveValue('Permission went');
  });

  it('nothing typed is written to storage or the address', async () => {
    await openDialog();
    fill('Secret words');
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    expect(stored).not.toContain('Secret');
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/);
  });
});

describe('what the box counts and what is sent', () => {
  const MAN = '\u{1F468}';
  const WOMAN = '\u{1F469}';
  it.each<[string, string, string, number]>([
    ['a tab becomes a space', '12.5\t13.0', '12.5 13.0', 9],
    ['Windows line ends', 'a\r\nb\rc', 'a\nb\nc', 5],
    ['a null and an escape', 'a\u0000b\u001Bc', 'abc', 3],
    ['next line and line separator', 'a\u0085b\u2028c', 'abc', 3],
    ['direction overrides and isolates', '\u202Eabc\u202C\u2066d\u2069', 'abcd', 4],
    ['right-to-left text is kept as typed', 'الوقود صفر', 'الوقود صفر', 10],
    ['zero-width characters', 'a\u200B\u200C\u200D\uFEFFb', 'ab', 2],
    ['a family emoji is two people', `${MAN}\u200D${WOMAN}`, `${MAN}${WOMAN}`, 2],
    ['a flag is two characters', '\u{1F1E6}\u{1F1EA}', '\u{1F1E6}\u{1F1EA}', 2],
    ['an emoji variation selector', '\u26A0\uFE0F', '\u26A0', 1],
    ['tag characters', 'a\u{E0041}\u{E0042}b', 'ab', 2],
    ['a decomposed letter', 'e\u0301', '\u00E9', 1],
    ['stacked marks stop at three', `x${'\u0336'.repeat(50)}`, `x${'\u0336'.repeat(3)}`, 4],
    ['half a surrogate pair', 'a\uD83Db', 'a\uFFFDb', 3],
    ['HTML stays text', '<script>alert(1)</script>', '<script>alert(1)</script>', 25],
    ['a script link stays text', 'javascript:alert(1)', 'javascript:alert(1)', 19],
  ])('%s', async (_name, typed, stored, length) => {
    const { user } = await openDialog();
    fill(typed);
    expect(dialog().querySelector('[data-count]')).toHaveTextContent(
      `${length} of 1,000 characters`,
    );
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(descriptions()).toEqual([stored]);
    expect(dialog().querySelector('script')).toBeNull();
  });

  it.each<[string, string, string]>([
    ['1,000 emoji (2,000 UTF-16 units)', '\u{1F600}'.repeat(1000), '\u{1F600}'.repeat(1000)],
    ['1,000 after trimming', `  ${'x'.repeat(1000)}\n\n`, 'x'.repeat(1000)],
    ['1,000 once joined by NFC', 'e\u0301'.repeat(1000), '\u00E9'.repeat(1000)],
    ['4,000 units that clean to 1,000', 'x\u200B\u200B\u200B'.repeat(1000), 'x'.repeat(1000)],
    ['20 lines', Array(20).fill('x').join('\n'), Array(20).fill('x').join('\n')],
    ['20 lines and a last line break', `${'x\n'.repeat(20)}`, Array(20).fill('x').join('\n')],
  ])('at the limit: %s is sent', async (_name, typed, stored) => {
    const { user } = await openDialog();
    fill(typed);
    expect(within(dialog()).queryByRole('alert')).toBeNull();
    await user.click(send());
    await within(dialog()).findByText(/^Sent\./);
    expect(descriptions()).toEqual([stored]);
  });

  it.each<[string, string, string]>([
    ['1,001 emoji', '\u{1F600}'.repeat(1001), 'Must be at most 1000 characters.'],
    ['1,001 once split by NFC', `${'x'.repeat(999)}\uFB1D`, 'Must be at most 1000 characters.'],
    ['21 lines', Array(21).fill('x').join('\n'), 'Must be at most 20 lines.'],
    ['4,001 units, whatever is in them', '\u200B'.repeat(4001), 'Must be at most 1000 characters.'],
  ])('over the limit: %s is refused here, with the text kept', async (_name, typed, message) => {
    const { user } = await openDialog();
    fill(typed);
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(message);
    await user.click(send());
    expect(fake.posted).toEqual([]);
    expect(box()).toHaveValue(typed);
  });
});

describe('the whole app, with the local sign-in', () => {
  const PM: PermissionKey[] = [...VIEWER, 'data_issue.read', 'events.read'];
  const USERS: Record<string, { name: string; permissions: PermissionKey[] }> = {
    viewer: { name: 'Demo Viewer', permissions: VIEWER },
    project_manager: { name: 'Demo Project manager', permissions: PM },
  };
  let expired = false;

  async function openApp(as: string) {
    expired = false;
    server.use(
      http.post('*/v1/dev/token', async ({ request }) => {
        const { user } = (await request.json()) as { user: string };
        expired = false;
        return HttpResponse.json({
          tokenType: 'Bearer',
          accessToken: `token-for-${user}`,
          expiresIn: 3600,
          user: { key: user, name: USERS[user]!.name },
        });
      }),
      http.get('*/v1/me', ({ request }) => {
        const key = request.headers.get('authorization')?.replace('Bearer token-for-', '') ?? '';
        const person = USERS[key];
        if (!person || expired) return HttpResponse.json({ title: 'No' }, { status: 401 });
        return HttpResponse.json({
          id: `00000000-0000-4000-8000-00000000000${key === 'viewer' ? 1 : 2}`,
          name: person.name,
          email: null,
          roles: [],
          permissions: person.permissions,
          projectScope: { all: true, projectIds: [] },
        });
      }),
      http.post('*/v1/data-issues', ({ request }) =>
        expired ? HttpResponse.json({ title: 'No' }, { status: 401 }) : fake.create(request),
      ),
    );
    vi.stubEnv('VITE_AUTH_MODE', 'dev');
    vi.resetModules();
    const [{ createTestRouter }, { createQueryClient }, devAuth] = await Promise.all([
      import('../src/app/router'),
      import('../src/app/queryClient'),
      import('../src/auth/devAuth'),
    ]);
    await devAuth.signInAs(as);
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={createTestRouter(`/projects/${PROJECT.id}/equipment`)} />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await user.click(await opener(ASSET.name));
    return user;
  }
  async function pickInUserMenu(user: ReturnType<typeof userEvent.setup>, item: string) {
    await user.click(screen.getByRole('button', { name: 'User menu' }));
    await user.click(await screen.findByRole('menuitem', { name: new RegExp(`^${item}`) }));
  }

  it('the next person never sees the text of the one before', async () => {
    const user = await openApp('viewer');
    fill('Private words');
    await user.keyboard('{Escape}');
    await pickInUserMenu(user, 'Sign in as Project manager');
    await screen.findByText('Demo Project manager');
    await user.click(await opener(ASSET.name));
    expect(box()).toHaveValue('');
    await user.keyboard('{Escape}');
    // Nor does the first person after someone else was signed in.
    await pickInUserMenu(user, 'Sign in as Viewer');
    await screen.findByText('Demo Viewer');
    await user.click(await opener(ASSET.name));
    expect(box()).toHaveValue('');
  });

  it('sign-out drops the text', async () => {
    const user = await openApp('viewer');
    fill('Private words');
    await user.keyboard('{Escape}');
    await pickInUserMenu(user, 'Sign out');
    await screen.findByText('Not signed in');
    await pickInUserMenu(user, 'Sign in as Viewer');
    await screen.findByText('Demo Viewer');
    await user.click(await opener(ASSET.name));
    expect(box()).toHaveValue('');
  });

  it('after the session ended, a different person never gets the text, nor does the first one afterwards', async () => {
    const user = await openApp('viewer');
    fill('Private words');
    expired = true;
    await user.click(send());
    await within(dialog()).findByRole('alert');
    await user.keyboard('{Escape}');
    for (const [item, name] of [
      ['Project manager', 'Demo Project manager'],
      ['Viewer', 'Demo Viewer'],
    ] as const) {
      await pickInUserMenu(user, `Sign in as ${item}`);
      await screen.findByText(name);
      await user.click(await opener(ASSET.name));
      expect(box()).toHaveValue('');
      await user.keyboard('{Escape}');
    }
  });

  it('after the session ended, an explicit sign-out still drops the text', async () => {
    const user = await openApp('viewer');
    fill('Private words');
    expired = true;
    await user.click(send());
    await within(dialog()).findByRole('alert');
    await user.keyboard('{Escape}');
    await pickInUserMenu(user, 'Sign out');
    await screen.findByText('Not signed in');
    await pickInUserMenu(user, 'Sign in as Viewer');
    await screen.findByText('Demo Viewer');
    await user.click(await opener(ASSET.name));
    expect(box()).toHaveValue('');
  });

  it('BUG B2: after the session ended, the same person signs in again and still has the text', async () => {
    const user = await openApp('viewer');
    fill('Typed before the session ended');
    expired = true;
    await user.click(send());
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Your sign-in has ended. Nothing was sent.',
    );
    expect(within(dialog()).getByText('Your text is kept.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await pickInUserMenu(user, 'Sign in as Viewer');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await user.click(await opener(ASSET.name));
    expect(box()).toHaveValue('Typed before the session ended');
  });
});
