import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';
import { createModelHost, MODEL_HOST } from './autodesk/model-host.js';
import { ModelAccessController } from './model-access.controller.js';
import { ModelAccessService } from './model-access.service.js';
import { ModelsController } from './models.controller.js';
import { MODELS_REPOSITORY, PostgresModelsRepository } from './models.repository.js';

/** The model registry, read side (P2-09), and model access: the viewer token (P2-38, `autodesk/`). */
@Module({
  controllers: [ModelsController, ModelAccessController],
  providers: [
    { provide: MODELS_REPOSITORY, useClass: PostgresModelsRepository },
    {
      // One per process: its sign-in client keeps the tokens in memory. With no service account the API still
      // starts, and model access answers 503 `model_host_unavailable`.
      provide: MODEL_HOST,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => createModelHost(config.autodesk),
    },
    ModelAccessService,
  ],
})
export class BimModule {}
