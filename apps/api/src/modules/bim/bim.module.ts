import { Module } from '@nestjs/common';
import { ModelsController } from './models.controller.js';
import { MODELS_REPOSITORY, PostgresModelsRepository } from './models.repository.js';

/** The model registry, read side (P2-09). The viewer token (`autodesk/`) comes with P2-38. */
@Module({
  controllers: [ModelsController],
  providers: [{ provide: MODELS_REPOSITORY, useClass: PostgresModelsRepository }],
})
export class BimModule {}
