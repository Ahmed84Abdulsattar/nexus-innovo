-- rollups (S4-01).
--   * telemetry.refresh_rollup_5m and telemetry.refresh_rollup_combine get an optional `p_assets uuid[]`, so the
--     worker can run them in batches of 1,000 assets (docs/07 section 4), one short transaction each.
--     With NULL (the default) they behave as before for every asset.
--   * Both widen the window to whole buckets: a partial last bucket can no longer overwrite a good row.
--   * refresh_rollup_combine skips target buckets that begin before the oldest surviving partition of its source
--     (retention guard, docs/06 section 6a, review I6): the 5-minute (or hourly) rows of such a bucket may have
--     been dropped, and combining what is left would replace a good row with a smaller one. It also skips buckets
--     before the oldest partition of a partitioned target, and refresh_rollup_5m those before the oldest
--     rollup_5m partition (they would have no partition to go to).
--   * refresh_rollup_combine fixes p_width and p_tz per table pair (1 hour / UTC, 1 day / Asia/Dubai), refuses a
--     window longer than 2 days, and locks the source table ACCESS SHARE before it reads the partition list.
--   * Both functions pin search_path = pg_catalog, pg_temp, refuse NULL arguments, and refuse a window over 2 days.
-- Functions only: no table or data changes. db/roles.sql grants the new signatures (re-applied after every migration run).

-- Up Migration
DROP FUNCTION telemetry.refresh_rollup_5m(timestamptz, timestamptz);
DROP FUNCTION telemetry.refresh_rollup_combine(regclass, regclass, interval, timestamptz, timestamptz, text);

-- Idempotent for any window. The window is widened to whole 5-minute buckets (a partial last bucket must
-- never overwrite a good row with a smaller one). `p_assets` limits the work to some assets so the worker
-- can run it in batches of 1,000 (docs/07 section 4); NULL = every asset. Only numeric values roll up and a
-- bucket without packets gets no row (absent, never zero). Buckets that begin before the oldest surviving
-- rollup_5m partition are skipped (the insert would have no partition; docs/06 section 6a). The parent is
-- locked ACCESS SHARE first, so a partition cannot be dropped between the check and the insert.
CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_5m(
  p_from timestamptz, p_to timestamptz, p_assets uuid[] DEFAULT NULL
) RETURNS int LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rows int;
  v_origin CONSTANT timestamptz := timestamptz '2000-01-01 00:00:00+00';
  v_from timestamptz;
  v_to timestamptz;
  v_oldest timestamptz;
  v_first timestamptz;
