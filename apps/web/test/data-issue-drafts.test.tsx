import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessOf, type Access } from '../src/auth';
import { ReportDataIssueButton, type ReportTarget } from '../src/features/data-issues';
import { DraftStore } from '../src/features/data-issues/drafts';
import {
  createDataIssuesFake,
  dataIssueHandlers,
  type DataIssuesFake,
} from '../src/test/dataIssues';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import {
  OTHER_USER,
  renderWithDialog,
  SIGNED_OUT,
  signedIn,
  USER,
  VIEWER,
  without,
} from './data-issue-helpers';

/**
 * Q150 (Ahmed, 2026-12-15): unsent text belongs to one person, the `/v1/me` id. It outlives a session that ended, for
 * that person only, and is deleted at an explicit sign-out and as soon as anyone else is signed in. The whole app
 * with the local sign-in is in qa-di-05-text.test.tsx.
 */
const PROJECT = SAMPLE_PROJECTS[0]!;
const target = (context: ReportTarget['context'] = 'project'): ReportTarget => ({
  context,
  project: { id: PROJECT.id, name: PROJECT.name },
});
const SECRET = 'Private words of the first person';
const A = signedIn(VIEWER);
const B = signedIn(VIEWER, 'all', OTHER_USER);
const LOADING: Access = { status: 'loading', permissions: [], allProjects: false };

describe('DraftStore', () => {
  it('gives a text back to the same person and subject only', () => {
    const store = new DraftStore();
    store.draftOf(USER, 'x').write(SECRET);
    expect(store.draftOf(USER, 'x').read()).toBe(SECRET);
    expect(store.draftOf(USER, 'y').read()).toBe('');
    expect(store.draftOf(OTHER_USER, 'x').read()).toBe('');
    // Asking was enough: it is deleted, not hidden, so it does not come back for the first person either.
    expect(store.draftOf(USER, 'x').read()).toBe('');
  });

  it('with no known id: nothing to read, and nothing is kept for whoever comes next', () => {
    const store = new DraftStore();
    store.draftOf(USER, 'x').write(SECRET);
    const unknown = store.draftOf(undefined, 'x');
    expect(unknown.read()).toBe('');
    unknown.write('typed with no id');
    expect(unknown.read()).toBe('');
    expect(store.draftOf(USER, 'x').read()).toBe(SECRET);
    expect(store.draftOf(OTHER_USER, 'x').read()).toBe('');
  });

  it('a late write or delete of one person never reaches the next', () => {
    const store = new DraftStore();
    const late = store.draftOf(USER, 'x');
    late.write(SECRET);
    const other = store.draftOf(OTHER_USER, 'x');
    expect(late.read()).toBe('');
    other.write('second person');
    late.write(SECRET);
    expect(other.read()).toBe('second person');
    late.write('');
    expect(other.read()).toBe('second person');
  });

  it('a sign-out deletes everything, also for the same person and through an old dialog', () => {
    const store = new DraftStore();
    const old = store.draftOf(USER, 'x');
    old.write(SECRET);
    store.clear();
    expect(old.read()).toBe('');
    old.write(SECRET);
    expect(store.draftOf(USER, 'x').read()).toBe('');
  });
});

describe('the session as the app shell passes it on', () => {
  it('carries the id only while someone is signed in, and the sign-outs always', () => {
    const session = { user: null, signOut: null, signOuts: 2, userId: USER };
    expect(accessOf({ ...session, permissions: VIEWER })).toMatchObject({
      userId: USER,
      signOuts: 2,
    });
    for (const over of [{}, { loading: true }]) {
      const access = accessOf({ ...session, ...over });
      expect(access).not.toHaveProperty('userId');
      expect(access.signOuts).toBe(2);
    }
  });
});

