import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ModuleKey,
  ModuleSummary,
  ProjectModule,
  ProjectModules,
  ProjectOverview,
} from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
import { clipOrNull, clipText } from '../../common/text/clip-text.js';
import { countsForLive, isStale, liveFields, visibleFeeds, type ModuleFeed } from './freshness.js';
import { MODULE_NAMES, MODULE_TAB_ORDER } from './module-catalogue.js';
import {
  MODULE_SUMMARY_PROVIDERS,
  newSummaryRequest,
  type ModuleSummaryProvider,
  type SummaryRequest,
} from './module-summaries.js';
import {
  MODULES_REPOSITORY,
  type ModuleRules,
  type ModulesRepository,
} from './modules.repository.js';

/** The bound of a source system code in an answer (`projectModuleSchema.sourceSystem`). */
// The cut is for display only, so one over-long stored code cannot fail an answer. A filter (`?sourceSystem=`)
// always compares the code as stored, never the cut text.
const MAX_SOURCE_CODE = 100;
/** What an error's name may look like to be logged (the same rule as the worker's freshness step). */
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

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
    @Inject(MODULE_SUMMARY_PROVIDERS) private readonly providers: readonly ModuleSummaryProvider[],
  ) {}

  /**
   * The feeds the caller may see, in tab order (then by source name): the row is not retired, the module's flag is
   * on and the caller holds its permission. Null when the project is not found or out of scope.
   */
  private listing(access: AccessContext, feeds: ModuleFeed[], rules: ModuleRules): Listing {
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
      sourceSystem: clipText(feed.sourceSystem, MAX_SOURCE_CODE),
      sourceName: clipText(feed.sourceName),
      feedKind: feed.feedKind,
      lastDataAt: feed.lastDataAt,
      stale: isStale(feed, staleAfterSeconds),
      countsForLive: countsForLive(feed),
    }));
  }

  async modules(access: AccessContext, projectId: string): Promise<ProjectModules | null> {
    const [rules, feeds] = await Promise.all([
      this.repository.rules(),
      this.repository.feeds(access, projectId),
    ]);
    if (feeds === null) return null;
    const listing = this.listing(access, feeds, rules);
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
    // The statements of one overview: the rules (flags, settings) once, the header with the module rows, and what
    // the listed summaries need (equipment and energy share one). `modules-db.test.ts` counts them.
    const [rules, read] = await Promise.all([
      this.repository.rules(),
      this.repository.overview(access, projectId),
    ]);
    if (read === null) return null;
    const project = read.header;
    const listing = this.listing(access, read.feeds, rules);

    const keys = [...new Set(listing.feeds.map((f) => f.moduleKey))];
    const request = newSummaryRequest();
    const entries = await Promise.all(
      keys.map(async (key): Promise<[ModuleKey, ModuleSummary]> => {
        const feeds = listing.feeds.filter((f) => f.moduleKey === key);
        return [key, await this.summary(access, project.id, key, feeds, request)];
      }),
    );
    const liveNow = liveFields(listing.feeds, listing.staleAfterSeconds);
    return {
      project: {
        id: project.id,
        name: project.name,
        code: clipOrNull(project.code),
        state: project.state,
        // Optional in the schema; read as stored, like the project list and detail (Q710).
        type: clipOrNull(project.type),
        districtId: project.districtId,
        district: clipOrNull(project.district),
        emirate: clipOrNull(project.emirate),
        clientName: clipOrNull(project.clientName),
        consultantName: clipOrNull(project.consultantName),
        managerName: clipOrNull(project.managerName),
        latitude: project.latitude,
        longitude: project.longitude,
        equipmentCount: project.equipmentCount,
        // From the same rows as `modules` below, so one answer never disagrees with itself.
        ...liveNow,
        liveSources: liveNow.liveSources.map((name) => clipText(name)),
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
    request: SummaryRequest,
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
      return await provider.summary(access, projectId, feeds, request);
    } catch (error) {
      this.logger.warn(
        JSON.stringify({
          event: 'nexus.modules.summary_failed',
          module: key,
          // The error's name only, and only a plain one: a message can carry connection details, and a name is
          // text a provider's own error class chose.
          error: error instanceof Error && SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error',
        }),
      );
      return { state: 'error' };
    }
  }
}
