import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createAppModule } from './app.module.js';
import { APP_CONFIG, type AppConfig, loadConfig } from './config/env.js';
import { configureApp } from './common/http/configure-app.js';
import { Logger } from '@nestjs/common';
import { assertRuntimeDatabase } from '@nexus/db';
import { nestLogLevels } from '@nexus/shared';
import { applySecurity, createHttpAdapter, describeTrustProxy } from './common/http/security.js';
import { enableGracefulShutdown } from './common/http/shutdown.js';
import { safeStartupError } from './config/startup-error.js';
import { mountDocs } from './openapi/setup.js';

async function bootstrap(): Promise<void> {
  // Body limit and trustProxy are fixed when the Fastify instance is created, so read the config first.
  const adapterConfig = loadConfig(process.env);
  // LOG_LEVEL, for every line from here on (also the ones written before the app exists).
  Logger.overrideLogger(nestLogLevels(adapterConfig.logLevel));
  // Own login, not an administrator; a database that belongs to this APP_ENV (S8-01 L3).
  await assertRuntimeDatabase({
    url: adapterConfig.database.url,
    appEnv: adapterConfig.appEnv,
    warn: (m) => Logger.warn(m, 'Bootstrap'),
  });
  const app = await NestFactory.create<NestFastifyApplication>(
    await createAppModule(adapterConfig),
    createHttpAdapter(adapterConfig),
    { logger: nestLogLevels(adapterConfig.logLevel) },
  );
  const config = app.get<AppConfig>(APP_CONFIG);
  configureApp(app);
  await applySecurity(app, config);
  mountDocs(app, config.appEnv);
  // A release or a scale-in sends SIGTERM: finish the running requests, then close (Q291).
  enableGracefulShutdown(app);
  Logger.log(describeTrustProxy(config.http.trustProxy), 'Bootstrap');
  // Local sign-in listens on this machine only; everything else on all interfaces (container).
  await app.listen(config.http.port, config.auth.mode === 'dev' ? 'localhost' : '0.0.0.0');
}

bootstrap().catch((error: unknown) => {
  // Not the default unhandled-rejection output: it prints the whole error, including the database host.
  Logger.error(`API failed to start: ${safeStartupError(error)}`, 'Bootstrap');
  process.exitCode = 1;
});
