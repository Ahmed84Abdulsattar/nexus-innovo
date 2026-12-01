import type { LinkingSettings } from '@nexus/shared';
import {
  countDecision,
  decideSite,
  emptySiteLinkCounts,
  type AssetPlacement,
  type MadeLink,
  type ReportedSite,
  type SiteResolution,
} from './linking.js';
import type {
  AssetPatch,
  AssetTypeRef,
  CatalogueRepository,
  LinkTodoRow,
  NewAssetRow,
  StoredAsset,
  SyncRunRecord,
} from './types.js';

/** An in-memory `CatalogueRepository` for tests and local runs. Same semantics as the SQL one. */
export class InMemoryCatalogueRepository implements CatalogueRepository {
  readonly assets = new Map<string, StoredAsset>();
  readonly todos = new Map<string, LinkTodoRow>();
  readonly runs: SyncRunRecord[] = [];
  private seq = 0;

  constructor(readonly types: AssetTypeRef[]) {}

  loadAssetTypes(): Promise<AssetTypeRef[]> {
    return Promise.resolve(this.types);
  }

  loadAssets(): Promise<StoredAsset[]> {
    return Promise.resolve(
      [...this.assets.values()].map((a) => ({
        ...a,
        reportedSite: { ...a.reportedSite },
        nameplateColumns: { ...a.nameplateColumns },
      })),
    );
  }

  insertAssets(_sys: string, rows: NewAssetRow[]): Promise<void> {
    for (const r of rows) {
      if (this.assets.has(r.externalId)) throw new Error(`duplicate asset ${r.externalId}`);
      this.assets.set(r.externalId, {
        id: `asset-${++this.seq}`,
        externalId: r.externalId,
        name: r.name,
        sourceTypeName: r.sourceTypeName,
        assetTypeId: r.assetTypeId,
        projectId: r.projectId,
        nameplate: r.nameplate,
        sourceCreatedAt: r.sourceCreatedAt,
        kind: r.kind ?? 'physical',
        sourceLifecycleStatus: r.sourceLifecycleStatus,
        reportedSite: { ...r.reportedSite },
        nameplateColumns: { ...r.nameplateColumns },
        retiredAt: null,
        lastSeenAt: r.seenAt,
      });
    }
    return Promise.resolve();
  }

  updateAssets(patches: AssetPatch[]): Promise<void> {
    for (const p of patches) {
      const a = this.assets.get(p.externalId);
      if (!a) throw new Error(`no asset ${p.externalId}`);
      if (p.name !== undefined) a.name = p.name;
      if (p.sourceTypeName !== undefined) a.sourceTypeName = p.sourceTypeName;
      if (p.assetTypeId !== undefined) a.assetTypeId = p.assetTypeId;
      if (p.nameplate !== undefined) a.nameplate = p.nameplate;
      if (p.sourceCreatedAt !== undefined) a.sourceCreatedAt = p.sourceCreatedAt;
      if (p.kind !== undefined) a.kind = p.kind;
      if (p.sourceLifecycleStatus !== undefined) a.sourceLifecycleStatus = p.sourceLifecycleStatus;
      if (p.reportedSite !== undefined) a.reportedSite = { ...p.reportedSite };
      if (p.nameplateColumns !== undefined) a.nameplateColumns = { ...p.nameplateColumns };
    }
    return Promise.resolve();
  }

  loadRetireBaseline(_sys: string, count: number): Promise<Date | undefined> {
    const complete = this.runs
      .filter((r) => r.status !== 'failed' && r.details?.complete === true)
      .map((r) => r.startedAt.getTime())
      .sort((a, b) => b - a)
      .slice(0, count);
    return Promise.resolve(complete.length < count ? undefined : new Date(complete[count - 1]!));
  }

  markSeen(_sys: string, ids: string[], at: Date): Promise<void> {
    for (const id of ids) {
      const a = this.assets.get(id);
      if (!a) continue;
      a.lastSeenAt = at;
      a.retiredAt = null;
    }
    return Promise.resolve();
  }

  retire(_sys: string, ids: string[], at: Date): Promise<void> {
    for (const id of ids) {
      const a = this.assets.get(id);
      if (a) a.retiredAt = at;
    }
    return Promise.resolve();
  }

  // ---- Site linking (same rules as the SQL implementation; the decision itself is `decideSite`) ----

