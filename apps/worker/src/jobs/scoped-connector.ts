import type {
  ListAssetsOptions,
  SourceCatalogue,
  SourceConnector,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';

/**
 * A connector whose catalogue walk is limited to `subset` (L7; non-prod live runs, docs/07 section 4 item 23). The walk
 * is then marked INCOMPLETE: the assets outside the list are not "missing" and must never be retired by the safe-retire
 * rule.
 *
 * The site list (D21-06e, security review 2026-12-07) is limited the same way: only the sites that the subset's assets
 * name (`sourceSite`, else `siteExternalId`) are kept, and the walk is forced INCOMPLETE, so no site is ever retired
 * and nothing is created from a site with no assets. The site list is read first by the catalogue sync, so the asset
 * walk it needs for the filter is read then and kept for the sync's own `listAssets`: still ONE asset walk and ONE
 * site walk per run (no extra call). Make one scoped connector per run (the catalogue job does): the asset walk is
 * kept for the life of this object.
 */
export function scopeConnector(
  connector: SourceConnector,
  subset: readonly string[],
): SourceConnector {
  const keep = new Set(subset);
  let assetWalk: Promise<SourceCatalogue> | undefined;
  const walkAssets = (options?: ListAssetsOptions): Promise<SourceCatalogue> =>
    (assetWalk ??= connector.listAssets(options));

  const scoped: SourceConnector = {
    sourceSystem: connector.sourceSystem,
    readLatest: (scope, options) => connector.readLatest(scope, options),
    async listAssets(options): Promise<SourceCatalogue> {
      const walk = await walkAssets(options);
      const assets = walk.assets.filter((a) => keep.has(a.externalId));
      return { ...walk, assets, total: assets.length, complete: false };
    },
  };
  const listSites = connector.listSites?.bind(connector);
  if (listSites) {
    scoped.listSites = async (options): Promise<SourceSiteCatalogue> => {
      const assets = await walkAssets(options);
      const siteIds = new Set<string>();
      for (const a of assets.assets) {
        if (!keep.has(a.externalId)) continue;
        const id = a.sourceSite?.externalId ?? a.siteExternalId;
        if (id !== undefined) siteIds.add(id);
      }
      const walk = await listSites(options);
      const sites = walk.sites.filter((s) => siteIds.has(s.externalId));
      return { ...walk, sites, total: sites.length, complete: false };
    };
  }
  return scoped;
}
