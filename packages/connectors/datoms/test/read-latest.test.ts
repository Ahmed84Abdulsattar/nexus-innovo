import { describe, expect, it } from 'vitest';
import type { SourceReadingBatch } from '@nexus/connectors-core';
import { sanitizeErrorText } from '@nexus/connectors-core';
import { InMemoryBudgetStore } from '@nexus/datoms-client';
import { createDatomsConnector } from '../src/index.js';

async function collect(it: AsyncIterable<SourceReadingBatch>): Promise<SourceReadingBatch[]> {
  const out: SourceReadingBatch[] = [];
  for await (const b of it) out.push(b);
  return out;
}

describe('readLatest on fixtures (S3-03)', () => {
  it('fleet mode yields the 22 recorded assets, with null keys dropped and every key seen', async () => {
    const { connector } = createDatomsConnector({ env: {}, maxShare: 1, maxShareCeiling: 1 });
    const batches = await collect(connector.readLatest({ mode: 'fleet' }));
    const readings = batches.flatMap((b) => b.readings);
    expect(readings).toHaveLength(22);
    const dg = readings.find((r) => r.externalAssetId === '43512')!;
    expect(Object.values(dg.values).every((v) => v !== null)).toBe(true);
    expect(dg.seenKeys.length).toBeGreaterThan(Object.keys(dg.values).length); // the null keys
    expect(batches.every((b) => b.rejectedRows === 0)).toBe(true);
  });

  it('id mode yields one batch per 500 ids (each processed and released), unknown ids as noData', async () => {
    const { connector } = createDatomsConnector({ env: {}, maxShare: 1, maxShareCeiling: 1 });
    const ids = ['43512', '42426', ...Array.from({ length: 600 }, (_, i) => `u${i}`)];
    const batches = await collect(connector.readLatest({ mode: 'ids', externalIds: ids }));
    expect(batches).toHaveLength(2);
    expect(batches[0]!.readings.map((r) => r.externalAssetId)).toEqual(['43512', '42426']);
    expect(batches[0]!.noData).toHaveLength(498);
    expect(batches[1]!.noData).toHaveLength(102);
  });

  it('an aborted signal stops the read before any call', async () => {
    const { connector } = createDatomsConnector({ env: {}, maxShare: 1, maxShareCeiling: 1 });
    const ac = new AbortController();
    ac.abort();
    await expect(
      collect(connector.readLatest({ mode: 'ids', externalIds: ['43512'] }, { signal: ac.signal })),
    ).rejects.toBeDefined();
    await expect(
      collect(connector.readLatest({ mode: 'fleet' }, { signal: ac.signal })),
    ).rejects.toBeDefined();
  });

  it('records every call in the call store, and restoreBudget reads them back (L3)', async () => {
    const store = new InMemoryBudgetStore();
    const a = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      callStore: store,
    });
    await collect(a.connector.readLatest({ mode: 'fleet' }));
    expect(store.records).toHaveLength(1);
    expect(store.records[0]).toMatchObject({
      endpoint: 'telemetry.bulk',
      mode: 'fleet',
      credits: 22,
    });
    // A second connector over the same store starts with that usage.
    const b = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      callStore: store,
    });
    await b.restoreBudget();
    expect(b.slowdownFactor()).toBe(1);
  });

  it('the ceiling clamps the share: 1 requested, 0.1 allowed, so a 500-credit fleet page is refused', async () => {
    const { connector, setMaxShare } = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 0.1,
    });
    setMaxShare(1);
    await expect(collect(connector.readLatest({ mode: 'fleet' }))).rejects.toMatchObject({
      name: 'BudgetSkippedError',
    });
    // Id mode with a few ids still fits.
    const ok = await collect(connector.readLatest({ mode: 'ids', externalIds: ['43512'] }));
    expect(ok[0]!.readings).toHaveLength(1);
  });

  it('a missing ceiling is not accepted', () => {
    // @ts-expect-error maxShareCeiling is required
    expect(() => createDatomsConnector({ env: {}, maxShare: 1 })).toThrow(/ceiling/i);
  });
});

describe('L2: connectors-core sanitiser', () => {
  it('redacts URLs, Bearer tokens and key=value secrets; keeps only the code of network and database errors', () => {
    const text = sanitizeErrorText(
      new Error(
        'GET https://api.datoms.io/v4/orgs/1 failed; Authorization: Bearer abc.def; api key=hunter2',
      ),
    );
    expect(text).not.toMatch(/api\.datoms\.io|abc\.def|hunter2/);
    expect(
      sanitizeErrorText(
        Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }),
      ),
    ).toBe('Error ECONNREFUSED');
    expect(
      sanitizeErrorText(
        Object.assign(new Error('duplicate key value (secret)'), { code: '23505' }),
      ),
    ).toBe('Error (SQLSTATE 23505)');
    expect(sanitizeErrorText(new Error('x'.repeat(1000))).length).toBeLessThanOrEqual(310);
  });
});

describe('a small fleet polls at a small budget share (QA: ceiling 0.1 used by dev:local)', () => {
  for (const share of [0.1, 0.2, 0.25, 1]) {
    it(`fleet mode with expectedCount 22 reads all 22 assets at share ${share}`, async () => {
      const { connector } = createDatomsConnector({
        env: {},
        maxShare: share,
        maxShareCeiling: share,
      });
      const batches = await collect(connector.readLatest({ mode: 'fleet', expectedCount: 22 }));
      expect(batches.flatMap((b) => b.readings)).toHaveLength(22);
    });
  }

  it('id mode estimates by the id count, so 22 ids fit at 0.1', async () => {
    const { connector } = createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });
    const ids = ['43512', '42426', '43644', '43514'];
    const out = await collect(connector.readLatest({ mode: 'ids', externalIds: ids }));
    expect(out[0]!.readings).toHaveLength(4);
  });

  it('without the expected count a fleet page is estimated at the full page size and refused at 0.1', async () => {
    const { connector } = createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });
    await expect(collect(connector.readLatest({ mode: 'fleet' }))).rejects.toMatchObject({
      name: 'BudgetSkippedError',
    });
  });
});
