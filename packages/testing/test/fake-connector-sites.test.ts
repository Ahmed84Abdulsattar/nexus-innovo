import { describe, expect, it } from 'vitest';
import type { SourceConnector } from '@nexus/connectors-core';
import { FakeConnector, fakeSite, fakeSourceError, sitesWalk } from '../src/index.js';

/**
 * D21-06c: scripted site walks on the fake connector (complete, incomplete, capped, 403 endpoint-scoped, 429, 401,
 * abort between pages), so worker tests never need the client package.
 */

describe('FakeConnector.listSites', () => {
  it('has no listSites without a sites script (a source without a site list)', () => {
    const c: SourceConnector = new FakeConnector();
    expect(c.listSites).toBeUndefined();
  });

  it('a complete walk: unique sites, total from the sites served', async () => {
    const a = fakeSite({ externalId: '4127', siteTypeName: 'Water Treatment Plant' });
    const b = fakeSite({ externalId: '4130' });
    const c = new FakeConnector({ sites: { pages: [[a], [b, a]] } });
    const out = await c.listSites!();
    expect(out).toEqual({
      sites: [a, b],
      total: 2,
      invalidRows: 0,
      capped: false,
      complete: true,
    });
    expect(c.siteCalls).toBe(2);
    expect(c.siteReads).toEqual([{ pages: 2 }]);
  });

  it('incomplete: invalid rows, fewer sites than the total, capped, or forced', async () => {
    const s = fakeSite();
    const cases = [
      sitesWalk([s], { invalidRows: 1 }),
      sitesWalk([s], { total: 2 }),
      sitesWalk([s], { capped: true }),
      sitesWalk([s], { complete: false }),
    ];
    for (const walk of cases) {
      const out = await new FakeConnector({ sites: walk }).listSites!();
      expect(out.complete).toBe(false);
      expect(out.sites).toEqual([s]);
    }
  });

  it('errors shaped like the client: 403 endpoint-scoped, 401 global, 429, budget skip', async () => {
    const forbidden = new FakeConnector({ sites: fakeSourceError('forbidden', 'sites.list') });
    await expect(forbidden.listSites!()).rejects.toMatchObject({
      name: 'DatomsApiError',
      status: 403,
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: 'sites.list',
    });
    expect(forbidden.siteReads).toEqual([{ pages: 0, error: 'DatomsApiError' }]);
    expect(forbidden.siteCalls).toBe(1);
    await expect(
      new FakeConnector({ sites: fakeSourceError('unauthorized', 'sites.list') }).listSites!(),
    ).rejects.toMatchObject({ authScope: 'all', status: 401 });
    await expect(
      new FakeConnector({ sites: fakeSourceError('rate_limited', 'sites.list') }).listSites!(),
    ).rejects.toMatchObject({ kind: 'rate_limited', endpoint: 'sites.list' });
    await expect(
      new FakeConnector({ sites: fakeSourceError('budget_skipped') }).listSites!(),
    ).rejects.toMatchObject({ name: 'BudgetSkippedError' });
  });

  it('an error after some pages: the pages before it were requests too', async () => {
    const c = new FakeConnector({
      sites: { pages: [[fakeSite()], fakeSourceError('server', 'sites.list')] },
    });
    await expect(c.listSites!()).rejects.toMatchObject({ status: 502 });
    expect(c.siteReads).toEqual([{ pages: 1, error: 'DatomsApiError' }]);
    expect(c.siteCalls).toBe(2);
  });

  it('a list of walks is answered in order, the last one repeating; a function gets the call number', async () => {
    const s = fakeSite();
    const c = new FakeConnector({
      sites: [fakeSourceError('forbidden', 'sites.list'), sitesWalk([s])],
    });
    await expect(c.listSites!()).rejects.toMatchObject({ status: 403 });
    expect((await c.listSites!()).sites).toEqual([s]);
    expect((await c.listSites!()).sites).toEqual([s]);
    const calls: number[] = [];
    const f = new FakeConnector({
      sites: (call) => {
        calls.push(call);
        return sitesWalk([]);
      },
    });
    await f.listSites!();
    await f.listSites!();
    expect(calls).toEqual([1, 2]);
    expect(() => new FakeConnector({ sites: [] })).toThrow(RangeError);
  });

  it('the abort signal is honoured before every page', async () => {
    const ctrl = new AbortController();
    const c = new FakeConnector({
      sites: () => ({
        pages: [
          [fakeSite()],
          // Reading this page aborts the next one.
          [fakeSite()],
          [fakeSite()],
        ],
      }),
    });
    const p = c.listSites!({ signal: ctrl.signal });
    ctrl.abort(new Error('leader lost'));
    await expect(p).rejects.toThrow('leader lost');
    expect(c.siteCalls).toBeLessThan(3);
    await expect(c.listSites!({ signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it('the caller gets copies: changing a result does not change the script', async () => {
    const s = fakeSite({ externalId: 'x', name: 'Before' });
    const c = new FakeConnector({ sites: sitesWalk([s]) });
    const first = await c.listSites!();
    first.sites[0]!.name = 'After';
    expect((await c.listSites!()).sites[0]!.name).toBe('Before');
  });
});
