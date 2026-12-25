import { z } from 'zod';

/**
 * The rollup job's progress, kept in `integration.cursor` (source_system `nexus`, job `rollup`). Everything
 * before a watermark is done. A restart reads it and goes on; nothing is kept in memory (ADR 0007).
 *
 *   fiveMin  end of the last refreshed closed 5-minute bucket
 *   hour     end of the last combined hour
 *   day      end of the last combined Dubai day
 *   late*    closed periods that must be refreshed again because a poll wrote a late packet into them
 *   repair   the hourly search for late packets the poll did not list: when it last started, up to which arrival time
 *            it is complete (the next search looks at what arrived since), and whether the time budget stopped it
 *            (`more`: the next tick goes on)
 *   cursor   a unit of work that was stopped between asset batches (resumed first on the next tick)
 *   paused   the place of a stopped unit that a due normal 5-minute bucket went ahead of; it is resumed right after
 */
const iso = z.string().datetime();
const levelSchema = z.enum(['5m', '1h', '1d']);
export type RollupLevel = z.infer<typeof levelSchema>;

export const MAX_PENDING = 1_000;
/** The repair looks for missed packets this often (Q57). */
export const REPAIR_EVERY_MS = 60 * 60_000;
/**
 * Buckets the repair queues per run. One bucket costs a full refresh (about 45 s at 20,000 assets, docs/06 section 6),
 * and the normal buckets wait meanwhile; the rest is found again by the next run.
 */
export const REPAIR_MAX_BUCKETS = 24;
/** The repair never goes back further than this in arrival time (a first run, or many full runs in a row). */
export const REPAIR_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/**
 * One search reads the late packets that arrived in this much time, so a burst cannot make it hit its time limit: at
 * 20,000 assets a slice holds at most 100,000 packets.
 */
export const REPAIR_SLICE_MS = 5 * 60_000;
/** Buckets with packets and no rollup row are looked for in this much time before the watermark (two runs' worth). */
export const REPAIR_MISSING_MS = 2 * 60 * 60_000;
/** A unit that failed this many ticks in a row is parked (it stops blocking the queue). */
export const MAX_ATTEMPTS = 5;
export const MAX_PARKED = 100;
export const MAX_ATTEMPT_KEYS = 200;
/** A parked unit is tried again this often, until it succeeds or falls below its retention floor. */
export const RETRY_EVERY_MS = 60 * 60_000;
/** A unit that fails with transient errors for longer than this is parked as well. */
export const TRANSIENT_LIMIT_MS = 24 * 60 * 60_000;

const placeSchema = z
  .object({
    level: levelSchema,
    kind: z.enum(['normal', 'late']),
    from: iso,
    /** Last asset id of the batch that finished; the next batch starts after it. */
    after: z.string().uuid().nullable(),
  })
  .nullable();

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
  repair: z
    .object({ lastRun: iso, since: iso.nullable(), more: z.boolean().default(false) })
    .nullable()
    .default(null),
  /** Failed ticks per unit (`kind:level:from`) with a PERMANENT error; reset after every good batch. */
  attempts: z
    .record(z.string().max(60), z.number().int().min(1).max(MAX_ATTEMPTS))
    .refine((r) => Object.keys(r).length <= MAX_ATTEMPT_KEYS)
    .default({}),
  /** When a unit first failed with a TRANSIENT error (reset after every good batch); parked after 24 h. */
  transientSince: z
    .record(z.string().max(60), iso)
    .refine((r) => Object.keys(r).length <= MAX_ATTEMPT_KEYS)
    .default({}),
  /** Parked units waiting to be tried again about once an hour (see `RETRY_EVERY_MS`). */
  retry: z
    .array(
      z.object({
        level: levelSchema,
        kind: z.enum(['normal', 'late']),
        from: iso,
        lastTry: iso,
      }),
    )
    .max(MAX_PARKED)
    .default([]),
  /** Units that were parked, for the operator (newest last, at most MAX_PARKED). */
  parked: z
    .array(z.object({ level: levelSchema, kind: z.enum(['normal', 'late']), from: iso }))
    .max(MAX_PARKED)
    .default([]),
  cursor: placeSchema,
  paused: placeSchema.default(null),
});
export type RollupState = z.infer<typeof rollupStateSchema>;

export const ROLLUP_CURSOR = { source_system: 'nexus', job: 'rollup' } as const;
