import { Module } from '@nestjs/common';
import { AuditWriterModule } from '../../common/audit/audit-writer.module.js';
import { AccessChangedBus } from './access-changed.js';
import { AdminGroupRolesController } from './admin-group-roles.controller.js';
import { AdminGroupRolesRepository } from './admin-group-roles.repository.js';
import { AdminProjectAccessController } from './admin-project-access.controller.js';
import { AdminProjectAccessRepository } from './admin-project-access.repository.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersRepository } from './admin-users.repository.js';

/**
 * Admin users, group-to-role mapping and project assignment (S2-06): /v1/admin/users, /group-roles and
 * /project-access. Exports AccessChangedBus, the in-process signal S4-02 uses to close live connections.
 */
@Module({
  imports: [AuditWriterModule],
  controllers: [AdminUsersController, AdminGroupRolesController, AdminProjectAccessController],
  providers: [
    AccessChangedBus,
    AdminUsersRepository,
    AdminGroupRolesRepository,
    AdminProjectAccessRepository,
  ],
  exports: [AccessChangedBus],
})
export class AdminAccessModule {}
