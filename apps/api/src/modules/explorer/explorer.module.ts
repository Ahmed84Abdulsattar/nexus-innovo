import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { TrendsModule } from '../trends/trends.module.js';
import { ExplorerController } from './explorer.controller.js';
import { ExplorerService } from './explorer.service.js';
import { ExportLimiter } from './export-limiter.js';

/** Data explorer and CSV export (S7-01). */
@Module({
  imports: [AuditWriterModule, TrendsModule],
  controllers: [ExplorerController],
  providers: [ExplorerService, ExportLimiter],
})
export class ExplorerModule {}
