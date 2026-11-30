import 'reflect-metadata';
import { sanitizeErrorText } from '@nexus/connectors-core';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { assertRuntimeDatabase } from '@nexus/db';
import { loadWorkerConfig } from './config/env.js';
import { WorkerModule } from './worker.module.js';

async function bootstrap(): Promise<void> {
  // The schedule starts in onApplicationBootstrap (SchedulerService). Timers keep the process
  // alive; SIGTERM / SIGINT stop the schedule, wait for a running job and release the leader lock.
  // Own login, not an administrator; a database that belongs to this APP_ENV (S8-01 L3).
  const config = loadWorkerConfig(process.env);
  await assertRuntimeDatabase({
    url: config.database.url,
    appEnv: config.appEnv,
    warn: (m) => new Logger('Worker').warn(m),
  });
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();

  // docs/04: DATOMS_LIVE=false (the default) means fixtures.
  const live = process.env['DATOMS_LIVE'] === 'true';
  new Logger('Worker').log(
    `worker started, DATOMS_LIVE=${live}, jobs: catalogue-sync, asset-state, live-poll, rollup, maintenance`,
  );
}

bootstrap().catch((error: unknown) => {
  // Config errors name the missing variable and never print a URL or a token.
  new Logger('Worker').error(
    error instanceof Error ? sanitizeErrorText(error) : 'worker failed to start',
  );
  process.exitCode = 1;
});
