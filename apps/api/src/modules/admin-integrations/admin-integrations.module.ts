import { Module } from '@nestjs/common';
import { AdminIntegrationsController } from './admin-integrations.controller.js';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from './admin-integrations.repository.js';

/** GET /v1/admin/integrations/health, /runs (S3-06) and /sources (P2-50c). Read only. */
@Module({
  controllers: [AdminIntegrationsController],
  providers: [
    { provide: ADMIN_INTEGRATIONS_REPOSITORY, useClass: PostgresAdminIntegrationsRepository },
  ],
})
export class AdminIntegrationsModule {}
