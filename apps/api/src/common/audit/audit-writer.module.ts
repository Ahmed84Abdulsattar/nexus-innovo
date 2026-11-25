import { Global, Module } from '@nestjs/common';
import { AuditWriter } from './audit-writer.js';

/** Global: any module injects AuditWriter to audit a change (DB comes from the global DatabaseModule). */
@Global()
@Module({ providers: [AuditWriter], exports: [AuditWriter] })
export class AuditWriterModule {}
