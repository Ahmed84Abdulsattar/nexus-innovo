import { SYNC_NOT_SHOWN_MAX, syncNotShownItemSchema, type SyncNotShownItem } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  SOURCE_HUB_LINES_MAX,
  cutNotShown,
  hubNotShownLines,
  hubsNotReadOf,
  sortNotShown,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import {
  BimSourceStore,
  HUBS_NOT_READ_MAX,
  storedHubsNotRead,
} from '../src/jobs/bim-source-sync/bim-source-store.js';

/** P2-50c (Q692): a hub the connector did not read becomes a fixed `notShown[]` line. Every name is made up. */
describe('hubs not read', () => {
  it('each hub once, with its id and name as reported; an id that is empty or too long is dropped', () => {
    expect(
      hubsNotReadOf([
        { externalId: 'b.hub-1', name: 'Hub one', reason: 'region_unknown' },
        { externalId: 'b.hub-1', name: 'Hub one again', reason: 'region_unknown' },
        { externalId: 'b.hub-2', reason: 'region_unknown' },
        { externalId: '', name: 'No id', reason: 'region_unknown' },
        { externalId: 'x'.repeat(501), reason: 'region_unknown' },
        { externalId: 'b.hub-3', name: 'x'.repeat(501), reason: 'region_unknown' },
      ]),
    ).toEqual([
      { id: 'b.hub-1', name: 'Hub one' },
      { id: 'b.hub-2', name: null },
      { id: 'b.hub-3', name: null },
    ]);
    expect(hubsNotReadOf(undefined)).toEqual([]);
    const many = Array.from({ length: HUBS_NOT_READ_MAX + 5 }, (_, i) => ({
      externalId: `b.hub-${i}`,
      reason: 'region_unknown' as const,
    }));
    expect(hubsNotReadOf(many)).toHaveLength(HUBS_NOT_READ_MAX);
  });

  it('a line of kind source_hub with the fixed reason, the name or else the id, and no project; first in the order', () => {
    const lines = hubNotShownLines([
      { id: 'b.hub-1', name: 'Hub one' },
      { id: 'b.hub-2', name: null },
    ]);
    expect(lines).toEqual([
      { kind: 'source_hub', projectId: null, name: 'Hub one', reason: 'hub_region_unknown' },
      { kind: 'source_hub', projectId: null, name: 'b.hub-2', reason: 'hub_region_unknown' },
    ]);
    for (const line of lines) expect(syncNotShownItemSchema.parse(line)).toEqual(line);
    const sorted = sortNotShown([
      { kind: 'source_project', projectId: null, name: 'A', reason: 'no_project_code_match' },
      ...lines,
    ]);
    expect(sorted.map((l) => l.kind)).toEqual(['source_hub', 'source_hub', 'source_project']);
  });
});

/** P2-50c review M2: the hub lines are always kept, first, at most 20 named and one counted line. */
describe('the hub lines when the list is cut', () => {
  const PROJECT = '00000000-0000-4000-8000-00000000c001';
  const projectLines = (n: number): SyncNotShownItem[] =>
    Array.from({ length: n }, (_, i) => ({
      kind: 'floor_plan',
      projectId: PROJECT,
      name: `Floor ${String(i).padStart(3, '0')}`,
      reason: 'no_view_for_level',
    }));
  const hubs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `b.hub-${String(i).padStart(3, '0')}`,
      name: null,
    }));

  it('200 project lines and one hub line: the hub line is kept, first, and a project line goes', () => {
    const [hub] = hubNotShownLines(hubs(1));
    const sorted = sortNotShown([...projectLines(200), hub!]);
    expect(sorted[0]).toEqual(hub);
    const cut = cutNotShown(sorted);
    expect(cut).toHaveLength(SYNC_NOT_SHOWN_MAX);
    expect(cut[0]).toEqual(hub);
    expect(cut.slice(1)).toEqual(projectLines(199));
  });

  it('more than 20 hubs: 20 named lines and one counted line for the rest, still ahead of the counted lines', () => {
    const lines = hubNotShownLines(hubs(25));
    expect(lines).toHaveLength(SOURCE_HUB_LINES_MAX + 1);
    expect(lines.slice(0, SOURCE_HUB_LINES_MAX).map((l) => l.name)).toEqual(
      hubs(20).map((h) => h.id),
    );
    expect(lines.at(-1)).toEqual({
      kind: 'source_hub',
      projectId: null,
      name: null,
      reason: 'hub_region_unknown',
      count: 5,
    });
    for (const line of lines) expect(syncNotShownItemSchema.parse(line)).toEqual(line);
    const counted: SyncNotShownItem = {
      kind: 'source_project',
      projectId: null,
      name: null,
      reason: 'no_project_code_match',
      count: 40,
    };
    const sorted = sortNotShown([counted, ...projectLines(200), ...[...lines].reverse()]);
    // The named hub lines, then the counted one, then the project lines, then the other counted lines.
    expect(sorted.slice(0, 21)).toEqual(lines);
    const cut = cutNotShown(sorted);
    expect(cut).toHaveLength(SYNC_NOT_SHOWN_MAX);
    expect(cut.slice(0, 21)).toEqual(lines);
    expect(cut.at(-1)).toEqual(counted);
    expect(cut.slice(21, -1)).toEqual(projectLines(SYNC_NOT_SHOWN_MAX - 22));
    // Given more named hub lines than the limit, the cut keeps the limit and counts the rest.
    const named = hubs(30).map((h) => ({
      kind: 'source_hub' as const,
      projectId: null,
      name: h.id,
      reason: 'hub_region_unknown' as const,
    }));
    const recut = cutNotShown(sortNotShown(named));
    expect(recut).toHaveLength(21);
    expect(recut.at(-1)).toMatchObject({ kind: 'source_hub', name: null, count: 10 });
  });
});

