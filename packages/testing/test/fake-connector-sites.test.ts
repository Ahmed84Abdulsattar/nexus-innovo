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

  it('a complete walk: total from the rows served', async () => {
    const a = fakeSite({ externalId: '4127', siteTypeName: 'Water Treatment Plant' });
    const b = fakeSite({ externalId: '4130' });
    const c = new FakeConnector({ sites: { pages: [[a], [b]] } });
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

  it('security review L3: a duplicate row never stands in for a missing site (the client rule)', async () => {
    const a = fakeSite({ externalId: 'a' });
    const b = fakeSite({ externalId: 'b' });
    // Default total = rows served (3): the unique sites (2) fall short.
    const dup = await new FakeConnector({ sites: { pages: [[a], [b, a]] } }).listSites!();
    expect(dup).toMatchObject({ total: 3, complete: false });
    expect(dup.sites.map((s) => s.externalId)).toEqual(['a', 'b']);
    // The source says 2, but 3 rows came: still not complete.
    const said2 = await new FakeConnector({ sites: { pages: [[a, b, a]], total: 2 } }).listSites!();
    expect(said2).toMatchObject({ total: 2, complete: false });
  });

  it('security review L4: an incomplete reason passes through and makes the walk incomplete', async () => {
    const out = await new FakeConnector({
      sites: sitesWalk([fakeSite()], { incompleteReason: 'page_mismatch' }),
    }).listSites!();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'page_mismatch' });
    const ok = await new FakeConnector({ sites: sitesWalk([fakeSite()]) }).listSites!();
    expect(ok).not.toHaveProperty('incompleteReason');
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
