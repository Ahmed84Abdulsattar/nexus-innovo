import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  DatomsEventsWalkIncompleteError,
  InMemoryPageSizeStore,
  type MappedEventsPage,
} from '../src/index.js';
import { fakeFetch, memoryLogger, testConfig, type FakeReply } from './helpers.js';

/**
 * QA of D21-03f security re-check 4 Low-3 (53e306c): `listEvents` checks that events come newest first (ties allowed),
 * within a page and across the pages of one call, also for a resumed walk (`startPage`), and never on an event the
 * mapping dropped as invalid.
 */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const HOUR = 3_600_000;
const WINDOW = { from: new Date(T0 - HOUR), to: new Date(T0) };
const WIN = { from: WINDOW.from.toISOString(), to: WINDOW.to.toISOString() };
/** `min` minutes before the end of the window (plus `ms`). */
const t = (min: number, ms = 0) => new Date(T0 - min * 60_000 + ms).toISOString();

const at = (id: string, generatedAt: string) => ({
  id,
  category: 'fault',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '43512',
  generated_at: generatedAt,
  recorded_at: generatedAt,
  rule_template_name: null,
  message: '',
  rule_params: [],
});

const pageOf = (path: string) => Number(new URL(`https://x${path}`).searchParams.get('page'));

const body = (rows: unknown[], page: number, totalPages: number): FakeReply => ({
  body: {
    success: true,
    data: rows,
    pagination: {
      limit: 1000,
      total: rows.length,
      total_capped: false,
      page,
      total_pages: totalPages,
    },
    window: WIN,
  },
});

function apiWith(fetchImpl: typeof fetch) {
  const { log, lines } = memoryLogger();
  const api = new DatomsApi({
    client: new DatomsClient(testConfig, fetchImpl),
    budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
    pageSizes: new InMemoryPageSizeStore(),
    log,
    now: () => T0,
    sleep: () => Promise.resolve(),
    retry: { random: () => 0.5 },
  });
  return { api, lines };
}

type Page = MappedEventsPage & { attempts: number; readTo: Date; last: boolean };
async function walk(api: DatomsApi, startPage?: number) {
  const pages: Page[] = [];
  try {
    for await (const p of api.listEvents(WINDOW, startPage ? { startPage } : {})) pages.push(p);
    return { pages, error: undefined as unknown };
  } catch (error) {
    return { pages, error };
  }
}

describe('QA re-check 4 Low-3: newest first, also for a resumed walk', () => {
  it('a resumed walk with a tie across its pages and equal times in any id order passes', async () => {
    const f = fakeFetch((c) => {
      const p = pageOf(c.path);
      return p === 3
        ? body([at('a', t(5)), at('z', t(5))], 3, 4)
        : body([at('b', t(5)), at('c', t(9))], 4, 4);
    });
    const { pages, error } = await walk(apiWith(f.impl).api, 3);
    expect(error).toBeUndefined();
    expect(pages.map((p) => p.events.map((e) => e.externalId))).toEqual([
      ['a', 'z'],
      ['b', 'c'],
    ]);
    expect(f.calls.map((c) => pageOf(c.path))).toEqual([3, 4]);
  });

  it('a resumed walk whose second page starts 1 ms newer than its first ended: order_mismatch, pagesRead counted from startPage', async () => {
    const f = fakeFetch((c) => {
      const p = pageOf(c.path);
      return p === 3 ? body([at('a', t(9))], 3, 5) : body([at('b', t(9, 1))], p, 5);
    });
    const { pages, error } = await walk(apiWith(f.impl).api, 3);
    expect(pages).toHaveLength(1);
    expect(error).toBeInstanceOf(DatomsEventsWalkIncompleteError);
    expect(error).toMatchObject({ reason: 'order_mismatch', pagesRead: 1, attempts: 1 });
    // No further page is asked for.
    expect(f.calls).toHaveLength(2);
  });

  it('an event the mapping drops (bad id or bad time) is not part of the order check', async () => {
    const f = fakeFetch(() =>
      body(
        [
          at('a', t(1)),
          // Invalid id, a newer time: dropped by the mapping, so not an order break.
          at('bad id!', t(0)),
          // Unparseable time: dropped too.
          at('b', 'yesterday'),
          at('c', t(5)),
        ],
        1,
        1,
      ),
    );
    const { pages, error } = await walk(apiWith(f.impl).api);
    expect(error).toBeUndefined();
    expect(pages[0]!.events.map((e) => e.externalId)).toEqual(['a', 'c']);
    expect(pages[0]!.invalid).toBe(2);
  });

  it('the log line names the reason and no event text', async () => {
    const f = fakeFetch(() => body([at('a', t(9)), at('SECRET-ID', t(1))], 1, 1));
    const { api, lines } = apiWith(f.impl);
    const { error } = await walk(api);
    expect(error).toMatchObject({ reason: 'order_mismatch', pagesRead: 0 });
    const text = JSON.stringify(lines);
    expect(text).toContain('order_mismatch');
    expect(text).not.toContain('SECRET-ID');
  });
});