describe('the dialog', () => {
  let fake: DataIssuesFake;
  beforeEach(() => {
    fake = createDataIssuesFake();
    server.use(...dataIssueHandlers(fake));
  });
  afterEach(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  const page = (context?: ReportTarget['context']) => (
    <main>
      <ReportDataIssueButton target={target(context)} about="Here" />
    </main>
  );
  const openIt = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Report a data issue: Here' }));
  const dialog = () => screen.getByRole('dialog');
  const box = () => within(dialog()).getByRole('textbox');
  const fill = (value: string) => fireEvent.change(box(), { target: { value } });
  const escape = () => userEvent.keyboard('{Escape}');

  /** The first person typed something and closed the dialog. */
  async function typed() {
    const view = renderWithDialog(page(), { access: A });
    openIt();
    fill(SECRET);
    await escape();
    return view;
  }

  it('after a session that ended, the same person has the text again, and nobody sees it meanwhile', async () => {
    const { update } = await typed();
    for (const access of [SIGNED_OUT, LOADING]) {
      update({ access });
      expect(screen.queryByRole('button', { name: /^Report a data issue/ })).toBeNull();
      expect(document.body.innerHTML).not.toContain(SECRET);
    }
    update({ access: A });
    openIt();
    expect(box()).toHaveValue(SECRET);
  });

  it('while the id is not known the box is empty; the text is there once it is', async () => {
    const noId: Access = {
      status: 'signed-in',
      permissions: VIEWER,
      allProjects: true,
      scopeKey: 'all',
    };
    const { update } = await typed();
    update({ access: noId });
    openIt();
    expect(box()).toHaveValue('');
    fill('typed with no id');
    await escape();
    update({ access: A });
    openIt();
    expect(box()).toHaveValue(SECRET);
  });

  it.each<[string, Access[]]>([
    ['straight after the first', []],
    ['after the session ended', [SIGNED_OUT]],
    ['after ending and loading', [SIGNED_OUT, LOADING]],
  ])(
    'a different person %s gets an empty box, and the first one too afterwards',
    async (_n, via) => {
      const { update } = await typed();
      for (const access of via) update({ access });
      update({ access: B });
      expect(document.body.innerHTML).not.toContain(SECRET);
      openIt();
      expect(box()).toHaveValue('');
      fill('Second person');
      await escape();
      update({ access: SIGNED_OUT });
      update({ access: A });
      openIt();
      expect(box()).toHaveValue('');
    },
  );

  it('a different person who cannot report, and opens nothing, still ends the text', async () => {
    const { update } = await typed();
    update({ access: signedIn(without(VIEWER, 'data_issue.report'), 'all', OTHER_USER) });
    update({ access: A });
    openIt();
    expect(box()).toHaveValue('');
  });

  it('an open dialog closes when the person changes, and never shows its text to the next', async () => {
    const { update } = renderWithDialog(page(), { access: A });
    openIt();
    fill(SECRET);
    update({ access: B });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
    openIt();
    expect(box()).toHaveValue('');
  });

  it('the report of the first person, stored late, leaves the same words of the second alone', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let stored = false;
    server.use(
      http.post('*/v1/data-issues', async ({ request }) => {
        await gate;
        const answer = await fake.create(request);
        stored = true;
        return answer;
      }),
    );
    const { update } = renderWithDialog(page(), { access: A });
    openIt();
    fill('Same words');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await within(dialog()).findByText('Sending…');
    update({ access: B });
    openIt();
    fill('Same words');
    await escape();
    release();
    await waitFor(() => expect(stored).toBe(true));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    openIt();
    expect(box()).toHaveValue('Same words');
  });

  it('a refusal that arrives after the sign-out brings nothing back', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/v1/data-issues', async () => {
        await gate;
        return HttpResponse.json({ status: 500 }, { status: 500 });
      }),
    );
    const { update } = renderWithDialog(page(), { access: { ...A, signOuts: 0 } });
    openIt();
    fill(SECRET);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    update({ access: { ...SIGNED_OUT, signOuts: 1 } });
    release();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    update({ access: { ...A, signOuts: 1 } });
    openIt();
    expect(box()).toHaveValue('');
  });

  it.each<[string, Access[]]>([
    ['seen as signed out', [{ ...SIGNED_OUT, signOuts: 1 }]],
    ['and back in before anything was drawn', []],
  ])('an explicit sign-out deletes the text, also for the same person: %s', async (_n, via) => {
    const { update } = renderWithDialog(page(), { access: { ...A, signOuts: 0 } });
    openIt();
    fill(SECRET);
    await escape();
    for (const access of via) update({ access });
    update({ access: { ...A, signOuts: 1 } });
    openIt();
    expect(box()).toHaveValue('');
  });

  it('is never written to storage, a cookie, the address or the console', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const { update } = await typed();
    update({ access: SIGNED_OUT });
    update({ access: A });
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(SECRET);
    expect(document.cookie).not.toContain(SECRET);
    expect(window.location.href + screen.getByTestId('where').textContent).not.toContain('Private');
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });

  it('Box 2 and Box 3 keep separate texts (Q152)', async () => {
    const view = renderWithDialog(page('equipment_box'), { access: A });
    openIt();
    fill('About the equipment box');
    await escape();
    view.update({ children: page('energy_box') });
    openIt();
    expect(box()).toHaveValue('');
    expect(dialog()).toHaveTextContent('Sent fromEnergy box on the project page');
    await escape();
    view.update({ children: page('equipment_box') });
    openIt();
    expect(box()).toHaveValue('About the equipment box');
    expect(dialog()).toHaveTextContent('Sent fromEquipment box on the project page');
  });
});
