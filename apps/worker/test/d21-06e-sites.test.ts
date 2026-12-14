import type {
  ListAssetsOptions,
  SourceAsset,
  SourceConnector,
  SourceSite,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { describe, expect, it } from 'vitest';
import { scopeConnector } from '../src/jobs/scoped-connector.js';

/**
 * D21-06e, step 5 (security review 2026-12-07): outside prod a live run (`DATOMS_LIVE=true`) reads the site list too,
 * but keeps only the sites of the `poll.subset_external_ids` assets and forces the walk incomplete, so nothing is
 * retired and nothing is created from a site with no assets. No DATOMS call: in-memory connectors only.
 */

const assets: SourceAsset[] = [
  { externalId: 'a1', sourceSite: { externalId: 'S1', name: 'One' } },
  { externalId: 'a2', siteExternalId: 'S2' },
  { externalId: 'a3', sourceSite: { externalId: 'S3', name: 'Three' } },
  { externalId: 'a4', sourceSite: null },
];
const sites: SourceSite[] = [
  { externalId: 'S1', name: 'One' },
  { externalId: 'S2', name: 'Two' },
  { externalId: 'S3', name: 'Three' },
  { externalId: 'S9', name: 'No assets' },
];

function source() {
  const calls = { assets: 0, sites: 0, signals: [] as (AbortSignal | undefined)[] };
  const connector: SourceConnector = {
    sourceSystem: 'datoms',
    listAssets: (o?: ListAssetsOptions) => {
      calls.assets++;
      calls.signals.push(o?.signal);
      return Promise.resolve({ assets, total: assets.length, complete: true });
    },
    listSites: (o) => {
      calls.sites++;
      calls.signals.push(o?.signal);
      const walk: SourceSiteCatalogue = {
        sites,
        total: sites.length,
        complete: true,
        invalidRows: 0,
        capped: false,
      };
      return Promise.resolve(walk);
    },
    readLatest: () => (async function* () {})(),
  };
  return { connector, calls };
}

describe('scopeConnector listSites (non-prod live subset)', () => {
  it('keeps only the sites of the subset assets and forces the walk incomplete', async () => {
    const { connector } = source();
    const scoped = scopeConnector(connector, ['a1', 'a2', 'a4']);
    const walk = await scoped.listSites!();
    expect(walk.sites.map((s) => s.externalId).sort()).toEqual(['S1', 'S2']);
    expect(walk).toMatchObject({ total: 2, complete: false, invalidRows: 0, capped: false });
  });

  it('one asset walk and one site walk per run: the site filter reuses the asset walk the sync reads next', async () => {
    const { connector, calls } = source();
    const ctl = new AbortController();
    const scoped = scopeConnector(connector, ['a3']);
    await scoped.listSites!({ signal: ctl.signal });
    const walk = await scoped.listAssets({ signal: ctl.signal });
    expect(walk).toMatchObject({ assets: [{ externalId: 'a3' }], total: 1, complete: false });
    expect(calls.assets).toBe(1);
    expect(calls.sites).toBe(1);
    expect(calls.signals.every((s) => s === ctl.signal)).toBe(true);
  });

  it('a subset with no sites writes no site; an empty subset none either', async () => {
    const { connector } = source();
    expect((await scopeConnector(connector, ['a4']).listSites!()).sites).toEqual([]);
    expect((await scopeConnector(connector, []).listSites!()).sites).toEqual([]);
  });

  it('a failing asset walk fails the site walk too (no unfiltered fallback)', async () => {
    const { connector, calls } = source();
    const failing: SourceConnector = {
      ...connector,
      listAssets: () => Promise.reject(new Error('asset walk failed')),
    };
    const scoped = scopeConnector(failing, ['a1']);
    await expect(scoped.listSites!()).rejects.toThrow('asset walk failed');
    expect(calls.sites).toBe(0);
  });
});
