import { z } from 'zod';

/**
 * The rollup job's progress, kept in `integration.cursor` (source_system `nexus`, job `rollup`). Everything
 * before a watermark is done. A restart reads it and goes on; nothing is kept in memory (ADR 0007).
 *
 *   fiveMin  end of the last refreshed closed 5-minute bucket
 *   hour     end of the last combined hour
 *   day      end of the last combined Dubai day
 *   late*    closed periods that must be refreshed again because a poll wrote a late packet into them
 *   cursor   a unit of work that was stopped between asset batches (resumed first on the next tick)
 */
const iso = z.string().datetime();
const levelSchema = z.enum(['5m', '1h', '1d']);
export type RollupLevel = z.infer<typeof levelSchema>;

export const MAX_PENDING = 1_000;

export const rollupStateSchema = z.object({
  v: z.literal(1),
  fiveMin: iso,
  hour: iso,
  day: iso,
  /** The newest `live_poll` sync_run id whose `lateBuckets` were read. */
  lastPollRunId: z.number().int().min(0),
  late: z.array(iso).max(MAX_PENDING),
  lateHours: z.array(iso).max(MAX_PENDING),
  lateDays: z.array(iso).max(MAX_PENDING),
  cursor: z
    .object({
      level: levelSchema,
      kind: z.enum(['normal', 'late']),
      from: iso,
      /** Last asset id of the batch that finished; the next batch starts after it. */
      after: z.string().uuid().nullable(),
    })
    .nullable(),
});
export type RollupState = z.infer<typeof rollupStateSchema>;

export const ROLLUP_CURSOR = { source_system: 'nexus', job: 'rollup' } as const;