BEGIN
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'refresh_rollup_5m: p_from and p_to are required';
  END IF;
  IF p_to - p_from > interval '2 days' THEN
    RAISE EXCEPTION 'refresh_rollup_5m: the window is longer than 2 days';
  END IF;
  v_from := date_bin('5 minutes', p_from, v_origin);
  v_to := date_bin('5 minutes', p_to, v_origin);
  IF v_to < p_to THEN v_to := v_to + interval '5 minutes'; END IF;
  LOCK TABLE telemetry.rollup_5m IN ACCESS SHARE MODE;
  SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz)
    INTO v_oldest
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
   WHERE i.inhparent = 'telemetry.rollup_5m'::regclass;
  IF v_oldest IS NULL THEN RETURN 0; END IF;
  v_first := date_bin('5 minutes', v_oldest, v_origin);
  IF v_first < v_oldest THEN v_first := v_first + interval '5 minutes'; END IF;
  v_from := greatest(v_from, v_first);
  IF v_from >= v_to THEN RETURN 0; END IF;
  INSERT INTO telemetry.rollup_5m AS r (asset_id, bucket, stats, packets)
  SELECT asset_id, bucket,
         jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
         max(pk)
  FROM (
    SELECT p.asset_id,
           date_bin('5 minutes', p.ts, timestamptz '2000-01-01 00:00:00+00') AS bucket,
           e.key AS k,
           min((e.value)::numeric)  AS mn,
           max((e.value)::numeric)  AS mx,
           round(avg((e.value)::numeric), 6) AS av,
           (array_agg((e.value)::numeric ORDER BY p.ts DESC))[1] AS lst,
           count(*) AS n,
           count(DISTINCT p.ts) AS pk
    FROM telemetry.packet p
    CROSS JOIN LATERAL jsonb_each(p.values) e
    WHERE p.ts >= v_from AND p.ts < v_to
      AND (p_assets IS NULL OR p.asset_id = ANY (p_assets))
      AND jsonb_typeof(e.value) = 'number'
    GROUP BY 1, 2, 3
  ) s
  GROUP BY asset_id, bucket
  ON CONFLICT (asset_id, bucket) DO UPDATE
    SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now();
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Combine finer rollups into coarser ones (weighted average by n). Exactly two pairs, each with its own
-- width and zone (anything else is refused):
--   p_source 'telemetry.rollup_5m' -> p_target 'telemetry.rollup_1h', p_width '1 hour', p_tz 'UTC'
--   p_source 'telemetry.rollup_1h' -> p_target 'telemetry.rollup_1d', p_width '1 day', p_tz 'Asia/Dubai'
-- A window longer than 2 days is refused. The window is widened to whole target buckets in p_tz.
-- Retention guard (docs/06 section 6a, review I6): target buckets that begin before the oldest surviving
-- partition of the source are skipped, because their source rows may have been dropped and the result would
-- overwrite a good row with a smaller one; so are buckets before the oldest partition of a partitioned target
-- (rollup_1h), which would have nowhere to go. The source is locked ACCESS SHARE first, so a partition cannot
-- be dropped between the check and the read. `p_assets` as above.
-- SECURITY INVOKER (the caller needs INSERT on the target; only nexus_worker has it). The tables are
-- regclass parameters checked against the two allowed pairs, so the dynamic SQL below can only touch them.
CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_combine(
  p_source regclass, p_target regclass, p_width interval,
  p_from timestamptz, p_to timestamptz, p_tz text DEFAULT 'UTC', p_assets uuid[] DEFAULT NULL
) RETURNS int LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rows int;
  v_origin CONSTANT timestamp := timestamp '2000-01-01';
  v_from timestamp;
  v_to timestamp;
  v_oldest timestamp;
  v_first timestamp;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_width IS NULL OR p_tz IS NULL THEN
    RAISE EXCEPTION 'refresh_rollup_combine: p_from, p_to, p_width and p_tz are required';
  END IF;
  IF (p_source, p_target) NOT IN (
       ('telemetry.rollup_5m'::regclass, 'telemetry.rollup_1h'::regclass),
       ('telemetry.rollup_1h'::regclass, 'telemetry.rollup_1d'::regclass)) THEN
    RAISE EXCEPTION 'refresh_rollup_combine: only rollup_5m to rollup_1h and rollup_1h to rollup_1d are allowed';
  END IF;
  IF p_source = 'telemetry.rollup_5m'::regclass THEN
    IF p_width <> interval '1 hour' OR p_tz <> 'UTC' THEN
      RAISE EXCEPTION 'refresh_rollup_combine: rollup_5m to rollup_1h needs p_width 1 hour and p_tz UTC';
    END IF;
  ELSIF p_width <> interval '1 day' OR p_tz <> 'Asia/Dubai' THEN
    RAISE EXCEPTION 'refresh_rollup_combine: rollup_1h to rollup_1d needs p_width 1 day and p_tz Asia/Dubai';
  END IF;
  IF p_to - p_from > interval '2 days' THEN
    RAISE EXCEPTION 'refresh_rollup_combine: the window is longer than 2 days';
  END IF;
  v_from := date_bin(p_width, p_from AT TIME ZONE p_tz, v_origin);
  v_to := date_bin(p_width, p_to AT TIME ZONE p_tz, v_origin);
  IF v_to < (p_to AT TIME ZONE p_tz) THEN v_to := v_to + p_width; END IF;
  EXECUTE format('LOCK TABLE %s IN ACCESS SHARE MODE', p_source);
  SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz AT TIME ZONE p_tz)
    INTO v_oldest
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
   WHERE i.inhparent = p_source;
  IF v_oldest IS NULL THEN RETURN 0; END IF;
  v_first := date_bin(p_width, v_oldest, v_origin);
  IF v_first < v_oldest THEN v_first := v_first + p_width; END IF;
  v_from := greatest(v_from, v_first);
  IF p_target = 'telemetry.rollup_1h'::regclass THEN
    EXECUTE format('LOCK TABLE %s IN ACCESS SHARE MODE', p_target);
    SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz AT TIME ZONE p_tz)
      INTO v_oldest
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = p_target;
    IF v_oldest IS NULL THEN RETURN 0; END IF;
    v_first := date_bin(p_width, v_oldest, v_origin);
    IF v_first < v_oldest THEN v_first := v_first + p_width; END IF;
    v_from := greatest(v_from, v_first);
  END IF;
  IF v_from >= v_to THEN RETURN 0; END IF;
  EXECUTE format($f$
    INSERT INTO %s AS r (asset_id, bucket, stats, packets)
    SELECT asset_id, bucket,
           jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
           sum_packets
    FROM (
      SELECT x.asset_id, x.bucket2 AS bucket, e.key AS k,
             min((e.value->>'min')::numeric) AS mn,
             max((e.value->>'max')::numeric) AS mx,
             round(sum((e.value->>'avg')::numeric * (e.value->>'n')::numeric)
                   / NULLIF(sum((e.value->>'n')::numeric), 0), 6) AS av,
             (array_agg((e.value->>'last')::numeric ORDER BY x.bucket DESC))[1] AS lst,
             sum((e.value->>'n')::numeric)::bigint AS n,
             max(x.sum_packets) AS sum_packets
      FROM (
        SELECT s.*,
               (date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01') AT TIME ZONE $4) AS bucket2,
               sum(s.packets) OVER (PARTITION BY s.asset_id,
                    date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01')) AS sum_packets
        FROM %s s
        WHERE s.bucket >= $2 AND s.bucket < $3
          AND ($5::uuid[] IS NULL OR s.asset_id = ANY ($5))
      ) x
      CROSS JOIN LATERAL jsonb_each(x.stats) e
      GROUP BY 1, 2, 3
    ) t
    GROUP BY asset_id, bucket, sum_packets
    ON CONFLICT (asset_id, bucket) DO UPDATE
      SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now()
  $f$, p_target, p_source)
  USING p_width, (v_from AT TIME ZONE p_tz), (v_to AT TIME ZONE p_tz), p_tz, p_assets;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Down Migration
-- After a down run, db/roles.sql must be applied in its previous form (the old function signatures), or
-- the worker cannot execute the restored functions: `pnpm db:migrate` re-applies the roles file of the
-- checked-out revision, so check out the matching revision first.
DROP FUNCTION telemetry.refresh_rollup_5m(timestamptz, timestamptz, uuid[]);
DROP FUNCTION telemetry.refresh_rollup_combine(regclass, regclass, interval, timestamptz, timestamptz, text, uuid[]);

CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_5m(p_from timestamptz, p_to timestamptz)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_rows int;
BEGIN
  p_from := date_bin('5 minutes', p_from, timestamptz '2000-01-01 00:00:00+00');
  INSERT INTO telemetry.rollup_5m AS r (asset_id, bucket, stats, packets)
  SELECT asset_id, bucket,
         jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
         max(pk)
  FROM (
    SELECT p.asset_id,
           date_bin('5 minutes', p.ts, timestamptz '2000-01-01 00:00:00+00') AS bucket,
           e.key AS k,
           min((e.value)::numeric)  AS mn,
           max((e.value)::numeric)  AS mx,
           round(avg((e.value)::numeric), 6) AS av,
           (array_agg((e.value)::numeric ORDER BY p.ts DESC))[1] AS lst,
           count(*) AS n,
           count(DISTINCT p.ts) AS pk
    FROM telemetry.packet p
    CROSS JOIN LATERAL jsonb_each(p.values) e
    WHERE p.ts >= p_from AND p.ts < p_to
      AND jsonb_typeof(e.value) = 'number'
    GROUP BY 1, 2, 3
  ) s
  GROUP BY asset_id, bucket
  ON CONFLICT (asset_id, bucket) DO UPDATE
    SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now();
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Combine finer rollups into coarser ones (weighted average by n).
--   p_source 'telemetry.rollup_5m' -> p_target 'telemetry.rollup_1h', p_width '1 hour'
--   p_source 'telemetry.rollup_1h' -> p_target 'telemetry.rollup_1d', p_width '1 day', p_tz 'Asia/Dubai'
-- SECURITY INVOKER (the caller needs INSERT on the target; only nexus_worker has it). The tables are
-- regclass parameters checked against the two allowed pairs, so the dynamic SQL below can only touch them.
CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_combine(
  p_source regclass, p_target regclass, p_width interval,
  p_from timestamptz, p_to timestamptz, p_tz text DEFAULT 'UTC'
) RETURNS int LANGUAGE plpgsql AS $$
DECLARE v_rows int;
BEGIN
  IF (p_source, p_target) NOT IN (
       ('telemetry.rollup_5m'::regclass, 'telemetry.rollup_1h'::regclass),
       ('telemetry.rollup_1h'::regclass, 'telemetry.rollup_1d'::regclass)) THEN
    RAISE EXCEPTION 'refresh_rollup_combine: only rollup_5m to rollup_1h and rollup_1h to rollup_1d are allowed';
  END IF;
  EXECUTE format($f$
    INSERT INTO %s AS r (asset_id, bucket, stats, packets)
    SELECT asset_id, bucket,
           jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
           sum_packets
    FROM (
      SELECT x.asset_id, x.bucket2 AS bucket, e.key AS k,
             min((e.value->>'min')::numeric) AS mn,
             max((e.value->>'max')::numeric) AS mx,
             round(sum((e.value->>'avg')::numeric * (e.value->>'n')::numeric)
                   / NULLIF(sum((e.value->>'n')::numeric), 0), 6) AS av,
             (array_agg((e.value->>'last')::numeric ORDER BY x.bucket DESC))[1] AS lst,
             sum((e.value->>'n')::numeric)::bigint AS n,
             max(x.sum_packets) AS sum_packets
      FROM (
        SELECT s.*,
               (date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01') AT TIME ZONE $4) AS bucket2,
               sum(s.packets) OVER (PARTITION BY s.asset_id,
                    date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01')) AS sum_packets
        FROM %s s
        WHERE s.bucket >= $2 AND s.bucket < $3
      ) x
      CROSS JOIN LATERAL jsonb_each(x.stats) e
      GROUP BY 1, 2, 3
    ) t
    GROUP BY asset_id, bucket, sum_packets
    ON CONFLICT (asset_id, bucket) DO UPDATE
      SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now()
  $f$, p_target, p_source)
  USING p_width, p_from, p_to, p_tz;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;
