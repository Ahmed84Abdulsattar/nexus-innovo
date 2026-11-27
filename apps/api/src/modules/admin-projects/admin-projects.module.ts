import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { AdminAccessModule } from '../admin-access/admin-access.module.js';
import { AdminLookupsController } from './admin-lookups.controller.js';
import { AdminProjectAssetsRepository } from './admin-project-assets.repository.js';
import { AdminProjectSourcesRepository } from './admin-project-sources.repository.js';
import { AdminProjectsController } from './admin-projects.controller.js';
import { AdminProjectsRepository } from './admin-projects.repository.js';

/**
 * Admin projects (S3-09, R-63, ADR 0012): /v1/admin/projects (with /sources and /assets), /v1/admin/assets and
 * /v1/admin/districts. Imports AdminAccessModule for AccessChangedBus: retiring a project signals the live
 * connections of `project:{id}` (docs/08 section 4).
 */
@Module({
  imports: [AuditWriterModule, AdminAccessModule],
  controllers: [AdminProjectsController, AdminLookupsController],
  providers: [AdminProjectsRepository, AdminProjectSourcesRepository, AdminProjectAssetsRepository],
})
export class AdminProjectsModule {}
