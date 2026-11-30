import { Module } from '@nestjs/common';
import { DeviceCardController } from './device-card.controller.js';
import { DEVICE_CARD_REPOSITORY, PostgresDeviceCardRepository } from './device-card.repository.js';

@Module({
  controllers: [DeviceCardController],
  providers: [{ provide: DEVICE_CARD_REPOSITORY, useClass: PostgresDeviceCardRepository }],
})
export class DeviceCardModule {}
