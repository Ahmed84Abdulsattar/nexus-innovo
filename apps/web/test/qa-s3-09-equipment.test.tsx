import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { adminAssetListQuerySchema, type AdminAsset } from '@nexus/shared';
import { server } from '../src/test/server';
import {
  A,
  ADMIN_KEYS,
  asset,
  B,
  ID,
  mockAdminProjects,
  openProjects,
  problem,
  project,
} from './admin-projects-helpers';

/**
 * QA of S3-09 step 4: moving equipment that someone else changes at the same time (review finding M1), and what the
 * existing tests leave open on the Equipment tab.
 */
const EQUIPMENT = `/admin/projects/${A}?tab=equipment`;
const C = ID(3);
const ASSIGN = `/projects/${A}/assets`;
type Place = Pick<AdminAsset, 'projectId' | 'projectName'>;
const IN_B: Place = { projectId: B, projectName: 'Creek Yard' };
const IN_C: Place = { projectId: C, projectName: 'Palm Depot' };
const NOWHERE: Place = { projectId: null, projectName: null };
const threeProjects = () => [
  project(),
  project({ id: B, name: 'Creek Yard' }),
  project({ id: C, name: 'Palm Depot' }),
];

type User = ReturnType<typeof openProjects>['user'];
const openAdd = async (user: User) => {
  await user.click(await screen.findByRole('button', { name: 'Add equipment' }));
  return screen.findByRole('list', { name: 'Assets to add' });
};
const pressAdd = (user: User) =>
  user.click(screen.getByRole('button', { name: 'Add to this project' }));
const confirmMove = async (user: User) =>
  user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /^Move/ }));

