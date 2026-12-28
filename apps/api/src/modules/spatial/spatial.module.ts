import { Module } from '@nestjs/common';
import { BuildingsController } from './buildings.controller.js';
import { BUILDINGS_REPOSITORY, PostgresBuildingsRepository } from './buildings.repository.js';
import { NoPlanLinks, PLAN_LINK_READER } from './level-plan.js';

/** Buildings, levels and zones of a project: the read side of the site layout (P2-09, P2-31). */
@Module({
  controllers: [BuildingsController],
  providers: [
    { provide: BUILDINGS_REPOSITORY, useClass: PostgresBuildingsRepository },
    // Until bim.floor_plan exists (P2-28, P2-50): see level-plan.ts.
    { provide: PLAN_LINK_READER, useClass: NoPlanLinks },
  ],
})
export class SpatialModule {}
