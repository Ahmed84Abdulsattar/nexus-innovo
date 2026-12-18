import {
  runCatalogueSync,
  type CatalogueRepository,
  type SourceAsset,
  type SourceSite,
  type SourceSiteCatalogue,
} from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import { DEFAULT_LINKING_SETTINGS, type CatalogueWarning } from '@nexus/shared';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';

/**
 * QA of D21-06j: the real catalogue sync of the worker for the tests that run it together with the real API
 * (apps/api/test/qa-d21-06j-fixture.ts). It lives here because only apps/worker may import the connectors. The connector is
 * in memory: nothing here calls DATOMS.
 */
export type { CatalogueRepository, SourceAsset, SourceSite, SourceSiteCatalogue };

export const siteOf = (id: string, over: Partial<SourceSite> = {}): SourceSite => ({
  externalId: id,
  name: `Site ${id}`,
  ...over,
});
export const complete = (...sites: (string | SourceSite)[]): SourceSiteCatalogue => ({
  sites: sites.map((s) => (typeof s === 'string' ? siteOf(s) : s)),
  total: sites.length,
  complete: true,
  invalidRows: 0,
  capped: false,
});
export const incomplete = (...sites: (string | SourceSite)[]): SourceSiteCatalogue => ({
  ...complete(...sites),
  total: sites.length + 1,
  complete: false,
});
export const forbidden = (): Error =>
  Object.assign(new Error('HTTP 403'), { kind: 'auth', authScope: 'endpoint', status: 403 });
export const assetOf = (id: string, siteId?: string): SourceAsset => ({
  externalId: id,
  name: `Asset ${id}`,
  sourceTypeName: 'DG Set',
  ...(siteId
    ? {
        sourceSite: { externalId: siteId, name: `Site ${siteId}` },
        reportedSite: { externalId: siteId, name: `Site ${siteId}` },
      }
    : {}),
});

export interface SyncOptions {
  assets?: SourceAsset[] | Error;
  /** When the run starts (its own clock); every later step of the run is one second further. */
  at: Date;
  create?: boolean;
  sourceSystem?: string;
  repo?: CatalogueRepository;
}

export const createRepository = (db: Database): CatalogueRepository =>
  new KyselyCatalogueRepository(db);

/** One run with the stored settings; returns its warnings. */
export async function syncOnce(
  db: Database,
  repo: CatalogueRepository,
  sites: SourceSiteCatalogue | Error,
  options: SyncOptions,
): Promise<CatalogueWarning[]> {
  const warnings: CatalogueWarning[] = [];
  const assets = options.assets ?? [];
  let tick = 0;
  await runCatalogueSync({
    connector: {
      sourceSystem: options.sourceSystem ?? 'datoms',
      listAssets: () =>
        assets instanceof Error
          ? Promise.reject(assets)
          : Promise.resolve({ assets, total: assets.length, complete: true }),
      listSites: () => (sites instanceof Error ? Promise.reject(sites) : Promise.resolve(sites)),
    },
    repo: options.repo ?? repo,
    settings: {
      ...(await loadCatalogueSettings(db)).retire,
      linking: {
        ...DEFAULT_LINKING_SETTINGS,
        createProjectsForNewSites: options.create ?? false,
      },
    },
    onWarning: (w) => warnings.push(w),
    now: () => new Date(options.at.getTime() + 1_000 * tick++),
  });
  return warnings;
}
