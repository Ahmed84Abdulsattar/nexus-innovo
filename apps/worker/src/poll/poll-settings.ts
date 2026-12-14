import type { Database } from '@nexus/db';
import { categoryIdListSchema } from '@nexus/shared';
import { z } from 'zod';

/** `core.setting` keys the poll reads (docs/06 seed data). */
export const DEFAULT_POLL_SECONDS = 60;
/** `poll.asset_list_interval_seconds` when unset or invalid: 60 s (Q54, D21-02; migration 0014). */
export const DEFAULT_ASSET_LIST_SECONDS = 60;
/** The floor of `poll.asset_list_interval_seconds`: one Asset List walk a minute at most. */
export const MIN_ASSET_LIST_SECONDS = 60;
export const DEFAULT_CLOSE_GRACE_INTERVALS = 2;

const intervalSchema = z.number().int().min(60).max(3600);
const assetListSchema = z.number().int().min(MIN_ASSET_LIST_SECONDS).max(86_400);
const graceSchema = z.number().int().min(0).max(60);
/** `null` = the full fleet; a list = only these ids (non-prod, ADR 0005). */
const subsetSchema = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/))
  .max(20_000)
  .nullable();

/**
 * The two location privacy settings (Q55, Q71). A position is stored only for a category id that is in `reviewed`
 * and not in `withheld` (`isLocationShown` in @nexus/shared, applied by `redactReading` / `isLocationWithheld`).
 */
export interface LocationPrivacy {
  /** `privacy.location_reviewed_category_ids`; null = missing or invalid: no position is stored at all. */
  reviewedCategoryIds: ReadonlySet<string> | null;
  /** `privacy.location_withheld_category_ids`: DATOMS category ids whose position is never stored. */
  withheldCategoryIds: ReadonlySet<string>;
}

/**
 * Reads both privacy settings. A missing or malformed WITHHELD list fails (the caller stops): guessing "nothing
 * withheld" could store a position that must not be stored. A missing or malformed REVIEWED list does not stop the
 * job: it means "nothing reviewed", so no position is stored (fail closed, Q71) and `onInvalid` reports it.
 */
export async function loadLocationPrivacy(
  db: Database,
  onInvalid?: (setting: string) => void,
): Promise<LocationPrivacy> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [
      'privacy.location_withheld_category_ids',
      'privacy.location_reviewed_category_ids',
    ])
    .execute();
  const v = new Map(rows.map((r) => [r.key, r.value]));
  const withheld = categoryIdListSchema.safeParse(v.get('privacy.location_withheld_category_ids'));
  if (!withheld.success) {
    throw new PollSettingsError(
      'privacy.location_withheld_category_ids is missing or invalid (a list of category ids): the job refuses to run',
    );
  }
  const reviewed = categoryIdListSchema.safeParse(v.get('privacy.location_reviewed_category_ids'));
  if (!reviewed.success) onInvalid?.('privacy.location_reviewed_category_ids');
  return {
    reviewedCategoryIds: reviewed.success ? new Set(reviewed.data) : null,
    withheldCategoryIds: new Set(withheld.data),
  };
}

export interface PollSettings {
  intervalSeconds: number;
  /** null = full fleet. */
  subset: string[] | null;
  closeGraceIntervals: number;
  /** Which categories' positions may be stored (Q55, Q71). */
  location: LocationPrivacy;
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
    location: await loadLocationPrivacy(db, onInvalid),
    typeIntervals: new Map(types.map((t) => [t.id, t.poll_interval_seconds])),
  };
}

/** The subset list only (null = full fleet). A missing or malformed value fails: never "everything" by accident. */
export async function loadSubset(db: Database): Promise<string[] | null> {
  const row = await db
    .selectFrom('core.setting')
    .select('value')
    .where('key', '=', 'poll.subset_external_ids')
    .executeTakeFirst();
  const parsed = subsetSchema.safeParse(row?.value);
  if (!parsed.success) {
    throw new PollSettingsError(
      'poll.subset_external_ids is missing or invalid (null or a list of ids): the job refuses to run',
    );
  }
  return parsed.data;
}

/**
 * Outside prod a LIVE run writes only for the configured subset (L7, ADR 0005). Returns the list to
 * filter by, or null when the run is not restricted (prod, fixtures, or no list).
 */
export async function subsetForWrites(
  db: Database,
  appEnv: 'local' | 'dev' | 'prod',
  mode: 'live' | 'fixtures',
): Promise<string[] | null> {
  if (mode !== 'live' || appEnv === 'prod') return null;
  return loadSubset(db);
}

/** The asset-list interval in seconds (default 60, minimum 60). */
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
 * fails closed. The catalogue sync runs the same guard at the start of every run (D21-06e security review M1);
 * `job` only names the caller in the message.
 */
export function assertLiveScope(
  appEnv: 'local' | 'dev' | 'prod',
  mode: 'live' | 'fixtures',
  subset: string[] | null,
  job: 'poll' | 'catalogue sync' = 'poll',
): void {
  if (mode === 'live' && appEnv !== 'prod' && subset === null) {
    throw new PollSettingsError(
      `DATOMS_LIVE=true outside prod needs poll.subset_external_ids to be a list of ids (ADR 0005): the ${job} refuses to run`,
    );
  }
}
