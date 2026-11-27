import { Module } from '@nestjs/common';
import { ProjectSummaryController } from './project-summary.controller.js';
import {
  PostgresProjectSummaryRepository,
  PROJECT_SUMMARY_REPOSITORY,
} from './project-summary.repository.js';

@Module({
  controllers: [ProjectSummaryController],
  providers: [{ provide: PROJECT_SUMMARY_REPOSITORY, useClass: PostgresProjectSummaryRepository }],
})
export class ProjectSummaryModule {}
