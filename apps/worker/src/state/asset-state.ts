import type { SourceConnector } from '@nexus/connectors-core';
import { sanitizeErrorText } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import type { AssetStateDetails } from '@nexus/shared';
import { isLocationWithheld } from '@nexus/connectors-datoms';
import { sql } from 'kysely';
import { shortTx } from '../db/tx.js';
import { roundCoordinate } from '../poll/poll-rules.js';
import { loadLocationPrivacy } from '../poll/poll-settings.js';

/** Rows per statement. */
const BATCH = 1_000;
/** New status labels recorded as to-dos per run (L9): a flood of labels must not fill the to-do list. */
export const MAX_NEW_STATUS_LABELS_PER_RUN = 100;

export interface AssetStateDeps {
  db: Database;
  connector: Pick<SourceConnector, 'sourceSystem' | 'listAssets'>;
  mode: 'live' | 'fixtures';
  now?: () => Date;
  signal?: AbortSignal;
  /**
   * Outside prod, a live run only writes for these ids (L7, ADR 0005): a non-prod environment never
   * stores the rest of the organisation's fleet. null/undefined = every asset.
   */
  subset?: readonly string[] | null;
  /** Called when a setting is invalid but the run goes on (the reviewed list: no position is stored, Q71). */
  onSettingInvalid?: (setting: string) => void;
  /** Called when labels beyond the cap were not recorded. */
  onLabelsCapped?: (skipped: number) => void;
}

export interface AssetStateResult {
  status: 'ok' | 'partial';
  details: AssetStateDetails;
  itemsRead: number;
  itemsWritten: number;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
}

/**
 * Asset status and location from the DATOMS Asset List, written on change only (decided by Ahmed,
 * ADR 0013; the bulk rows carry neither, docs/07 section 3.2).
 *
 * - The status string is stored exactly as the source reports it (no translation, no list in code).
 *   `telemetry.status_map` decides the display bucket when the API reads; a label that is not in it
 *   gets one `integration.link_todo` (`status_value`) and shows as `unknown` until an admin maps it.
 * - `asset_status_current.observed_at` and `since` are the time Nexus read the list, and are written
 *   only when the label changes, together with one `asset_status_history` row (the open one is closed).
 * - A location is written when the position differs (rounded to 6 decimals, as stored). The mapping
 *   gives `null` for a missing, invalid or 0,0 position: nothing is written. Nothing is written either for a
 *   category that is withheld (vehicles, Q55), not reviewed, or unknown (Q71 "hide until reviewed").
 * - A source value that is absent (null) never clears a stored status or location. The category id is the
 *   exception: it decides privacy, so an absent or invalid id clears the stored one (fail closed, Q71 review M2).
 *   Retired assets are not touched.
 * - It reads one list walk (one request per 1,000 assets) and makes no per-run UPDATE of unchanged rows.
 */
