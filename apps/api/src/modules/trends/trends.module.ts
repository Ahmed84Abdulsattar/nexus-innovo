import { Module } from '@nestjs/common';
import { HistoryReader } from './history-reader.js';
import { TrendsController } from './trends.controller.js';

/** Trend endpoints (S5-03). HistoryReader is exported for the explorer (S7-01). */
@Module({
  controllers: [TrendsController],
  providers: [HistoryReader],
  exports: [HistoryReader],
})
export class TrendsModule {}
