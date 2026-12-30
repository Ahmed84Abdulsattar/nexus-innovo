import { syncNotShownItemSchema } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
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