export async function runAssetStateSync(deps: AssetStateDeps): Promise<AssetStateResult> {
  const { db, connector } = deps;
  const startedAt = (deps.now ?? (() => new Date()))();
  const signal = deps.signal;
  const sourceSystem = connector.sourceSystem;
  const catalogue = await connector.listAssets(signal ? { signal } : {});
  signal?.throwIfAborted();
  const privacy = await loadLocationPrivacy(db, deps.onSettingInvalid);
  const inScope = deps.subset ? new Set(deps.subset) : undefined;

  const assets = await db
    .selectFrom('core.asset')
    .select(['id', 'external_id', 'source_type_id'])
    .where('source_system', '=', sourceSystem)
    .where('retired_at', 'is', null)
    .execute();
  const idOf = new Map(assets.map((a) => [a.external_id, a.id]));
  const storedTypeId = new Map(assets.map((a) => [a.id, a.source_type_id]));

  const currentStatus = new Map(
    (
      await db
        .selectFrom('telemetry.asset_status_current')
        .select(['asset_id', 'source_value'])
        .execute()
    ).map((r) => [r.asset_id, r.source_value]),
  );
  const currentLocation = new Map(
    (
      await db
        .selectFrom('telemetry.asset_location_current')
        .select(['asset_id', 'latitude', 'longitude'])
        .execute()
    ).map((r) => [r.asset_id, { lat: Number(r.latitude), lon: Number(r.longitude) }]),
  );
  const mapped = new Set(
    (
      await db
        .selectFrom('telemetry.status_map')
        .select('source_value')
        .where('source_system', '=', sourceSystem)
        .execute()
    ).map((r) => r.source_value),
  );

  // One change per asset (M1): a duplicate row in the walk is ignored, the first one wins.
  const statusChanges = new Map<string, { id: string; value: string }>();
  const locationChanges = new Map<string, { id: string; lat: number; lon: number }>();
  const typeIdChanges = new Map<string, { id: string; t: string | null }>();
  const done = new Set<string>();
  const labels = new Set<string>();
  let unknown = 0;
  for (const a of catalogue.assets) {
    if (inScope && !inScope.has(a.externalId)) continue;
    const id = idOf.get(a.externalId);
    if (id === undefined) {
      unknown++;
      continue;
    }
    if (done.has(id)) continue;
    done.add(id);
    // The category id decides privacy (Q55, Q71), so it follows the source exactly, null included: a row that stops
    // sending a valid id clears the stored one, and the old reviewed id cannot keep the asset visible (security
    // review M2). Unlike the status, where an absent value never clears a stored one.
    const typeId = a.sourceTypeId ?? null;
    if (storedTypeId.get(id) !== typeId) typeIdChanges.set(id, { id, t: typeId });
    if (a.sourceStatus && currentStatus.get(id) !== a.sourceStatus) {
      statusChanges.set(id, { id, value: a.sourceStatus });
    }
    if (a.sourceStatus && !mapped.has(a.sourceStatus)) labels.add(a.sourceStatus);
    // Location privacy (Q55, Q71): only a reviewed, not withheld category gets a position; an unknown or
    // unreviewed one does not (fail closed).
    if (
      a.location &&
      !isLocationWithheld(privacy.reviewedCategoryIds, privacy.withheldCategoryIds, a.sourceTypeId)
    ) {
      const lat = roundCoordinate(a.location.lat);
      const lon = roundCoordinate(a.location.lon);
      const cur = currentLocation.get(id);
      if (!cur || roundCoordinate(cur.lat) !== lat || roundCoordinate(cur.lon) !== lon) {
        locationChanges.set(id, { id, lat, lon });
      }
    }
  }

  const at = startedAt.toISOString();
  const tx = <T>(fn: Parameters<typeof shortTx<T>>[2]): Promise<T> => shortTx(db, signal, fn);

  // The category id, so the poll can apply the privacy setting per asset (written when it differs).
  for (const batch of chunks([...typeIdChanges.values()])) {
    const payload = JSON.stringify(batch);
    await tx((trx) =>
      sql`
        UPDATE core.asset a SET source_type_id = x.t
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(id uuid, t text) -- t may be null: the id is cleared
        WHERE a.id = x.id AND a.source_type_id IS DISTINCT FROM x.t`.execute(trx),
    );
  }

  for (const batch of chunks([...statusChanges.values()])) {
    signal?.throwIfAborted();
    const payload = JSON.stringify(batch.map((c) => ({ a: c.id, v: c.value })));
    await tx(async (trx) => {
      await sql`
        UPDATE telemetry.asset_status_history h SET ended_at = ${at}::timestamptz
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, v text)
        WHERE h.asset_id = x.a AND h.ended_at IS NULL`.execute(trx);
      await sql`
        INSERT INTO telemetry.asset_status_history (asset_id, started_at, source_value)
        SELECT x.a, ${at}::timestamptz, x.v
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, v text)
        ON CONFLICT DO NOTHING`.execute(trx);
      await sql`
        INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
        SELECT x.a, x.v, ${at}::timestamptz, ${at}::timestamptz
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, v text)
        ON CONFLICT (asset_id) DO UPDATE
          SET source_value = EXCLUDED.source_value, since = EXCLUDED.since,
              observed_at = EXCLUDED.observed_at
          WHERE telemetry.asset_status_current.source_value IS DISTINCT FROM EXCLUDED.source_value`.execute(
        trx,
      );
    });
  }

  for (const batch of chunks([...locationChanges.values()])) {
    signal?.throwIfAborted();
    const payload = JSON.stringify(batch.map((c) => ({ a: c.id, lat: c.lat, lon: c.lon })));
    await tx(async (trx) => {
      await sql`
        INSERT INTO telemetry.asset_location_current (asset_id, latitude, longitude, observed_at)
        SELECT x.a, x.lat, x.lon, ${at}::timestamptz
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, lat numeric, lon numeric)
        ON CONFLICT (asset_id) DO UPDATE
          SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude,
              observed_at = EXCLUDED.observed_at`.execute(trx);
      await sql`
        INSERT INTO telemetry.asset_location_history (asset_id, observed_at, latitude, longitude)
        SELECT x.a, ${at}::timestamptz, x.lat, x.lon
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, lat numeric, lon numeric)
        ON CONFLICT DO NOTHING`.execute(trx);
    });
  }

  // A status label that is not in status_map: one open to-do per label (never reopens a resolved one).
  let newLabels = 0;
  let skippedLabels = 0;
  if (labels.size > 0) {
    const all = [...labels];
    skippedLabels = Math.max(0, all.length - MAX_NEW_STATUS_LABELS_PER_RUN);
    const payload = JSON.stringify(all.slice(0, MAX_NEW_STATUS_LABELS_PER_RUN).map((l) => ({ l })));
    const r = await tx((trx) =>
      sql<{ x: number }>`
      INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
      SELECT ${sourceSystem}, 'status_value', x.l, jsonb_build_object('label', x.l)
      FROM jsonb_to_recordset(${payload}::jsonb) AS x(l text)
      ON CONFLICT (source_system, entity_type, external_id) DO NOTHING
      RETURNING 1 AS x`.execute(trx),
    );
    newLabels = r.rows.length;
    if (skippedLabels > 0) deps.onLabelsCapped?.(skippedLabels);
  }

  const details: AssetStateDetails = {
    job: 'asset_state',
    seen: catalogue.assets.length,
    complete: catalogue.complete,
    unknown,
    statusChanged: statusChanges.size,
    locationChanged: locationChanges.size,
    newStatusLabels: newLabels,
    ...(skippedLabels > 0 ? { skippedStatusLabels: skippedLabels } : {}),
    mode: deps.mode,
  };
  const status = catalogue.complete ? 'ok' : 'partial';
  try {
    await tx((trx) =>
      trx
        .insertInto('integration.sync_run')
        .values({
          source_system: sourceSystem,
          job: 'asset_state',
          started_at: startedAt,
          finished_at: new Date(),
          status,
          items_read: catalogue.assets.length,
          items_written: statusChanges.size + locationChanges.size,
          details: JSON.stringify(details),
        })
        .execute(),
    );
  } catch (error) {
    // The data is written; only the bookkeeping row failed.
    throw new Error(`asset_state sync_run not written: ${sanitizeErrorText(error)}`);
  }
  return {
    status,
    details,
    itemsRead: catalogue.assets.length,
    itemsWritten: statusChanges.size + locationChanges.size,
  };
}