/** Review L3: the stored cursor is data, not trusted input. */
describe('the stored hubs not read (the cursor)', () => {
  it('drops what is not the stored shape, each id once, at most 200', () => {
    for (const value of [undefined, null, 7, 'b.hub', { id: 'b.hub', name: null }, []]) {
      expect(storedHubsNotRead(value), JSON.stringify(value)).toBeUndefined();
    }
    expect(
      storedHubsNotRead([
        null,
        7,
        'b.hub-0',
        ['b.hub-0'],
        { id: 'b.hub-1', name: 'Hub one' },
        { id: 'b.hub-1', name: 'Hub one again' },
        { id: 'b.hub-2', name: null },
        { id: '', name: null },
        { id: 12, name: null },
        { id: 'x'.repeat(501), name: null },
        { id: 'b.hub-3', name: 'x'.repeat(501) },
        { id: 'b.hub-4' },
        { id: 'b.hub-5', name: 5 },
        { id: 'x'.repeat(500), name: 'y'.repeat(500) },
      ]),
    ).toEqual([
      { id: 'b.hub-1', name: 'Hub one' },
      { id: 'b.hub-2', name: null },
      { id: 'x'.repeat(500), name: 'y'.repeat(500) },
    ]);
    expect(storedHubsNotRead([null, { id: '', name: null }])).toBeUndefined();
    const many = Array.from({ length: HUBS_NOT_READ_MAX + 50 }, (_, i) => ({
      id: `b.hub-${i}`,
      name: null,
    }));
    const kept = storedHubsNotRead(many)!;
    expect(kept).toHaveLength(HUBS_NOT_READ_MAX);
    expect(kept.at(-1)).toEqual({ id: `b.hub-${HUBS_NOT_READ_MAX - 1}`, name: null });
    // Duplicates do not use up the limit.
    const doubled = storedHubsNotRead([
      ...many.slice(0, 10),
      ...many.slice(0, 10),
      ...many.slice(10),
    ])!;
    expect(doubled).toHaveLength(HUBS_NOT_READ_MAX);
  });

  it('loadCursor keeps the other fields and leaves out hubs that are not readable', async () => {
    const storeWith = (value: unknown): BimSourceStore => {
      const store = new BimSourceStore({} as never, 'autodesk_forma');
      (store as unknown as { loadCursorValue: () => Promise<unknown> }).loadCursorValue = () =>
        Promise.resolve(value);
      return store;
    };
    const at = '2026-12-30T06:00:00.000Z';
    expect(await storeWith(undefined).loadCursor()).toEqual({});
    expect(await storeWith([{ id: 'b.hub-1', name: null }]).loadCursor()).toEqual({});
    expect(await storeWith({ projectsListedAt: at, hubsNotRead: 'b.hub-1' }).loadCursor()).toEqual({
      projectsListedAt: at,
    });
    expect(
      await storeWith({
        projectsListedAt: at,
        hubsNotRead: [null, 3, { id: 'b.hub-1' }],
      }).loadCursor(),
    ).toEqual({ projectsListedAt: at });
    expect(
      await storeWith({
        projectsListedAt: at,
        hubsNotRead: [{ id: 'b.hub-1', name: 'Hub one' }, { id: 'b.hub-1', name: 'Again' }, null],
      }).loadCursor(),
    ).toEqual({ projectsListedAt: at, hubsNotRead: [{ id: 'b.hub-1', name: 'Hub one' }] });
  });
});
