import type { LinkingSettings } from '@nexus/shared';
import {
  countDecision,
  decideSite,
  emptyProjectWrites,
  emptySiteResolution,
  type AssetPlacement,
  type ProjectWriteResult,
  type ReportedSite,
  type SiteResolution,
} from './linking.js';
import type {
  AssetPatch,
  AssetTypeRef,
  CatalogueRepository,
  LinkTodoRow,
  NewAssetRow,
  SiteUpsertResult,
  StoredAsset,
  StoredSiteRecord,
  SyncRunRecord,
} from './types.js';
import type { SourceSite } from '../types.js';

/** A `core.source_site` row in memory (positions rounded like `numeric(9,6)`). */
export interface MemorySiteRecord {
  externalId: string;
  name: string | null;
  siteTypeId: string | null;
  siteTypeName: string | null;
  latitude: number | null;
  longitude: number | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  retiredAt: Date | null;
  /** Bumped on every write of a reported field (like the touch trigger on `updated_at`). */
  writes: number;
}

/** A project in memory. The fields after `retired` are set only on projects the sync created (D21-06f). */
export interface MemoryProject {
  id: string;
  name: string;
  retired: boolean;
  locationOrigin?: 'source' | 'admin';
  typeOrigin?: 'source' | 'admin';
  latitude?: number | null;
  longitude?: number | null;
  type?: string | null;
}

