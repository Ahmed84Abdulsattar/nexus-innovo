import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  InMemoryCatalogueRepository,
  runCatalogueSync,
  type AssetTypeRef,
} from '@nexus/connectors-core';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  InMemoryPageSizeStore,
  createFixtureConfig,
  createFixtureFetch,
  fixturesDir,
  type RawAssetList,
} from '@nexus/datoms-client';
import { DatomsConnector } from '../src/index.js';

/**
 * QA (D21-07 acceptance 4): fixture walks served by the real fixture server (`createFixtureFetch`, which filters by
 * `lifecycle_status` like DATOMS), through the real DatomsApi + DatomsConnector into the catalogue sync. Each walk
 * is a copy of the default 22-asset recording, written to a temp dir, with one change.
 */
const LIST = 'assets-list-legacy-22.json';
const FLEET = 'bulk-fleet-page1-run1.json';
const DG = '43512';
const GONE = '33850';

interface Recorded {
  meta: Record<string, unknown>;
  body: RawAssetList & { pagination: { total: number } };
}
const original = JSON.parse(readFileSync(join(fixturesDir(), LIST), 'utf8')) as Recorded;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fixture dir with the list changed by `edit`. */
function walkDir(edit: (r: Recorded) => void): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa-d21c-'));
  dirs.push(dir);
  const copy = structuredClone(original);
  edit(copy);
  writeFileSync(join(dir, LIST), JSON.stringify(copy));
  writeFileSync(join(dir, FLEET), readFileSync(join(fixturesDir(), FLEET), 'utf8'));
  return dir;
}
const setLifecycle = (id: string, label: string) => (r: Recorded) => {
  const row = r.body.data.find((a) => String(a.id) === id);
  if (!row) throw new Error(`no ${id} in fixture`);
  row.lifecycle_status = label;
};

function connectorFor(dir: string): { connector: DatomsConnector; paths: string[] } {
  const paths: string[] = [];
  const inner = createFixtureFetch(dir, { assetList: LIST, fleet: FLEET });
  const spy = ((input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    paths.push(u.pathname.replace(/^.*\/orgs\/[^/]+/, '') + u.search);
    return inner(input, init);
  }) as typeof fetch;
  const api = new DatomsApi({
    client: new DatomsClient(createFixtureConfig(), spy),
    budget: new BudgetTracker({ fleetSize: 22, maxShare: 1, maxShareCeiling: 1 }),
    pageSizes: new InMemoryPageSizeStore(),
  });
  return { connector: new DatomsConnector(api), paths };
}

const types: AssetTypeRef[] = [{ id: 'generic', code: 'generic', sourceNames: [] }];
const settings = { retireAfterMisses: 2, retireMaxFraction: 0.05 };

describe('QA D21-07: fixture walks where an asset turns inactive', () => {
  const repo = new InMemoryCatalogueRepository(types);
  let clock = Date.parse('2026-12-04T10:00:00Z');
  const sync = (dir: string) => {
    const { connector, paths } = connectorFor(dir);
    return runCatalogueSync({
      connector,
      repo,
      settings,
      now: () => new Date((clock += 60_000)),
    }).then((r) => ({ ...r, paths }));
  };
  const active = walkDir(() => undefined);
  const inactive = walkDir(setLifecycle(DG, 'inactive'));

  it('the fixture server leaves the deactivated asset out of the default list, and in with lifecycle_status=all', async () => {
    const f = createFixtureFetch(inactive, { assetList: LIST, fleet: FLEET });
    const def = (await (
      await f('https://api.datoms.io/v4/orgs/0/assets?page=1&limit=1000')
    ).json()) as RawAssetList;
    const all = (await (
      await f('https://api.datoms.io/v4/orgs/0/assets?page=1&limit=1000&lifecycle_status=all')
    ).json()) as RawAssetList;
    expect(def.data.map((a) => String(a.id))).not.toContain(DG);
    expect(all.data.map((a) => String(a.id))).toContain(DG);
    expect(all.data).toHaveLength(22);
  });

  it('first walk: all 22 inserted; the DG gets a project (as an admin would link it)', async () => {
    const r = await sync(active);
    expect(r.details).toMatchObject({ seen: 22, inserted: 22, complete: true });
    expect(r.paths.every((p) => p.includes('lifecycle_status=all'))).toBe(true);
    repo.assets.get(DG)!.projectId = 'project-1';
  });

  it('the asset turns inactive: it stays (not retired, no miss), keeps its project, label stored as reported', async () => {
    for (let n = 0; n < 4; n++) {
      const r = await sync(inactive);
      expect(r.details).toMatchObject({ seen: 22, complete: true, missed: 0, retired: 0 });
    }
    expect(repo.assets.get(DG)).toMatchObject({
      retiredAt: null,
      projectId: 'project-1',
      sourceLifecycleStatus: 'inactive',
    });
  });

  it('a truncated walk (total says 22, 21 rows; the deactivated DG and one more missing) retires nothing', async () => {
    const truncated = walkDir((r) => {
      setLifecycle(DG, 'inactive')(r);
      r.body.data = r.body.data.filter((a) => String(a.id) !== GONE);
    });
    for (let n = 0; n < 3; n++) {
      const r = await sync(truncated);
      expect(r.details).toMatchObject({ complete: false, retired: 0, missed: 0 });
    }
    expect(repo.assets.get(GONE)!.retiredAt).toBeNull();
    expect(repo.assets.get(DG)!.retiredAt).toBeNull();
  });

  it('reactivation flips it back to active, same row, same project', async () => {
    const id = repo.assets.get(DG)!.id;
    const r = await sync(active);
    expect(r.details).toMatchObject({ updated: 1, retired: 0 });
    expect(repo.assets.get(DG)).toMatchObject({
      id,
      retiredAt: null,
      projectId: 'project-1',
      sourceLifecycleStatus: 'active',
    });
  });

  it('an asset missing from two COMPLETE walks is retired (one asset of 22 is under the 5% cap)', async () => {
    const without = walkDir((r) => {
      r.body.data = r.body.data.filter((a) => String(a.id) !== GONE);
      r.body.pagination.total = r.body.data.length;
    });
    expect((await sync(without)).details).toMatchObject({ complete: true, missed: 1, retired: 0 });
    expect(repo.assets.get(GONE)!.retiredAt).toBeNull();
    expect((await sync(without)).details).toMatchObject({ complete: true, retired: 1 });
    expect(repo.assets.get(GONE)!.retiredAt).toBeInstanceOf(Date);
    expect(repo.assets.get(DG)!.retiredAt).toBeNull();
  });
});
