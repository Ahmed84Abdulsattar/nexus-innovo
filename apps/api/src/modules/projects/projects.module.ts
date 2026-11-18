import { Module } from '@nestjs/common';
import { ProjectsController } from './projects.controller.js';
import { PostgresProjectsRepository, PROJECTS_REPOSITORY } from './projects.repository.js';

@Module({
  controllers: [ProjectsController],
  providers: [{ provide: PROJECTS_REPOSITORY, useClass: PostgresProjectsRepository }],
})
export class ProjectsModule {}
