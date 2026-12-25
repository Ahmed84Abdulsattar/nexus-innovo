import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ModuleKey,
  ModuleSummary,
  ProjectModule,
  ProjectModules,
  ProjectOverview,
} from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
import { PROJECTS_REPOSITORY, type ProjectsRepository } from '../projects/projects.repository.js';
import { countsForLive, isStale, liveFields, visibleFeeds, type ModuleFeed } from './freshness.js';
import { MODULE_NAMES, MODULE_TAB_ORDER } from './module-catalogue.js';
import { MODULE_SUMMARY_PROVIDERS, type ModuleSummaryProvider } from './module-summaries.js';
import { MODULES_REPOSITORY, type ModulesRepository } from './modules.repository.js';

/** The length bound of the header's text fields (`projectOverviewHeaderSchema`): one long stored value cannot fail the answer. */
const MAX_HEADER_TEXT = 600;
const clip = (value: string | null): string | null =>
  value === null ? null : value.slice(0, MAX_HEADER_TEXT);

interface Listing {
  feeds: ModuleFeed[];
  staleAfterSeconds: number;
}

/**
 * The modules list and the overview of one project (05 section 7.1). Stale and live are worked out here, on every
 * request, from the times the worker stored; nothing is cached and nothing is written.
 */
@Injectable()
export class ModulesService {
  private readonly logger = new Logger('Modules');
  private readonly missingLogged = new Set<ModuleKey>();

  constructor(
    @Inject(MODULES_REPOSITORY) private readonly repository: ModulesRepository,
    @Inject(PROJECTS_REPOSITORY) private readonly projects: ProjectsRepository,
    @Inject(MODULE_SUMMARY_PROVIDERS) private readonly providers: readonly ModuleSummaryProvider[],
  ) {}

  /**
   * The feeds the caller may see, in tab order (then by source name): the row is not retired, the module's flag is
   * on and the caller holds its permission. Null when the project is not found or out of scope.
   */
  private async listing(access: AccessContext, projectId: string): Promise<Listing | null> {
    const [rules, feeds] = await Promise.all([
      this.repository.rules(),
      this.repository.feeds(access, projectId),
    ]);
    if (feeds === null) return null;
    const order = (key: ModuleKey): number => MODULE_TAB_ORDER.indexOf(key);
    const visible = visibleFeeds(feeds, rules.flags, access.permissions).sort(
      (a, b) =>
        order(a.moduleKey) - order(b.moduleKey) ||
        (a.sourceName < b.sourceName ? -1 : a.sourceName > b.sourceName ? 1 : 0) ||
        (a.sourceSystem < b.sourceSystem ? -1 : a.sourceSystem > b.sourceSystem ? 1 : 0),
    );
    return { feeds: visible, staleAfterSeconds: rules.staleAfterSeconds };
  }

  private toModules({ feeds, staleAfterSeconds }: Listing): ProjectModule[] {
    return feeds.map((feed) => ({
      key: feed.moduleKey,
      name: MODULE_NAMES[feed.moduleKey],
      sourceSystem: feed.sourceSystem,
      sourceName: feed.sourceName,
      feedKind: feed.feedKind,
      lastDataAt: feed.lastDataAt,
      stale: isStale(feed, staleAfterSeconds),
      countsForLive: countsForLive(feed),
    }));
  }

  async modules(access: AccessContext, projectId: string): Promise<ProjectModules | null> {
    const listing = await this.listing(access, projectId);
    if (listing === null) return null;
    const live = liveFields(listing.feeds, listing.staleAfterSeconds);
    return {
      projectId: projectId.toLowerCase(),
      generatedAt: new Date().toISOString(),
      live: live.live,
      lastDataAt: live.lastDataAt,
      modules: this.toModules(listing),
    };
  }

  async overview(access: AccessContext, projectId: string): Promise<ProjectOverview | null> {
    const [project, listing] = await Promise.all([
      this.projects.find(access, projectId),
      this.listing(access, projectId),
    ]);
    if (project === null || listing === null) return null;

    const keys = [...new Set(listing.feeds.map((f) => f.moduleKey))];
    const entries = await Promise.all(
      keys.map(async (key): Promise<[ModuleKey, ModuleSummary]> => {
        const feeds = listing.feeds.filter((f) => f.moduleKey === key);
        return [key, await this.summary(access, project.id, key, feeds)];
      }),
    );
    return {
      project: {
        id: project.id,
        name: project.name,
        code: project.code,
        state: project.state,
        district: project.district,
        emirate: project.emirate,
        clientName: clip(project.clientName),
        consultantName: clip(project.consultantName),
        managerName: clip(project.managerName),
        latitude: project.latitude,
        longitude: project.longitude,
        equipmentCount: project.equipmentCount,
        // From the same rows as `modules` below, so one answer never disagrees with itself.
        ...liveFields(listing.feeds, listing.staleAfterSeconds),
      },
      modules: this.toModules(listing),
      summaries: Object.fromEntries(entries),
    };
  }

  /** One summary, alone: whatever it throws stays in its own box. Nothing of the error reaches the caller. */
  private async summary(
    access: AccessContext,
    projectId: string,
    key: ModuleKey,
    feeds: readonly ModuleFeed[],
  ): Promise<ModuleSummary> {
    const provider = this.providers.find((p) => p.key === key);
    if (provider === undefined) {
      // A listed module whose summary is not built yet: its box says "Could not load", it shows no made-up figure.
      // Logged once per module and process: the panel asks again every 60 s.
      if (!this.missingLogged.has(key)) {
        this.missingLogged.add(key);
        this.logger.warn(JSON.stringify({ event: 'nexus.modules.summary_missing', module: key }));
      }
      return { state: 'error' };
    }
    try {
      return await provider.summary(access, projectId, feeds);
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'nexus.modules.summary_failed',
          module: key,
          // The error's name only: a database error's message can carry connection details.
          error: error instanceof Error ? error.name : 'Error',
        }),
      );
      return { state: 'error' };
    }
  }
}