describe('moving equipment that someone else moves at the same time (M1)', () => {
  it('several changes in a row: every request names the project that was on screen', async () => {
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [asset(24), asset(25)] });
    const unit = mock.assets[0]!;
    const { user } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));

    Object.assign(unit, IN_B);
    await pressAdd(user);
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 asset leaves Creek Yard');
    Object.assign(unit, IN_C);
    await confirmMove(user);
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent('1 asset leaves Palm Depot'),
    );
    Object.assign(unit, IN_B);
    await confirmMove(user);
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent('1 asset leaves Creek Yard'),
    );
    Object.assign(unit, NOWHERE);
    await confirmMove(user);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    Object.assign(unit, IN_C);
    await pressAdd(user);
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 asset leaves Palm Depot');
    expect(unit.projectId).toBe(C);
    await confirmMove(user);
    expect(await screen.findByText('Added 1 asset to Marina Tower.')).toBeInTheDocument();
    const believed = mock
      .sent('POST', ASSIGN)
      .map((body) => (body as { expectedProjects: { projectId: string }[] }).expectedProjects)
      .map(([first]) => first!.projectId);
    expect(believed).toEqual([null, B, C, B, null, C]);
  });

  it('500 chosen assets that were all moved, read again by id in five parts: one question', async () => {
    // 600 other assets come first by name: the new read must not depend on where the chosen ones are in the list.
    const others = Array.from({ length: 600 }, (_, n) => asset(5000 + n, IN_B));
    const mine = Array.from({ length: 500 }, (_, n) => asset(1000 + n));
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [...others, ...mine] });
    // The page size of the screen does not matter here: all 500 come at once.
    server.use(
      http.get('*/v1/admin/assets', ({ request }) => {
        const query = new URL(request.url).searchParams;
        if (query.get('unassigned') !== 'true') return undefined;
        return HttpResponse.json({
          items: mock.assets.filter((a) => a.projectId === null),
          nextCursor: null,
        });
      }),
    );
    const { user } = openProjects(EQUIPMENT);
    await openAdd(user);
    fireEvent.click(screen.getByRole('button', { name: 'Choose all shown' }));
    expect(screen.getByText('500 chosen')).toBeInTheDocument();
    for (const unit of mine) Object.assign(unit, IN_C);
    fireEvent.click(screen.getByRole('button', { name: 'Add to this project' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Move 500 assets to this project?');
    expect(dialog).toHaveTextContent('500 assets leave Palm Depot:');
    expect(dialog).toHaveTextContent('and 490 more');
    expect(dialog).not.toHaveTextContent('Creek Yard');
    expect(mine.every((unit) => unit.projectId === C)).toBe(true);
    // By id, 100 at a time (Q230): every chosen asset once, and no other.
    const reads = mock.calls.flatMap((c) => c.query.get('ids')?.split(',') ?? []);
    expect(mock.calls.filter((c) => c.query.has('ids'))).toHaveLength(5);
    expect(reads).toEqual(mine.map((unit) => unit.id));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    expect(await screen.findByText('Added 500 assets to Marina Tower.')).toBeInTheDocument();
    const [first, second, ...more] = mock.sent('POST', ASSIGN) as {
      expectedProjects: { assetId: string; projectId: string | null }[];
    }[];
    expect(more).toEqual([]);
    expect(new Set(first!.expectedProjects.map((e) => e.projectId))).toEqual(new Set([null]));
    expect(second!.expectedProjects).toEqual(
      mine.map((unit) => ({ assetId: unit.id, projectId: C })),
    );
  }, 60_000);

  it('the new read fails while the question is open: nothing moves, and the next try asks with the truth', async () => {
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [asset(26, IN_B)] });
    const unit = mock.assets[0]!;
    const { user } = openProjects(EQUIPMENT, { allProjects: false });
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 26/ }));
    await pressAdd(user);
    const dialog = await screen.findByRole('alertdialog');
    Object.assign(unit, IN_C);
    mock.refuse.set('GET /assets', () => problem(500));
    await confirmMove(user);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The equipment could not be read again. Try again.',
    );
    expect(unit.projectId).toBe(C);
    mock.refuse.clear();
    await confirmMove(user);
    await waitFor(() => expect(dialog).toHaveTextContent('leaves Palm Depot'));
    expect(unit.projectId).toBe(C);
    await confirmMove(user);
    await screen.findByText('Added 1 asset to Marina Tower.');
    expect(unit.projectId).toBe(A);
  });

  /** The list as the API answers it: `q` through the API's own rule (docs/10). */
  const searchLikeTheApi = (assets: AdminAsset[]) =>
    server.use(
      http.get('*/v1/admin/assets', ({ request }) => {
        const query = adminAssetListQuerySchema.safeParse(
          Object.fromEntries(new URL(request.url).searchParams),
        );
        if (!query.success) return problem(422);
        const { q, unassigned, projectId } = query.data;
        const items = assets.filter(
          (a) =>
            (!projectId || a.projectId === projectId) &&
            (!unassigned || (unassigned === 'true') === (a.projectId === null)) &&
            (!q || a.name.toLowerCase().includes(q.toLowerCase())),
        );
        return HttpResponse.json({ items, nextCursor: null });
      }),
    );

  it.each([
    ['a plain name', 'Generator (50%_a) "B"'],
    ['an Arabic name', 'مولد الديزل ٢'],
    ['a name longer than the search takes', `${'Long name '.repeat(20)}end`],
  ])('one asset moved meanwhile is found again: %s', async (_what, name) => {
    const unit = asset(24, { name });
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [unit] });
    searchLikeTheApi(mock.assets);
    const { user } = openProjects(EQUIPMENT);
    const list = await openAdd(user);
    await user.click(within(list).getByRole('checkbox'));
    Object.assign(unit, IN_B);
    await pressAdd(user);
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 asset leaves Creek Yard');
  });

  it.each([
    // Nexus stores it as DATOMS sends it; the API makes every space-like character of a search a plain space. The
    // asset is then called "retired or no longer available" and leaves the choice.
    ['a no-break space', 'Generator\u00a024'],
    // The 100th character is the first half of an emoji: the cut search cannot be sent, so every new try fails too.
    ['an emoji where the search is cut', `${'x'.repeat(99)}\u{1F3D7} end`],
  ])(
    'BUG B1 one asset moved meanwhile is not asked about: its name has %s',
    async (_what, name) => {
      const unit = asset(24, { name });
      const mock = mockAdminProjects({ projects: threeProjects(), assets: [unit] });
      searchLikeTheApi(mock.assets);
      const { user } = openProjects(EQUIPMENT);
      const list = await openAdd(user);
      await user.click(within(list).getByRole('checkbox'));
      Object.assign(unit, IN_B);
      await pressAdd(user);
      await waitFor(() =>
        expect(screen.getByText(/The equipment changed in the meantime/)).toBeInTheDocument(),
      );
      expect(document.body).not.toHaveTextContent('retired or no longer available');
      expect(document.body).not.toHaveTextContent('could not be read again');
      expect(screen.getByRole('alertdialog')).toHaveTextContent('leaves Creek Yard');
    },
  );

  it('moved out of the scope of a scoped administrator: a 404, nothing added, the other project not named', async () => {
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [asset(26, IN_B)] });
    mock.refuse.set(`POST ${ASSIGN}`, () => problem(404));
    const { user } = openProjects(EQUIPMENT, { allProjects: false });
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 26/ }));
    await pressAdd(user);
    const dialog = await screen.findByRole('alertdialog');
    mock.assets.splice(0);
    await confirmMove(user);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /is not available to you\. Nothing was added\. Clear the selection and choose again/,
    );
    expect(document.body).not.toHaveTextContent('Palm Depot');
  });
});

