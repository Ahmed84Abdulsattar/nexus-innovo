import { Module } from '@nestjs/common';
import {
  AssetCountSummaryProvider,
  MODULE_SUMMARY_PROVIDERS,
  SiteLayoutSummaryProvider,
  type ModuleSummaryProvider,
} from './module-summaries.js';
import { ModulesController } from './modules.controller.js';
import {
  MODULES_REPOSITORY,
  PostgresModulesRepository,
  type ModulesRepository,
} from './modules.repository.js';
import { ModulesService } from './modules.service.js';

/**
 * Phase 2 `modules`: which modules a project has, how fresh each source is, and the one-request overview. A new
 * feature module adds its summary to the list of `MODULE_SUMMARY_PROVIDERS` below.
 */
@Module({
  controllers: [ModulesController],
  providers: [
    { provide: MODULES_REPOSITORY, useClass: PostgresModulesRepository },
    {
      provide: MODULE_SUMMARY_PROVIDERS,
      inject: [MODULES_REPOSITORY],
      useFactory: (repository: ModulesRepository): ModuleSummaryProvider[] => [
        new SiteLayoutSummaryProvider(repository),
        new AssetCountSummaryProvider('equipment', repository),
        new AssetCountSummaryProvider('energy', repository),
      ],
    },
    ModulesService,
  ],
})
export class ModulesModule {}
