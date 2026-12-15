import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { AdminProjectSourcesRepository } from '../admin-projects/admin-project-sources.repository.js';
import { AdminLinkTodosController } from './admin-link-todos.controller.js';
import { AdminLinkTodosRepository } from './admin-link-todos.repository.js';
import { AdminSourceSitesController } from './admin-source-sites.controller.js';
import { AdminSourceSitesRepository } from './admin-source-sites.repository.js';

/**
 * Linking to-do (S3-02, ADR 0012): /v1/admin/link-todo (list, confirm a suggestion, dismiss), and the source's site
 * list /v1/admin/source-sites (D21-06g).
 */
@Module({
  imports: [AuditWriterModule],
  controllers: [AdminLinkTodosController, AdminSourceSitesController],
  providers: [AdminLinkTodosRepository, AdminProjectSourcesRepository, AdminSourceSitesRepository],
})
export class AdminLinkTodosModule {}
