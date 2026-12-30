import { type DynamicModule, Module, type Type } from '@nestjs/common';
import type { AppConfig } from './config/env.js';
import { APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ZodSerializerInterceptor, ZodValidationPipe } from 'nestjs-zod';
import { AuthModule } from './common/auth/auth.module.js';
import { DatabaseModule } from './common/db/database.module.js';
import { ObservabilityModule } from './common/observability/observability.module.js';
import { ConfigModule } from './config/config.module.js';
import { AdminAccessModule } from './modules/admin-access/admin-access.module.js';
import { AdminIntegrationsModule } from './modules/admin-integrations/admin-integrations.module.js';
import { AdminLinkTodosModule } from './modules/admin-link-todos/admin-link-todos.module.js';
import { AdminProjectsModule } from './modules/admin-projects/admin-projects.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { BimModule } from './modules/bim/bim.module.js';
import { ClientTimingsModule } from './modules/client-timings/client-timings.module.js';
import { AccessModule } from './modules/access/access.module.js';
import { DataIssuesModule } from './modules/data-issues/data-issues.module.js';
import { DeviceCardModule } from './modules/device-card/device-card.module.js';
import { EquipmentModule } from './modules/equipment/equipment.module.js';
import { EventsModule } from './modules/events/events.module.js';
import { ClientConfigModule } from './modules/config/client-config.module.js';
import { ModulesModule } from './modules/modules/modules.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { ProjectSummaryModule } from './modules/project-summary/project-summary.module.js';
import { ProjectsModule } from './modules/projects/projects.module.js';
import { SpatialModule } from './modules/spatial/spatial.module.js';
import { ExplorerModule } from './modules/explorer/explorer.module.js';
import { TrendsModule } from './modules/trends/trends.module.js';

@Module({
  imports: [
    ConfigModule,
    DatabaseModule,
    ObservabilityModule,
    AuthModule,
    HealthModule,
    AccessModule,
    ClientConfigModule,
    ProjectsModule,
    ProjectSummaryModule,
    ModulesModule,
    EquipmentModule,
    DeviceCardModule,
    AuditModule,
    AdminAccessModule,
    AdminIntegrationsModule,
    AdminProjectsModule,
    AdminLinkTodosModule,
    TrendsModule,
    ExplorerModule,
    EventsModule,
    DataIssuesModule,
    SpatialModule,
    BimModule,
    ClientTimingsModule,
  ],
  providers: [
    // Every body, query and param typed with a zod DTO from @nexus/shared is validated (422).
    { provide: APP_PIPE, useClass: ZodValidationPipe },
    // Responses declared with @ZodResponse are checked against their schema before they leave.
    { provide: APP_INTERCEPTOR, useClass: ZodSerializerInterceptor },
  ],
})
export class AppModule {}

/**
 * Where the local sign-in module lives. A variable, not a literal: with a literal specifier `tsc` follows
 * the import and emits `dist/dev/` even though tsconfig.build.json excludes `src/dev` (Q50). The deployed
 * image has no dev code at all; `scripts/check-api-dist.mjs` fails the build if `dist/dev` appears.
 */
const DEV_AUTH_MODULE = './dev/dev-auth.module.js';

type DevAuthImporter = () => Promise<{ DevAuthModule?: Type<unknown> }>;

const defaultImporter: DevAuthImporter = () => import(/* @vite-ignore */ DEV_AUTH_MODULE);

const DEV_MODULE_MISSING =
  'AUTH_MODE=dev is set, but the local sign-in module (src/dev) is not in this build. ' +
  'AUTH_MODE=dev works only when the API runs from source (`pnpm dev` or `pnpm dev:local`); ' +
  'a built or deployed image has no dev code. Unset AUTH_MODE.';

/** Loads the dev module, or fails with one clear message when it is not part of this build. */
export async function loadDevAuthModule(
  importer: DevAuthImporter = defaultImporter,
): Promise<Type<unknown>> {
  let loaded: Awaited<ReturnType<DevAuthImporter>>;
  try {
    loaded = await importer();
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    if (code === 'ERR_MODULE_NOT_FOUND' && message.includes('dev-auth.module')) {
      throw new Error(DEV_MODULE_MISSING, { cause: error });
    }
    throw error;
  }
  if (loaded.DevAuthModule === undefined) throw new Error(DEV_MODULE_MISSING);
  return loaded.DevAuthModule;
}

/**
 * The application module for this configuration. With AUTH_MODE=dev (APP_ENV=local, local database;
 * loadConfig refuses anything else) it adds the local sign-in module, loaded with a dynamic import so
 * in every other mode that code is never even evaluated, and the production build does not contain it
 * at all (it fails to start with a clear error if AUTH_MODE=dev is set anyway). main.ts uses this;
 * plain AppModule is the Entra-only application.
 */
export async function createAppModule(
  config: AppConfig,
  importer?: DevAuthImporter,
): Promise<Type<unknown> | DynamicModule> {
  if (config.auth.mode !== 'dev') return AppModule;
  const DevAuthModule = await loadDevAuthModule(importer);
  return { module: AppModule, imports: [DevAuthModule] };
}
