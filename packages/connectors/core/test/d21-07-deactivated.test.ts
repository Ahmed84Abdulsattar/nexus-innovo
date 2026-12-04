import { describe, expect, it } from 'vitest';
import {
  InMemoryCatalogueRepository,
  runCatalogueSync,
  type AssetTypeRef,
  type CatalogueSettings,
  type SourceAsset,
  type SourceCatalogue,
} from '../src/index.js';

/**
 * D21-07 (Q80, answered by Ahmed 2026-12-04): deactivated assets are kept, marked as reported. The source lists them
 * (DATOMS `lifecycle_status=all`), so they are in every complete walk and the safe-retire rule (2 complete misses,
 * at most 5% per sync) only ever retires assets that truly disappear (deleted in the source).
 */

const settings: CatalogueSettings = { retireAfterMisses: 2, retireMaxFraction: 0.05 };
const types: AssetTypeRef[] = [
  { id: 't-dg', code: 'diesel_generator', sourceNames: ['DG Set'] },
  { id: 't-gen', code: 'generic', sourceNames: [] },
];

const asset = (id: string, lifecycleStatus = 'active'): SourceAsset => ({
  externalId: id,
  name: `Asset ${id}`,
  sourceTypeName: 'DG Set',
  lifecycleStatus,
});
const fleet = (n: number, inactive: readonly string[] = []): SourceAsset[] =>
  Array.from({ length: n }, (_, k) => String(k + 1)).map((id) =>
    asset(id, inactive.includes(id) ? 'inactive' : 'active'),
  );
const walk = (assets: SourceAsset[]): SourceCatalogue => ({
  assets,
  total: assets.length,
  complete: true,
});

function rig(walks: SourceCatalogue[]) {
  const repo = new InMemoryCatalogueRepository(types);
  let i = 0;
  let clock = Date.parse('2026-12-04T10:00:00Z');
  const run = () =>
    runCatalogueSync({
      connector: {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve(walks[Math.min(i++, walks.length - 1)]!),
      },
      repo,
      settings,
      now: () => new Date((clock += 1000)),
    });
  return { repo, run };
}

describe('D21-07: deactivated assets are kept', () => {
  it('an asset that becomes deactivated is never retired, however many walks pass', async () => {
    const { repo, run } = rig([walk(fleet(40)), walk(fleet(40, ['7']))]);
    await run();
    for (let n = 0; n < 4; n++) {
      const r = await run();
      expect(r.details).toMatchObject({ complete: true, missed: 0, retired: 0 });
    }
    expect(repo.assets.get('7')).toMatchObject({
      retiredAt: null,
      sourceLifecycleStatus: 'inactive',
    });
  });

  it('it flips back to active when the source reactivates it', async () => {
    const { repo, run } = rig([
      walk(fleet(40)),
      walk(fleet(40, ['7'])),
      walk(fleet(40, ['7'])),
      walk(fleet(40)),
    ]);
    await run();
    await run();
    expect(repo.assets.get('7')!.sourceLifecycleStatus).toBe('inactive');
    expect((await run()).details.updated).toBe(0); // unchanged while it stays deactivated
    const back = await run();
    expect(back.details.updated).toBe(1);
    expect(repo.assets.get('7')).toMatchObject({
      retiredAt: null,
      sourceLifecycleStatus: 'active',
    });
  });

  it('a new asset that is already deactivated is inserted as reported', async () => {
    const { repo, run } = rig([walk(fleet(3, ['2']))]);
    expect((await run()).details.inserted).toBe(3);
    expect(repo.assets.get('2')).toMatchObject({
      sourceLifecycleStatus: 'inactive',
      retiredAt: null,
    });
  });

  it('an asset missing from the walk (deleted in the source) is still retired after 2 complete walks', async () => {
    const all = fleet(40, ['7']);
    const without = all.filter((a) => a.externalId !== '9');
    const { repo, run } = rig([walk(all), walk(without)]);
    await run();
    expect((await run()).details).toMatchObject({ missed: 1, retired: 0 });
    expect((await run()).details).toMatchObject({ retired: 1 });
    expect(repo.assets.get('9')!.retiredAt).toBeInstanceOf(Date);
    expect(repo.assets.get('7')).toMatchObject({
      retiredAt: null,
      sourceLifecycleStatus: 'inactive',
    });
  });

  it('an asset retired before (when the walk listed active assets only) comes back when it reappears deactivated', async () => {
    const { repo, run } = rig([
      walk(fleet(40)),
      walk(fleet(40).filter((a) => a.externalId !== '7')), // the old walk: deactivated assets were left out
      walk(fleet(40).filter((a) => a.externalId !== '7')),
      walk(fleet(40, ['7'])), // the walk with lifecycle_status=all
    ]);
    await run();
    await run();
    await run();
    expect(repo.assets.get('7')!.retiredAt).toBeInstanceOf(Date);
    const r = await run();
    expect(r.details.reappeared).toBe(1);
    expect(repo.assets.get('7')).toMatchObject({
      retiredAt: null,
      sourceLifecycleStatus: 'inactive',
    });
  });
});
