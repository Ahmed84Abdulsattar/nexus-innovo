import type { Database } from '@nexus/db';
import { z } from 'zod';

/** `core.setting` keys the poll reads (docs/06 seed data). */
export const DEFAULT_POLL_SECONDS = 60;
export const DEFAULT_ASSET_LIST_SECONDS = 300;
export const DEFAULT_CLOSE_GRACE_INTERVALS = 2;

const intervalSchema = z.number().int().min(60).max(3600);
const assetListSchema = z.number().int().min(60).max(86_400);
const graceSchema = z.number().int().min(0).max(60);
/** `null` = the full fleet; a list = only these ids (non-prod, ADR 0005). */
const subsetSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/))
  .max(20_000)
  .nullable();

export interface PollSettings {
  intervalSeconds: number;
  /** null = full fleet. */
  subset: string[] | null;
  closeGraceIntervals: number;
  /** `core.asset_type.poll_interval_seconds` by asset type id (null = the default). */
  typeIntervals: Map<string, number | null>;
}

export class PollSettingsError extends Error {
  override name = 'PollSettingsError';
}

/**
 * Reads the settings fresh at every tick. A missing or invalid subset FAILS the tick (polling the
 * whole fleet because a list was malformed could exhaust the shared quota, ADR 0005). Invalid
 * numbers fall back to their defaults and are reported through `onInvalid` (setting name only).
 */
export async function loadPollSettings(
  db: Database,
  onInvalid?: (setting: string) => void,
): Promise<PollSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [
      'poll.interval_seconds',
      'poll.subset_external_ids',
      'rollup.close_grace_intervals',
    ])
    .execute();
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const subset = subsetSchema.safeParse(v['poll.subset_external_ids']);
  if (!subset.success) {
    throw new PollSettingsError(
      'poll.subset_external_ids is missing or invalid (null or a list of ids): the poll refuses to run',
    );
  }
  const interval = intervalSchema.safeParse(v['poll.interval_seconds']);
  if (!interval.success) onInvalid?.('poll.interval_seconds');
  const grace = graceSchema.safeParse(v['rollup.close_grace_intervals']);
  if (!grace.success) onInvalid?.('rollup.close_grace_intervals');
  const types = await db
    .selectFrom('core.asset_type')
    .select(['id', 'poll_interval_seconds'])
    .execute();
  return {
    intervalSeconds: interval.success ? interval.data : DEFAULT_POLL_SECONDS,
    subset: subset.data,
    closeGraceIntervals: grace.success ? grace.data : DEFAULT_CLOSE_GRACE_INTERVALS,
    typeIntervals: new Map(types.map((t) => [t.id, t.poll_interval_seconds])),
  };
}

/** The asset-list interval in seconds (default 300, minimum 60). */
export async function loadAssetListSeconds(
  db: Database,
  onInvalid?: (setting: string) => void,
): Promise<number> {
  const row = await db
    .selectFrom('core.setting')
    .select('value')
    .where('key', '=', 'poll.asset_list_interval_seconds')
    .executeTakeFirst();
  const parsed = assetListSchema.safeParse(row?.value);
  if (!parsed.success) onInvalid?.('poll.asset_list_interval_seconds');
  return parsed.success ? parsed.data : DEFAULT_ASSET_LIST_SECONDS;
}

/**
 * The guard of ADR 0005 (L5): outside prod a LIVE poll needs a subset list. Checked against the
 * database at the start of every tick, so a settings change takes effect at once and a missing list
 * fails closed.
 */
export function assertLiveScope(
  appEnv: 'local' | 'dev' | 'prod',
  mode: 'live' | 'fixtures',
  subset: string[] | null,
): void {
  if (mode === 'live' && appEnv !== 'prod' && subset === null) {
    throw new PollSettingsError(
      'DATOMS_LIVE=true outside prod needs poll.subset_external_ids to be a list of ids (ADR 0005): the poll refuses to run',
    );
  }
}
