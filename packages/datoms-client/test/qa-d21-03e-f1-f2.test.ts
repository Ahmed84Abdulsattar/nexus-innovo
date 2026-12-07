import { describe, expect, it } from 'vitest';
import { mapEventsPage, type MappedEventsPage } from '../src/index.js';
import { fakeFetch, rig, type FakeCall, type FakeReply } from './helpers.js';

/**
 * QA of the D21-03b QA fixes F1 and F2 (commit 4965737), edges the fix's own tests do not cover:
 * - F1: a `window` that is an array, or a pair with an extra key; the flag is only about the `window` key itself.
 * - F2: an empty FIRST page whose total says there are events (`total` 1, `total_pages` 0) is not a complete empty
 *   walk; a later page whose total outgrows its page count ends the walk after the earlier pages were yielded.
 */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOW = { from: new Date(T0 - HOUR), to: new Date(T0) };

const ev = (id: string) => ({
  id,
  category: 'fault',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '43512',
  generated_at: new Date(T0 - MIN).toISOString(),
  recorded_at: new Date(T0 - MIN).toISOString(),
  rule_template_name: null,
  message: '',
  rule_params: [],
});
const pageOf = (call: FakeCall): number =>
  Number(new URL(`https://x${call.path}`).searchParams.get('page'));
const reply = (ids: string[], pagination: Record<string, unknown>): FakeReply => ({
  body: { success: true, data: ids.map(ev), pagination: { limit: 1000, ...pagination } },
});

function eventsRig(handler: Parameters<typeof fakeFetch>[0]) {
  const f = fakeFetch(handler);
  const r = rig(f.impl);
  r.clock.t = T0;
  return { ...r, calls: f.calls };
}

async function walk(r: ReturnType<typeof eventsRig>) {
  const pages: MappedEventsPage[] = [];
  try {
    for await (const p of r.api.listEvents(WINDOW)) pages.push(p);
    return { pages, error: undefined as unknown };
  } catch (error) {
    return { pages, error };
  }
}

describe('QA F1 edges: the window echo flag', () => {
  const page = (body: Record<string, unknown>) =>
    mapEventsPage(
      {
        data: [],
        pagination: { page: 1, limit: 1000, total: 0, total_pages: 0, total_capped: false },
        ...body,
      } as never,
      T0,
    );

  it('an array, a number or false as `window` is unreadable (window_mismatch), never "no echo"', () => {
    for (const w of [[], [WINDOW.from.toISOString(), WINDOW.to.toISOString()], 0, false, '']) {
      expect(page({ window: w })).toMatchObject({ window: undefined, windowUnreadable: true });
    }
  });

  it('a whole pair with an extra key is read normally (the flag is only for an unreadable pair)', () => {
    const p = page({
      window: { from: WINDOW.from.toISOString(), to: WINDOW.to.toISOString(), tz: 'Asia/Kolkata' },
    });
    expect(p.windowUnreadable).toBe(false);
    expect(p.window).toEqual({ from: WINDOW.from, to: WINDOW.to });
  });

  it('a body that is not an object (null, an array) does not throw and has no window flag', () => {
    expect(mapEventsPage(null as never, T0).windowUnreadable).toBe(false);
    expect(mapEventsPage([] as never, T0).windowUnreadable).toBe(false);
  });
});

describe('QA F2 edges: a total that needs more pages than total_pages', () => {
  it('an empty first page with total 1 and total_pages 0 is pages_short, not a complete empty walk', async () => {
    const r = eventsRig(() =>
      reply([], { page: 1, total: 1, total_pages: 0, total_capped: false }),
    );
    const { pages, error } = await walk(r);
    expect(pages).toHaveLength(0);
    expect(error).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_short',
      pagesRead: 0,
    });
    expect(r.calls).toHaveLength(1);
  });

  it('an empty first page with total 0 and total_pages 0 is still a complete empty walk', async () => {
    const r = eventsRig(() =>
      reply([], { page: 1, total: 0, total_pages: 0, total_capped: false }),
    );
    const { pages, error } = await walk(r);
    expect(error).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0]!.events).toHaveLength(0);
  });

  it('a later page whose total outgrew its page count ends the walk after the pages already yielded', async () => {
    const r = eventsRig((call) =>
      pageOf(call) === 1
        ? reply(['a'], { page: 1, total: 2_000, total_pages: 2, total_capped: false })
        : reply(['b'], { page: 2, total: 3_500, total_pages: 2, total_capped: false }),
    );
    const { pages, error } = await walk(r);
    expect(pages.map((p) => p.events.map((e) => e.externalId))).toEqual([['a']]);
    expect(error).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_short',
      pagesRead: 1,
    });
    expect(r.calls).toHaveLength(2);
  });

  it('total exactly 1,000 on one page and 1,001 on two pages are complete', async () => {
    for (const [total, totalPages] of [
      [1_000, 1],
      [1_001, 2],
    ] as const) {
      const r = eventsRig((call) =>
        reply(['x'], { page: pageOf(call), total, total_pages: totalPages, total_capped: false }),
      );
      const { pages, error } = await walk(r);
      expect(error).toBeUndefined();
      expect(pages).toHaveLength(totalPages);
    }
  });
});
