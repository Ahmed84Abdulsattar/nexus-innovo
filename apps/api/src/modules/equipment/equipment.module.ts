import { Module } from '@nestjs/common';
import { EquipmentController } from './equipment.controller.js';
import { EQUIPMENT_REPOSITORY, PostgresEquipmentRepository } from './equipment.repository.js';

@Module({
  controllers: [EquipmentController],
  providers: [{ provide: EQUIPMENT_REPOSITORY, useClass: PostgresEquipmentRepository }],
})
export class EquipmentModule {}
