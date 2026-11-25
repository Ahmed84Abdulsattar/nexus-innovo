import type { SourceCatalogue, SourceConnector } from '@nexus/connectors-core';

/**
 * A connector whose catalogue walk is limited to `subset` (L7). The walk is then marked INCOMPLETE:
 * the assets outside the list are not "missing" and must never be retired by the safe-retire rule.
 */
export function scopeConnector(
  connector: SourceConnector,
  subset: readonly string[],
): SourceConnector {
  const keep = new Set(subset);
  return {
    sourceSystem: connector.sourceSystem,
    readLatest: (scope, options) => connector.readLatest(scope, options),
    async listAssets(options): Promise<SourceCatalogue> {
      const walk = await connector.listAssets(options);
      const assets = walk.assets.filter((a) => keep.has(a.externalId));
      return { ...walk, assets, total: assets.length, complete: false };
    },
  };
}
