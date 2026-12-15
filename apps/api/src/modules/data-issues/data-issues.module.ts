import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { DataIssueRecipientsRepository } from './data-issue-recipients.repository.js';
import { DataIssueRecipientsService } from './data-issue-recipients.service.js';
import { DataIssuesController } from './data-issues.controller.js';
import { DataIssuesRepository } from './data-issues.repository.js';
import { DataIssuesService } from './data-issues.service.js';

/**
 * "Report a data issue" (ADR 0016; Q64; plan docs/sprints/Q64-data-issue.md). Owns `events.data_issue` and
 * `events.data_issue_read` (docs/06 section 1). Reads and writes Nexus's database only (no DATOMS call), and never
 * touches the DATOMS events table or its read state. DI-03: create and "mine"; DI-04: the recipients' list, unread
 * count, mark read, resolve and reopen.
 */
@Module({
  imports: [AuditWriterModule],
  controllers: [DataIssuesController],
  providers: [
    DataIssuesService,
    DataIssuesRepository,
    DataIssueRecipientsService,
    DataIssueRecipientsRepository,
  ],
})
export class DataIssuesModule {}
