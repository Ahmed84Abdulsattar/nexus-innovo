import { describe, expect, it } from 'vitest';
import { DatomsHttp } from '../src/http.js';
import { fakeFetch, rig, syntheticRows, testConfig } from './helpers.js';

const credits = { 'X-RateLimit-Unit': 'asset-read-credits', 'X-RateLimit-Limit': '2000' };

describe('L2: only a safe upstream error code is kept, never the message', () => {
  const reply = (code: unknown, message: string) =>
    new DatomsHttp(testConfig, (() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: false, error: { code, message } }), {
          status: 400,
        }),
      )) as typeof fetch).request('GET', '/assets');

  it('keeps a code like PAGE_RESPONSE_TOO_LARGE and drops the message', async () => {
    const res = await reply('PAGE_RESPONSE_TOO_LARGE', 'secret token=abc in message');
    expect(res.error).toEqual({ code: 'PAGE_RESPONSE_TOO_LARGE' });
  });

  it('drops a code that is not 1-64 upper-case letters, digits or underscores', async () => {
    for (const bad of [
      'lower',
      'WITH SPACE',
      'X'.repeat(65),
      'Bearer abc',
      '',
      5,
      null,
      { a: 1 },
    ]) {
      const res = await reply(bad, 'm');
      expect(res.error).toEqual({});
    }
  });
});

describe('L6: the fleet walk has a page cap and stops on an empty page', () => {
  it('an empty page ends the walk, whatever total_pages says', async () => {
    const f = fakeFetch((call) => {
      const { page = 1 } = call.body as { page?: number };
      return {
        body: {
          success: true,
          data: page === 1 ? syntheticRows(3) : [],
          pagination: { total: 100_000, page, limit: 500, total_pages: 200 },
        },
        headers: credits,
      };
    });
    const { api } = rig(f.impl);
    const pages: number[] = [];
    for await (const p of api.walkFleet()) pages.push(p.readings.length);
    expect(pages).toEqual([3, 0]);
    expect(f.calls).toHaveLength(2);
  });

  it('a server that always reports more pages is cut off at the page cap', async () => {
    const f = fakeFetch((call) => {
      const { page = 1 } = call.body as { page?: number };
      return {
        body: {
          success: true,
          data: syntheticRows(1),
          pagination: { total: 10_000_000, page, limit: 500, total_pages: 20_000 },
        },
        headers: credits,
      };
    });
    const { api } = rig(f.impl);
    let n = 0;
    for await (const page of api.walkFleet()) n += page.readings.length > 0 ? 1 : 1;
    // 20,000 assets / 500 per page = 40 pages, plus 2.
    expect(n).toBe(42);
  });
});
