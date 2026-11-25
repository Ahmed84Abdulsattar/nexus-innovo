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
/** A unit that failed this many ticks in a row is parked (it stops blocking the queue). */
export const MAX_ATTEMPTS = 5;
export const MAX_PARKED = 100;
export const MAX_ATTEMPT_KEYS = 200;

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
  /** Failed ticks per unit (`kind:level:from`), removed on success. */
  attempts: z
    .record(z.string().max(60), z.number().int().min(1).max(MAX_ATTEMPTS))
    .refine((r) => Object.keys(r).length <= MAX_ATTEMPT_KEYS)
    .default({}),
  /** Units given up after MAX_ATTEMPTS failures, for the operator (newest last, at most MAX_PARKED). */
  parked: z
    .array(z.object({ level: levelSchema, kind: z.enum(['normal', 'late']), from: iso }))
    .max(MAX_PARKED)
    .default([]),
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