describe('access lost while a question is open', () => {
  it.each([
    ['the permission', { permissions: ['project.read' as const], allProjects: true }],
    ['a signed-in person', null],
  ])('%s: the question and every name go', async (_what, next) => {
    const mock = mockAdminProjects({
      projects: threeProjects(),
      assets: [asset(24), asset(26, IN_B)],
    });
    const { user, client, changeAccess } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.selectOptions(screen.getByLabelText('Which assets'), 'In a project');
    await user.click(await screen.findByRole('checkbox', { name: /Generator 26/ }));
    await pressAdd(user);
    await screen.findByRole('alertdialog');
    mock.refuse.set('GET', () => problem(403));
    changeAccess(
      next
        ? { status: 'signed-in', userId: 'user-1', scopeKey: 'scope-1', ...next }
        : { status: 'signed-out', permissions: [], allProjects: false },
    );
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: ['admin', 'projects'] })
          .filter((query) => query.state.data !== undefined),
      ).toEqual([]),
    );
    expect(mock.sent('POST', ASSIGN)).toEqual([]);
  });

  it('a smaller scope: the question goes, and the late new read opens none', async () => {
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [asset(24)] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { user, changeAccess } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
    Object.assign(mock.assets[0]!, IN_B);
    let answered = 0;
    mock.refuse.set('GET /assets', async () => {
      await held;
      answered += 1;
      return HttpResponse.json({ items: [asset(24, IN_B)], nextCursor: null });
    });
    await pressAdd(user);
    await waitFor(() => expect(mock.calls.some((c) => c.query.has('ids'))).toBe(true));
    mock.refuse.set(`GET /projects/${A}`, () => problem(404));
    changeAccess({
      status: 'signed-in',
      permissions: ADMIN_KEYS,
      allProjects: false,
      userId: 'user-1',
      scopeKey: 'scope-2',
    });
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    release();
    await waitFor(() => expect(answered).toBeGreaterThan(0));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.body).not.toHaveTextContent(/Creek Yard|Generator 24|Marina Tower/);
  });
});

describe('the Equipment tab, what else', () => {
  it('a name with markup or from right to left is text, kept apart from the words around it', async () => {
    const names = ['<img src=x onerror=alert(1)>', 'مولد الديزل ٢'];
    mockAdminProjects({ assets: names.map((name, n) => asset(21 + n, { name, projectId: A })) });
    const { user, container } = openProjects(EQUIPMENT);
    const list = await screen.findByRole('list', { name: 'Assets in this project' });
    expect(container.querySelector('main img, li img')).toBeNull();
    for (const name of names) expect(within(list).getByText(name).tagName).toBe('BDI');
    await user.click(screen.getByRole('button', { name: 'Choose all shown' }));
    await user.click(screen.getByRole('button', { name: 'Remove from this project' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.querySelector('img')).toBeNull();
    for (const name of names) expect(within(dialog).getByText(name).tagName).toBe('BDI');
  });

  it('removing the last asset: the button goes, the focus is on the page, not on <body>', async () => {
    mockAdminProjects({ assets: [asset(21, { projectId: A })] });
    const { user } = openProjects(EQUIPMENT);
    await user.click(await screen.findByRole('checkbox', { name: /Generator 21/ }));
    await user.click(screen.getByRole('button', { name: 'Remove from this project' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' }),
    );
    expect(await screen.findByText('No equipment yet')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(document.body).not.toHaveFocus();
  });

  it('a double click on the question moves once', async () => {
    const mock = mockAdminProjects({ projects: threeProjects(), assets: [asset(26, IN_B)] });
    const { user } = openProjects(EQUIPMENT, { allProjects: false });
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 26/ }));
    await pressAdd(user);
    const dialog = await screen.findByRole('alertdialog');
    await user.dblClick(within(dialog).getByRole('button', { name: 'Move' }));
    await screen.findByText('Added 1 asset to Marina Tower.');
    expect(mock.sent('POST', ASSIGN)).toHaveLength(1);
  });
});
