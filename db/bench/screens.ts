import type pg from 'pg';

/**
 * The main-screen queries of docs/06 section 5, with the N-04 targets they must stay under
 * (live screens p95 < 300 ms, charts < 1 s). Every query on a partitioned table has a time filter.
 * Run by db/seeds/scale-100-sites.ts after loading the data, and reproducible on any database that
 * holds it. A query over its target blocks a merge that touches telemetry or event tables.
 */
export interface ScreenQuery {
  name: string;
  /** Targets in milliseconds (N-04). */
  targetMs: number;
  sql: string;
  /** Run with parallel query off, as the API does for this statement (SET max_parallel_workers_per_gather = 0). */
  noParallel?: boolean;
}

export interface BenchContext {
  userId: string;
  groupId: string;
  projectId: string;
  /** A DG Set asset that has packets, and one of its parameter keys. */
  assetId: string;
  key: string;
  /** A name fragment that exists, for the search. */
  searchText: string;
}

const LIVE = 300;
const CHART = 1000;

export function screenQueries(c: BenchContext): ScreenQuery[] {
  const q = (v: string): string => `'${v.replaceAll("'", "''")}'`;
  return [
    {
      name: 'Portfolio map: all projects + equipment counts (leadership)',
      targetMs: LIVE,
      sql: `SELECT p.id, p.name, p.state, p.latitude, p.longitude, count(a.id) AS assets
            FROM core.project p
            LEFT JOIN core.asset a ON a.project_id = p.id AND a.retired_at IS NULL AND a.kind = 'physical'
            WHERE p.retired_at IS NULL GROUP BY p.id`,
    },
    {
      name: 'Portfolio for a scoped user (20 projects)',
      targetMs: LIVE,
      sql: `SELECT p.id, p.name, p.state FROM core.project p
            WHERE p.id IN (SELECT access.user_project_ids(${q(c.userId)}::uuid, ARRAY[${q(c.groupId)}]::uuid[]))`,
    },
    {
      name: 'Project page: markers + live status (v_asset_live)',
      targetMs: LIVE,
      sql: `SELECT asset_id, name, asset_type, category, icon, status_display, status_source_value,
                   last_packet_at, latitude, longitude
            FROM core.v_asset_live WHERE project_id = ${q(c.projectId)}`,
    },
    {
      name: 'Info box 2: equipment counts by type and status',
      targetMs: LIVE,
      sql: `SELECT asset_type, status_display, assets FROM core.v_project_asset_counts WHERE project_id = ${q(c.projectId)}`,
    },
    {
      name: 'Energy box: site totals (kind = site_metric)',
      targetMs: LIVE,
      sql: `SELECT name, last_packet_at, latest_values FROM core.v_site_metric_live WHERE project_id = ${q(c.projectId)}`,
    },
    {
      name: 'Energy box: sum of one parameter over the DG Sets of a project',
      targetMs: LIVE,
      sql: `SELECT count(*) AS gens, sum((lp.values ->> ${q(c.key)})::numeric)
            FROM core.asset a
            JOIN core.asset_type t ON t.id = a.asset_type_id
            JOIN telemetry.latest_packet lp ON lp.asset_id = a.id
            WHERE a.project_id = ${q(c.projectId)} AND a.kind = 'physical' AND a.retired_at IS NULL AND t.category = 'energy'`,
    },
    {
      name: 'Asset search "contains" over all assets (trigram)',
      targetMs: LIVE,
      sql: `SELECT id, name FROM core.asset WHERE name ILIKE '%${c.searchText.replaceAll("'", "''")}%' AND kind = 'physical' LIMIT 50`,
    },
    {
      name: 'Device card: latest values with names and units (ADR 0011)',
      targetMs: LIVE,
      sql: `SELECT e.key, e.value, p.display_name, p.unit, p.data_type, lp.ts
            FROM core.asset a
            JOIN telemetry.latest_packet lp ON lp.asset_id = a.id
            CROSS JOIN LATERAL jsonb_each(lp.values) e
            LEFT JOIN telemetry.parameter p ON p.source_system = a.source_system
                  AND p.source_type_name IS NOT DISTINCT FROM a.source_type_name AND p.key = e.key
            WHERE a.id = ${q(c.assetId)} AND (p.is_hidden IS NOT TRUE)`,
    },
    {
      name: 'Trend 6 h, raw packets (1 parameter)',
      targetMs: CHART,
      sql: `SELECT ts, values -> ${q(c.key)} FROM telemetry.packet
            WHERE asset_id = ${q(c.assetId)} AND ts >= now() - interval '6 hours' AND ts < now() ORDER BY ts`,
    },
    {
      name: 'Trend 7 days, 5-minute rollups',
      targetMs: CHART,
      sql: `SELECT bucket, packets, (stats -> ${q(c.key)} ->> 'avg')::numeric FROM telemetry.rollup_5m
            WHERE asset_id = ${q(c.assetId)} AND bucket >= now() - interval '7 days' AND bucket < now() ORDER BY bucket`,
    },
    {
      name: 'Trend 90 days, hourly rollups',
      targetMs: CHART,
      sql: `SELECT bucket, packets, (stats -> ${q(c.key)} ->> 'avg')::numeric FROM telemetry.rollup_1h
            WHERE asset_id = ${q(c.assetId)} AND bucket >= now() - interval '90 days' AND bucket < now() ORDER BY bucket`,
    },
    {
      name: 'Trend 3 years, daily rollups',
      targetMs: CHART,
      sql: `SELECT bucket, packets, (stats -> ${q(c.key)} ->> 'avg')::numeric FROM telemetry.rollup_1d
            WHERE asset_id = ${q(c.assetId)} AND bucket >= now() - interval '3 years' ORDER BY bucket`,
    },
    {
      name: 'Explorer: 10 assets x 30 days hourly, min/avg/max',
      targetMs: CHART,
      sql: `SELECT asset_id, min((stats -> ${q(c.key)} ->> 'min')::numeric), avg((stats -> ${q(c.key)} ->> 'avg')::numeric),
                   max((stats -> ${q(c.key)} ->> 'max')::numeric)
            FROM telemetry.rollup_1h
            WHERE asset_id IN (SELECT asset_id FROM telemetry.latest_packet ORDER BY asset_id LIMIT 10)
              AND bucket >= now() - interval '30 days' AND bucket < now() GROUP BY asset_id`,
    },
    // DATOMS events (ADR 0015; D21-04a, D21-04b). The shapes of the API's statements (apps/api/src/modules/events/
    // event-scope.ts): asset events by core.asset_project_period at occurred_at, site events by their project, each
    // branch newest first and cut to the page, parallel query off. apps/api/test/events-perf.test.ts measures the API
    // itself on 1 M events.
    {
      name: 'Notifications: latest 50 for a project (period join, 7 days)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT * FROM (
              (SELECT e.id, e.occurred_at, e.category, e.message, pp.project_id FROM events.event e
                 JOIN core.asset_project_period pp ON pp.asset_id = e.asset_id
                      AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)
                WHERE (pp.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND pp.project_id = ${q(c.projectId)} AND e.occurred_at >= now() - interval '7 days' AND e.occurred_at < now()
                ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51)
              UNION ALL
              (SELECT e.id, e.occurred_at, e.category, e.message, e.project_id FROM events.event e
                WHERE (e.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND e.asset_id IS NULL AND e.project_id = ${q(c.projectId)}
                  AND e.occurred_at >= now() - interval '7 days' AND e.occurred_at < now()
                ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51)) u
            ORDER BY occurred_at DESC, id DESC LIMIT 51`,
    },
    {
      name: 'Notifications: latest 50 for a leadership user (all projects, 7 days)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT * FROM (
              (SELECT e.id, e.occurred_at, e.category, e.message, pp.project_id FROM events.event e
                 JOIN core.asset_project_period pp ON pp.asset_id = e.asset_id
                      AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)
                WHERE (pp.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND e.occurred_at >= now() - interval '7 days' AND e.occurred_at < now()
                ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51)
              UNION ALL
              (SELECT e.id, e.occurred_at, e.category, e.message, e.project_id FROM events.event e
                WHERE (e.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND e.asset_id IS NULL AND e.occurred_at >= now() - interval '7 days' AND e.occurred_at < now()
                ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51)) u
            ORDER BY occurred_at DESC, id DESC LIMIT 51`,
    },
    {
      name: 'Notifications: asset events for the device card (latest 10)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT e.id, e.occurred_at, e.category, e.message, pp.project_id FROM events.event e
              JOIN core.asset_project_period pp ON pp.asset_id = e.asset_id
                   AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)
             WHERE (pp.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
               AND e.asset_id = ${q(c.assetId)} AND e.occurred_at >= now() - interval '7 days' AND e.occurred_at < now()
             ORDER BY e.occurred_at DESC, e.id DESC LIMIT 11`,
    },
    {
      name: 'Notifications: unread count, 20 projects, 30 days (bell categories, capped at 100)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT count(*) FROM (SELECT 1 FROM (
              (SELECT e.id FROM events.event e
                 JOIN core.asset_project_period pp ON pp.asset_id = e.asset_id
                      AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)
                 LEFT JOIN events.read_marker rm ON rm.user_id = ${q(c.userId)}::uuid AND rm.project_id = pp.project_id
                WHERE (pp.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND pp.project_id IN (SELECT access.user_project_ids(${q(c.userId)}::uuid, ARRAY[${q(c.groupId)}]::uuid[]))
                  AND e.occurred_at >= now() - interval '30 days'
                  AND e.category = ANY(ARRAY['fault','violation','maintenance'])
                  AND e.received_at > COALESCE(rm.read_before, '-infinity'::timestamptz)
                  AND NOT EXISTS (SELECT 1 FROM events.event_read r WHERE r.user_id = ${q(c.userId)}::uuid
                                  AND r.event_id = e.id AND r.occurred_at = e.occurred_at))
              UNION ALL
              (SELECT e.id FROM events.event e
                 LEFT JOIN events.read_marker rm ON rm.user_id = ${q(c.userId)}::uuid AND rm.project_id = e.project_id
                WHERE e.asset_id IS NULL
                  AND (e.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
                  AND e.project_id IN (SELECT access.user_project_ids(${q(c.userId)}::uuid, ARRAY[${q(c.groupId)}]::uuid[]))
                  AND e.occurred_at >= now() - interval '30 days'
                  AND e.category = ANY(ARRAY['fault','violation','maintenance'])
                  AND e.received_at > COALESCE(rm.read_before, '-infinity'::timestamptz)
                  AND NOT EXISTS (SELECT 1 FROM events.event_read r WHERE r.user_id = ${q(c.userId)}::uuid
                                  AND r.event_id = e.id AND r.occurred_at = e.occurred_at))) u
            LIMIT 100) x`,
    },
    // Data issue reports (DI-04; ADR 0016). The shapes of the API's statements (apps/api/src/modules/data-issues/
    // data-issue-recipients.repository.ts), parallel query off as the API runs them. The report's stored project is
    // the scope; `read` is one primary-key probe per returned row. apps/api/test/data-issues-perf.test.ts measures
    // the API itself on 100,000 reports and prints EXPLAIN ANALYZE of the compiled statements.
    {
      name: 'Data issues: open for a PM with 20 projects (30 days, 50 a page)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT d.id, d.reported_at, d.project_id, pr.name, d.description, d.status, ru.display_name,
                   (d.reported_by = ${q(c.userId)}::uuid OR COALESCE((SELECT true FROM events.data_issue_read r
                      WHERE r.user_id = ${q(c.userId)}::uuid AND r.data_issue_id = d.id), false)) AS read
              FROM events.data_issue d
              JOIN core.project pr ON pr.id = d.project_id AND pr.retired_at IS NULL
              JOIN access.app_user ru ON ru.id = d.reported_by
             WHERE d.project_id IN (SELECT access.user_project_ids(${q(c.userId)}::uuid, ARRAY[${q(c.groupId)}]::uuid[]))
               AND d.reported_at >= now() - interval '30 days' AND d.reported_at < now() AND d.status = 'open'
             ORDER BY d.reported_at DESC, d.id DESC LIMIT 51`,
    },
    {
      name: 'Data issues: unread count for leadership (all projects, 30 days, capped at 100)',
      targetMs: LIVE,
      noParallel: true,
      sql: `SELECT count(*) FROM (SELECT 1 FROM events.data_issue d
              JOIN core.project pr ON pr.id = d.project_id AND pr.retired_at IS NULL
             WHERE d.status = 'open' AND d.reported_at >= now() - interval '30 days'
               AND d.reported_by <> ${q(c.userId)}::uuid
               AND NOT EXISTS (SELECT 1 FROM events.data_issue_read r
                                WHERE r.user_id = ${q(c.userId)}::uuid AND r.data_issue_id = d.id)
             LIMIT 100) x`,
    },
  ];
}

export interface ScreenResult {
  name: string;
  targetMs: number;
  /** Planning + execution of the first run (page cache as the load left it). */
  firstMs: number;
  /** Median of the following warm runs. */
  warmMs: number;
  rows: number;
}

function totalMs(plan: unknown): number {
  const p = (plan as [{ 'Planning Time': number; 'Execution Time': number }])[0];
  return p['Planning Time'] + p['Execution Time'];
}

/** Runs each query once (first), then `warmRuns` times, with EXPLAIN ANALYZE so the server's own timing is used. */
export async function runScreens(
  client: pg.Client,
  context: BenchContext,
  warmRuns = 5,
): Promise<ScreenResult[]> {
  const results: ScreenResult[] = [];
  for (const query of screenQueries(context)) {
    await client.query(`SET max_parallel_workers_per_gather = ${query.noParallel ? '0' : 'DEFAULT'}`);
    const explain = async (): Promise<number> => {
      const r = await client.query<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
      );
      return totalMs(r.rows[0]?.['QUERY PLAN']);
    };
    const firstMs = await explain();
    const warm: number[] = [];
    for (let i = 0; i < warmRuns; i++) warm.push(await explain());
    warm.sort((a, b) => a - b);
    const rows = (await client.query(query.sql)).rowCount ?? 0;
    results.push({
      name: query.name,
      targetMs: query.targetMs,
      firstMs,
      warmMs: warm[Math.floor(warm.length / 2)] ?? firstMs,
      rows,
    });
  }
  await client.query('RESET max_parallel_workers_per_gather');
  return results;
}

/** One poll write: a packet + latest_packet upsert for every asset that has one, rolled back; median of 3 (docs/06 section 4). */
export async function pollWriteMs(client: pg.Client): Promise<number> {
  const runs: number[] = [];
  for (let i = 0; i < 3; i++) runs.push(await pollWriteOnce(client));
  runs.sort((a, b) => a - b);
  return runs[1] ?? 0;
}

async function pollWriteOnce(client: pg.Client): Promise<number> {
  await client.query('BEGIN');
  try {
    const t0 = performance.now();
    await client.query(`
      INSERT INTO telemetry.packet (asset_id, ts, values)
      SELECT asset_id, ts + interval '1 minute', values FROM telemetry.latest_packet ON CONFLICT DO NOTHING`);
    await client.query(`
      INSERT INTO telemetry.latest_packet (asset_id, ts, values)
      SELECT asset_id, ts + interval '1 minute', values FROM telemetry.latest_packet
      ON CONFLICT (asset_id) DO UPDATE SET ts = excluded.ts, values = excluded.values, received_at = now()
      WHERE excluded.ts > telemetry.latest_packet.ts`);
    return performance.now() - t0;
  } finally {
    await client.query('ROLLBACK');
  }
}