/** `numeric(9,6)`: six decimals. */
const round6 = (v: number | undefined): number | null =>
  v === undefined ? null : Math.round(v * 1e6) / 1e6;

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
  readonly projects: MemoryProject[] = [];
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
    into: SiteResolution = emptySiteResolution(),
  ): Promise<SiteResolution> {
    const { projectIdBySite, counts } = into;
    const links = (into.links ??= []);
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
        this.projects.push({
          id,
          name: site.name ?? site.externalId,
          retired: false,
          locationOrigin: 'source',
          typeOrigin: 'source',
          latitude: round6(site.listed?.latitude ?? undefined),
          longitude: round6(site.listed?.longitude ?? undefined),
          type: site.listed?.siteTypeName ?? null,
        });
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
    into.creationsCapped = capped;
    return Promise.resolve(into);
  }

  retireLinksOfRetiredSites(): Promise<number> {
    let retired = 0;
    for (const [id, link] of this.links) {
      if (link.retired || !this.siteRecords.get(id)?.retiredAt) continue;
      link.retired = true;
      retired++;
    }
    return Promise.resolve(retired);
  }

  /** Only a `created` link feeds fields here (as the worker makes them). */
  feedProjectFields(
    _sys: string,
    into: ProjectWriteResult = emptyProjectWrites(),
  ): Promise<ProjectWriteResult> {
    for (const [id, link] of this.links) {
      const site = this.siteRecords.get(id);
      const p = this.projects.find((x) => x.id === link.projectId);
      if (link.method !== 'created' || link.retired || !site || site.retiredAt) continue;
      if (!p || p.retired) continue;
      const position =
        p.locationOrigin === 'source' &&
        site.latitude !== null &&
        (p.latitude !== site.latitude || p.longitude !== site.longitude);
      const type =
        p.typeOrigin === 'source' && site.siteTypeName !== null && p.type !== site.siteTypeName;
      if (position) Object.assign(p, { latitude: site.latitude, longitude: site.longitude });
      if (type) p.type = site.siteTypeName;
      if (position || type) into.ids.push(p.id);
    }
    return Promise.resolve(into);
  }

  retireProjects(
    _sys: string,
    at: Date,
    rule: { max: number; afterHours: number },
    into: ProjectWriteResult = emptyProjectWrites(),
  ): Promise<ProjectWriteResult> {
    for (const [id, link] of this.links) {
      const p = this.projects.find((x) => x.id === link.projectId);
      if (into.ids.length >= rule.max) break;
      if (link.method !== 'created' || !link.retired || !p || p.retired) continue;
      const gone = (site: string | null): boolean => {
        const since = site === null ? null : this.siteRecords.get(site)?.retiredAt;
        return !!since && at.getTime() - since.getTime() >= rule.afterHours * 3_600_000;
      };
      if (!gone(id)) continue;
      const keptBySite = [...this.links].some(
        ([site, l]) =>
          l.projectId === p.id && (!l.retired || (this.siteRecords.has(site) && !gone(site))),
      );
      const keptByEquipment = [...this.assets.values()].some(
        (a) =>
          a.projectId === p.id &&
          !a.retiredAt &&
          a.kind === 'physical' &&
          !gone(a.reportedSite.externalId),
      );
      if (keptBySite || keptByEquipment) continue;
      p.retired = true;
      into.ids.push(p.id);
    }
    return Promise.resolve(into);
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

  // ---- Site records (D21-06e; same rules as the SQL implementation) ----

  /** `core.source_site` by external id. */
  readonly siteRecords = new Map<string, MemorySiteRecord>();

  loadSiteRecords(): Promise<StoredSiteRecord[]> {
    return Promise.resolve(
      [...this.siteRecords.values()].map((r) => ({
        externalId: r.externalId,
        name: r.name,
        retiredAt: r.retiredAt,
        lastSeenAt: r.lastSeenAt,
        firstSeenAt: r.firstSeenAt,
      })),
    );
  }

  upsertSites(_sys: string, sites: readonly SourceSite[], at: Date): Promise<SiteUpsertResult> {
    const result: SiteUpsertResult = { inserted: 0, updated: 0, unchanged: 0, reappeared: 0 };
    for (const site of sites) {
      // The type and the position are written as reported pairs (null clears); an absent name keeps the stored one.
      const reported = {
        siteTypeId: site.siteTypeId ?? null,
        siteTypeName: site.siteTypeName ?? null,
        latitude: round6(site.latitude),
        longitude: round6(site.longitude),
      };
      const row = this.siteRecords.get(site.externalId);
      if (!row) {
        this.siteRecords.set(site.externalId, {
          externalId: site.externalId,
          name: site.name ?? null,
          ...reported,
          firstSeenAt: at,
          lastSeenAt: at,
          retiredAt: null,
          writes: 1,
        });
        result.inserted++;
        continue;
      }
      const name = site.name ?? row.name;
      const differs =
        name !== row.name ||
        reported.siteTypeId !== row.siteTypeId ||
        reported.siteTypeName !== row.siteTypeName ||
        reported.latitude !== row.latitude ||
        reported.longitude !== row.longitude;
      if (differs) {
        Object.assign(row, { name, ...reported });
        row.writes++;
        result.updated++;
      } else {
        result.unchanged++;
      }
      if (row.retiredAt) {
        row.retiredAt = null;
        result.reappeared++;
      }
      row.lastSeenAt = at;
    }
    return Promise.resolve(result);
  }

  loadSiteRetireBaseline(_sys: string, count: number): Promise<Date | undefined> {
    const complete = this.runs
      .filter(
        (r) =>
          r.status !== 'failed' &&
          r.details?.sites?.complete === true &&
          r.details.sites.listed > 0,
      )
      .map((r) => r.startedAt.getTime())
      .sort((a, b) => b - a)
      .slice(0, count);
    return Promise.resolve(
      count < 1 || complete.length < count ? undefined : new Date(complete[count - 1]!),
    );
  }

  retireSites(
    _sys: string,
    externalIds: readonly string[],
    at: Date,
    lastSeenBefore: Date,
  ): Promise<number> {
    let retired = 0;
    for (const id of externalIds) {
      const row = this.siteRecords.get(id);
      // The miss rule again, per row: a site seen since the baseline is never retired.
      if (!row || row.retiredAt || !(row.lastSeenAt < lastSeenBefore)) continue;
      row.retiredAt = at;
      retired++;
      // The site's active link is retired with it (never a project here: `retireProjects`).
      const link = this.links.get(id);
      if (link) link.retired = true;
    }
    return Promise.resolve(retired);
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
