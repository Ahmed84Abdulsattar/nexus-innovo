import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { AuditController } from './audit.controller.js';
import { AUDIT_REPOSITORY, PostgresAuditRepository } from './audit.repository.js';

/** GET /v1/admin/audit (S1-04). The writer lives in common/audit and is global (AuditWriterModule). */
@Module({
  imports: [AuditWriterModule],
  controllers: [AuditController],
  providers: [{ provide: AUDIT_REPOSITORY, useClass: PostgresAuditRepository }],
})
export class AuditModule {}
