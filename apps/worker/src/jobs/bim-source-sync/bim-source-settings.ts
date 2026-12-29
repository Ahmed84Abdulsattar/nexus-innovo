import type { Database } from '@nexus/db';
import { z } from 'zod';
import {
  DAY_MS,
  HOUR_MS,
  ROLLUP_TIME_ZONE,
  floorTo,
  zoneOffsetMs,
} from '../../rollup/rollup-time.js';

/**
 * The settings of `bim-source-sync`, read from `core.setting` at the start of every run (migration 0032; all
 * deploy-only: the API role may write none of them). A changed value applies to the next run.
 *
 * A missing or invalid value never stops the job: the default in code is used and the key is reported
 * (`settings_invalid`). One setting fails CLOSED instead: `catalogue.retire_after_misses` (the rule of sites,
 * docs/sprints/D21-06-sites.md). Without a valid value the run counts no miss and retires nothing.
 */
export const BIM_SOURCE_SETTING_KEYS = {
  pollMinutes: 'bim.source_poll_minutes',
  walkHourLocal: 'bim.source_walk_hour_local',
  fileTypes: 'bim.source_file_types',
  maxDepth: 'bim.source_max_depth',
  budgetShare: 'bim.source_budget_share',
  linkedWalkHours: 'bim.source_linked_walk_hours',
  maxRunSeconds: 'job.bim-source-sync.max_run_seconds',
  retireAfterMisses: 'catalogue.retire_after_misses',
} as const;

/** The defaults in code, beside the job (Q382). The migration seeds the same values. */
export const BIM_SOURCE_DEFAULTS = {
  pollMinutes: 15,
  walkHourLocal: 3,
  fileTypes: ['rvt', 'ifc', 'nwd', 'dwg', 'pdf'] as readonly string[],
  maxDepth: 12,
  budgetShare: 0.5,
  linkedWalkHours: 2,
  maxRunSeconds: 3000,
} as const;

const schemas = {
  pollMinutes: z.number().int().min(1).max(1440),
  walkHourLocal: z.number().int().min(0).max(23),
  fileTypes: z
    .array(z.string().regex(/^[a-z0-9]{1,32}$/))
    .min(1)
    .max(50),
  maxDepth: z.number().int().min(1).max(50),
  budgetShare: z.number().gt(0).max(1),
  linkedWalkHours: z.number().int().min(1).max(168),
  maxRunSeconds: z.number().int().min(60).max(86_400),
  retireAfterMisses: z.number().int().min(1).max(1000),
};

export interface BimSourceSettings {
  pollMinutes: number;
  /** The hour of the day, Asia/Dubai, from which the daily project list and folder walks are due. */
  walkHourLocal: number;
  /** The file types a walk keeps (lower case, no dot). Folders are always kept. */
  fileTypes: readonly string[];
  maxDepth: number;
  budgetShare: number;
  /** How often the folder tree of a project that feeds a Nexus project is read again, in hours (Q524). */
  linkedWalkHours: number;
  maxRunSeconds: number;
  /** Null: the setting is missing or invalid, so this run counts no miss and retires nothing. */
  retireAfterMisses: number | null;
  /** The keys whose stored value was missing or invalid (the default, or null, was used). Key names only. */
  invalid: string[];
}

export function parseBimSourceSettings(
  values: Readonly<Record<string, unknown>>,
): BimSourceSettings {
  const invalid: string[] = [];
  const read = <K extends keyof typeof schemas>(
    name: K,
    fallback: z.infer<(typeof schemas)[K]> | null,
  ): z.infer<(typeof schemas)[K]> | null => {
    const key = BIM_SOURCE_SETTING_KEYS[name];
    const parsed = schemas[name].safeParse(values[key]);
    if (parsed.success) return parsed.data as z.infer<(typeof schemas)[K]>;
    invalid.push(key);
    return fallback;
  };
  return {
    pollMinutes: read('pollMinutes', BIM_SOURCE_DEFAULTS.pollMinutes)!,
    walkHourLocal: read('walkHourLocal', BIM_SOURCE_DEFAULTS.walkHourLocal)!,
    fileTypes: read('fileTypes', [...BIM_SOURCE_DEFAULTS.fileTypes])!,
    maxDepth: read('maxDepth', BIM_SOURCE_DEFAULTS.maxDepth)!,
    budgetShare: read('budgetShare', BIM_SOURCE_DEFAULTS.budgetShare)!,
    linkedWalkHours: read('linkedWalkHours', BIM_SOURCE_DEFAULTS.linkedWalkHours)!,
    maxRunSeconds: read('maxRunSeconds', BIM_SOURCE_DEFAULTS.maxRunSeconds)!,
    retireAfterMisses: read('retireAfterMisses', null),
    invalid,
  };
}

export async function loadBimSourceSettings(db: Database): Promise<BimSourceSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', Object.values(BIM_SOURCE_SETTING_KEYS))
    .execute();
  return parseBimSourceSettings(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}

/**
 * The start of the current daily slot: the latest moment, at or before `nowMs`, at which the local clock of
 * Asia/Dubai showed `hourLocal`:00 (hard rule 9: local days are Dubai days). The project list, and the folder walk
 * of a project, are due when they were last read before it.
 */
export function latestWalkSlot(nowMs: number, hourLocal: number): number {
  const offset = zoneOffsetMs(ROLLUP_TIME_ZONE, nowMs);
  const localNow = nowMs + offset;
  let slot = floorTo(localNow, DAY_MS) + hourLocal * HOUR_MS;
  if (slot > localNow) slot -= DAY_MS;
  return slot - offset;
}
