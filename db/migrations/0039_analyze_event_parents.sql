-- analyze_event_parents (P2-EVENTS-READ; Q734; docs/06 section 4, maintenance).
--
-- It depends on 0001 only (events.event and events.event_read).
--
-- core.analyze_event_parents(): ANALYZE of the partitioned parents events.event and events.event_read. Autovacuum
-- analyses the leaf partitions but never a partitioned parent, and the planner reads the parent's statistics for a
-- statement on the whole table (the bell's unread count joins the parents; docs/06 section 6, "Weak shape 3"). The
-- worker's maintenance job calls it once a day. ANALYZE needs the table's owner on PostgreSQL 16 (nexus_migrator), and
-- the worker has no privilege at all on events.event_read, so it is a SECURITY DEFINER function like the partition
-- functions: no argument (it can analyse nothing else), a pinned search_path, owned by the migration role.
-- EXECUTE is granted to nexus_worker only, in db/roles.sql. On PostgreSQL 16 ANALYZE of a parent also analyses each
-- partition again (one sample each); that is a few seconds a day.
--
-- Down: the function is dropped. No row is touched.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE FUNCTION core.analyze_event_parents()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  ANALYZE events.event, events.event_read;
END $$;
REVOKE EXECUTE ON FUNCTION core.analyze_event_parents() FROM PUBLIC;

-- Down Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP FUNCTION core.analyze_event_parents();