  /** Projects of the in-memory world (a test adds them). */
  readonly projects: { id: string; name: string; retired: boolean }[] = [];
  /** Active links by site external id. */
  readonly links = new Map<string, { projectId: string; retired: boolean; method: string }>();
  /** Site to-dos by site external id. */
  readonly siteTodos = new Map<string, { reason: string; suggestedProjectId: string | null }>();
  /** Opened periods: an asset is never placed twice, and never again after one was closed. */
  readonly periods: { externalId: string; projectId: string }[] = [];

  resolveSites(
    _sys: string,
    sites: readonly ReportedSite[],
    settings: LinkingSettings,
    _at: Date,
  ): Promise<SiteResolution> {
    const projectIdBySite = new Map<string, string>();
    const counts = emptySiteLinkCounts();
    const links: MadeLink[] = [];
    const pendingNames = new Map<string, number>();
    for (const site of sites) {
      if (!site.name?.trim() || this.links.has(site.externalId)) continue;
      const n = site.name.trim().toLowerCase();
      pendingNames.set(n, (pendingNames.get(n) ?? 0) + 1);
    }
    let created = 0;
    let capped = 0;
    const norm = (v: string): string => v.trim().replace(/\s+/g, ' ').toLowerCase();
    for (const site of sites) {
      const link = this.links.get(site.externalId);
      const name = site.name?.trim() ? norm(site.name) : null;
      const candidates = name
        ? this.projects.filter((p) => !p.retired && norm(p.name) === name)
        : [];
      let decision = decideSite(
        site,
        {
          ...(link
            ? {
                activeLink: {
                  projectId: link.projectId,
                  projectRetired:
                    this.projects.find((p) => p.id === link.projectId)?.retired ?? false,
                  linkRetired: link.retired,
                },
              }
            : {}),
          firstSighting: !this.siteTodos.has(site.externalId),
          duplicatePending: name !== null && (pendingNames.get(name) ?? 0) > 1,
          nameCandidates: candidates.map((c) => ({
            projectId: c.id,
            blockedBySameSource: [...this.links.values()].some((l) => l.projectId === c.id),
          })),
        },
        settings,
      );
      if (decision.kind === 'create' && created >= settings.maxProjectsCreatedPerRun) {
        decision = { kind: 'todo', reason: 'site_not_linked' };
        capped++;
      }
      countDecision(counts, decision);
      if (decision.kind === 'identity') {
        if (link) link.retired = false;
        projectIdBySite.set(site.externalId, decision.projectId);
      } else if (decision.kind === 'auto_link') {
        this.links.set(site.externalId, {
          projectId: decision.projectId,
          retired: false,
          method: 'auto_name',
        });
        links.push({
          siteExternalId: site.externalId,
          projectId: decision.projectId,
          method: 'auto_name',
        });
        projectIdBySite.set(site.externalId, decision.projectId);
      } else if (decision.kind === 'create') {
        const id = `project-${++this.seq}`;
        this.projects.push({ id, name: site.name ?? site.externalId, retired: false });
        created++;
        this.links.set(site.externalId, { projectId: id, retired: false, method: 'created' });
        links.push({ siteExternalId: site.externalId, projectId: id, method: 'created' });
        projectIdBySite.set(site.externalId, id);
      } else {
        this.siteTodos.set(site.externalId, {
          reason: decision.reason,
          suggestedProjectId: decision.suggestedProjectId ?? null,
        });
      }
    }
    return Promise.resolve({ projectIdBySite, counts, links, creationsCapped: capped });
  }

  placeAssets(_sys: string, placements: readonly AssetPlacement[]): Promise<number> {
    let placed = 0;
    for (const p of placements) {
      const a = this.assets.get(p.externalId);
      if (!a || a.projectId !== null || a.retiredAt) continue;
      if (this.periods.some((x) => x.externalId === p.externalId)) continue;
      a.projectId = p.projectId;
      this.periods.push({ externalId: p.externalId, projectId: p.projectId });
      placed++;
    }
    return Promise.resolve(placed);
  }

  addLinkTodos(_sys: string, rows: LinkTodoRow[]): Promise<void> {
    for (const r of rows) {
      const key = `${r.entityType}\u0000${r.externalId}`;
      if (!this.todos.has(key)) this.todos.set(key, r);
    }
    return Promise.resolve();
  }

  writeSyncRun(_sys: string, run: SyncRunRecord): Promise<void> {
    this.runs.push(run);
    return Promise.resolve();
  }
}
