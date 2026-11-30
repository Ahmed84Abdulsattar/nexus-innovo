import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { AdminProjectSourcesRepository } from '../admin-projects/admin-project-sources.repository.js';
import { AdminLinkTodosController } from './admin-link-todos.controller.js';
import { AdminLinkTodosRepository } from './admin-link-todos.repository.js';

/** Linking to-do (S3-02, ADR 0012): /v1/admin/link-todo (list, confirm a suggestion, dismiss). */
@Module({
  imports: [AuditWriterModule],
  controllers: [AdminLinkTodosController],
  providers: [AdminLinkTodosRepository, AdminProjectSourcesRepository],
})
export class AdminLinkTodosModule {}
