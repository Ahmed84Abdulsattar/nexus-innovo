-- =====================================================================
-- Nexus database roles and grants (least privilege)
-- Applied by `pnpm db:migrate` after every migration run, as the role nexus_migrator (which owns every
-- table and function, so it can grant on them). Everything here is idempotent. Because it is re-applied
-- after each run, a table added by a later migration gets its grants without extra work; a migration
-- that needs a table-specific grant adds the GRANT to this file.
-- In Azure, prefer Entra (managed identity) principals mapped to these roles.
-- Kept separate from schema.sql so `pnpm db:check` compares structure only.
--
-- Rules this file keeps:
--   * No default privileges for tables or functions. Partitions that the worker creates at run time
--     therefore get NO grants of their own (access goes through the parent table), and a new function
--     is executable by nobody until it is granted here.
--   * Functions are granted one by one, never "ALL FUNCTIONS" (a future SECURITY DEFINER function must
--     not become callable by the API).
-- =====================================================================
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_migrator') THEN CREATE ROLE nexus_migrator NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api')      THEN CREATE ROLE nexus_api NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker')   THEN CREATE ROLE nexus_worker NOLOGIN; END IF;
END $$;

-- Migrator owns DDL
GRANT ALL ON SCHEMA core, access, telemetry, events, integration, audit TO nexus_migrator;

-- Nothing is granted by default: remove what an older version of this file granted.
ALTER DEFAULT PRIVILEGES FOR ROLE nexus_migrator IN SCHEMA core, access, telemetry, events, integration, audit
  REVOKE SELECT ON TABLES FROM nexus_api, nexus_worker;
ALTER DEFAULT PRIVILEGES FOR ROLE nexus_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------
-- Functions: explicit grants. PUBLIC loses EXECUTE on every function in the Nexus schemas first.
-- Trigger functions (core.touch_updated_at, access.notify_access_change, events.guard_event_worker_update,
-- core.project_field_owner, core.project_source_worker_insert, events.data_issue_resolution_guard,
-- access.admin_wide_role_guard, core.api_site_retire_guard, core.zone_parent_project_guard, bim.model_version_guard,
-- bim.model_guard, bim.source_catalogue_guard, bim.source_item_cycle_guard, bim.floor_plan_guard, core.spatial_source_guard) need no grant. access.admin_wide_permission_keys and access.assert_admin_wide_roles
-- (migration 0022, Q115) are for migrations and the guard only: no service role gets EXECUTE.
-- ---------------------------------------------------------------------
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA core, access, telemetry, events FROM PUBLIC, nexus_api, nexus_worker;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA bim FROM PUBLIC, nexus_api, nexus_worker;       -- migrations 0029 and 0032: trigger functions only
-- API: who has which roles and projects (docs/06 section 5).
GRANT EXECUTE ON FUNCTION access.user_roles(uuid, uuid[]), access.user_project_ids(uuid, uuid[]) TO nexus_api;
-- Exact-name key (ADR 0012): the admin API checks duplicate names, the worker's linking step matches sites.
GRANT EXECUTE ON FUNCTION core.normalise_name(text) TO nexus_api, nexus_worker;
-- History reads scope by the project in force at a time (core.asset_project_period). The periods are written only by a
-- SECURITY DEFINER trigger, so no role gets INSERT, UPDATE or DELETE on the table.
GRANT EXECUTE ON FUNCTION core.asset_project_at(uuid, timestamptz) TO nexus_api, nexus_worker;
-- Worker: rollups (SECURITY INVOKER: they write with the worker's own INSERT rights) and partition
-- maintenance (SECURITY DEFINER with a pinned search_path, owned by nexus_migrator, see db/schema.sql).
GRANT EXECUTE ON FUNCTION telemetry.refresh_rollup_5m(timestamptz, timestamptz, uuid[]),
                          telemetry.refresh_rollup_combine(regclass, regclass, interval, timestamptz, timestamptz, text, uuid[]),
                          core.create_range_partitions(text, text, date, int),
                          core.drop_partitions_before(text, timestamptz),
                          core.analyze_event_parents()                      -- daily ANALYZE of the events parents (0039, Q734)
  TO nexus_worker;

-- ---------------------------------------------------------------------
-- Reads
-- ---------------------------------------------------------------------
GRANT USAGE ON SCHEMA core, access, telemetry, events, integration, audit TO nexus_api;
GRANT USAGE ON SCHEMA core, telemetry, events, integration TO nexus_worker;
REVOKE USAGE ON SCHEMA access, audit FROM nexus_worker;       -- the worker has no business with users or the audit log
GRANT SELECT ON ALL TABLES IN SCHEMA core, access, telemetry, events, integration, audit TO nexus_api;
GRANT SELECT ON ALL TABLES IN SCHEMA core, telemetry, events, integration TO nexus_worker;
REVOKE ALL ON ALL TABLES IN SCHEMA access, audit FROM nexus_worker;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA core, access, telemetry, events, integration, audit TO nexus_api;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA core, telemetry, events, integration TO nexus_worker;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA access, audit FROM nexus_worker;

-- ---------------------------------------------------------------------
-- API writes: access admin, read state, audit, admin-held fields, settings, linking
-- ---------------------------------------------------------------------
-- Users sign in (insert/update, never delete: deactivate with is_active). Roles, permissions and
-- role_permission are reference data changed only by migrations, so the API cannot grant itself rights.
-- Users are inserted at sign-in and updated only in the columns the API changes (not entra_oid, tenant_id, id).
REVOKE UPDATE ON access.app_user FROM nexus_api;
GRANT INSERT ON access.app_user TO nexus_api;
GRANT UPDATE (email, display_name, job_title, last_seen_at, is_active, last_group_ids, groups_seen_at)
  ON access.app_user TO nexus_api;
GRANT INSERT, UPDATE, DELETE ON access.group_role, access.user_role, access.project_access TO nexus_api;
GRANT INSERT, UPDATE, DELETE ON events.event_read, events.read_marker TO nexus_api;           -- R-41 read state (docs/06 section 3, item 11)
-- Audit rows are insert-only, and the API fills only the columns a writer chooses: no `at` (no
-- backdating) and no `id` (no OVERRIDING SYSTEM VALUE). Reads come from the schema-wide SELECT above.
REVOKE INSERT ON audit.log FROM nexus_api;
GRANT INSERT (user_id, action, target_type, target_id, details, ip, user_agent, correlation_id)
  ON audit.log TO nexus_api;
-- R-63 admin projects. New rows may be inserted (an admin-created project or spatial row carries its
-- own identity), but UPDATE is limited to the admin-held columns: id and created_at are never changed.
-- A project's source ids live in core.project_source (ADR 0012), whose grants are below. `retired_at` on
-- a project is the admin's retire / restore (S3-09; never a delete, CLAUDE.md rule 8). The field owners
-- location_origin and type_origin (migration 0020) are not granted: the trigger project_field_owner sets them to
-- 'admin' on every API insert and whenever the API changes the position or the type.
GRANT INSERT ON core.project, core.district TO nexus_api;
-- Spatial rows (migration 0028, ADR 0026): the worker fills buildings, levels and zones from the model, and nobody
-- enters project data, so the API only reads them. The REVOKE takes back the phase 1 grants (INSERT, and UPDATE of the
-- admin-held columns) on a database that has them; no route used them.
REVOKE INSERT, UPDATE ON core.building, core.level, core.zone FROM nexus_api;
GRANT UPDATE (name, code, state, state_origin, project_type, district_id, address, latitude, longitude,
              boundary, timezone, client_name, consultant_name, manager_name, retired_at) ON core.project TO nexus_api;
-- Source links (ADR 0012 section 1): the API inserts links (an admin links or registers a source id) and may
-- change only feeds_fields and the unlink columns. Never project_id, source_system, external_id,
-- link_method, linked_at or linked_by. Nobody has DELETE: unlinking keeps the row as history. And retired_at, for the
-- admin action "retire this site" (migration 0023): the trigger project_source_api_retire lets the API only set it, on
-- the link in force of a retired site record.
-- Column-limited INSERT: an admin link names its project, source id and (if the source had reported it) the
-- to-do item's first_seen_at and payload; never the worker's bookkeeping. Not link_method: it defaults to 'admin', so the API
-- can only make admin links (a role-name trigger would not fire when the API logs in as an Entra member of nexus_api).
REVOKE INSERT ON core.project_source FROM nexus_api, nexus_worker;
GRANT INSERT (project_id, source_system, external_id, feeds_fields, linked_by, first_seen_at, source_payload)
  ON core.project_source TO nexus_api;
GRANT UPDATE (feeds_fields, unlinked_at, unlinked_by, unlink_reason, retired_at) ON core.project_source TO nexus_api;
GRANT UPDATE (name, emirate) ON core.district TO nexus_api;
-- The worker's writes to the spatial tables (migrations 0028 and 0029, ADR 0026). The shape of a building (the light
-- 3D blocks on the map), a level's elevation, its source and its height, and the zones: all read from the model. The
-- API has none of these. The worker also upserts and retires the buildings and levels of a model (Q459). It never
-- chooses created_at or updated_at, and never changes the identity or the source key of a row. Nobody has DELETE.
-- The trigger function core.spatial_source_guard (on the three tables; SQLSTATE 42501) keeps the rows apart: a worker
-- session writes only rows whose source_system is 'bim' and places them only in a building of the model, and an API
-- session never writes one (defence in depth: the API has no grant). For every session, a zone on a level is in the
-- project of that level's building (SQLSTATE 23514).
-- Who writes what (P2-INTEG-A, Q712; comments only). The model sync (P2-50) inserts id, project_id, name, source_system
-- and external_id, and updates name and retired_at. RESERVED, written by no code yet: the INSERT of `code` (no task
-- has a source for it; the model sync leaves it NULL) and of `bim_ref` (route A1, P2-21, when a scene layer is
-- published), and the UPDATE of `bim_ref` (P2-21). The UPDATE of the shape columns (footprint to
-- shape_source_version_id) is for P2-48b (shape fill); until it is wired they stay NULL and the API answers
-- `not_read_yet` (P2-48a).
GRANT INSERT (id, project_id, name, code, bim_ref, source_system, external_id) ON core.building TO nexus_worker;
-- base_elevation_m is granted but unused: no source gives it, and the shape fill never writes it (P2-48b review N5).
GRANT UPDATE (name, bim_ref, retired_at, footprint, footprint_source, footprint_kind, footprint_missing_reason,
              base_elevation_m, height_m, shape_updated_at, shape_source_version_id) ON core.building TO nexus_worker;
-- model_level_guid (migration 0032): the level's unique id inside its model. Worker only; the API reads it.
-- RESERVED (Q712): `bim_ref` (INSERT and UPDATE) is written by no code yet; route A1 (P2-21) is the task that stores a
-- level's `arcgisLevelValue` there, which the buildings route already reads. The model sync (P2-50) writes the rest.
GRANT INSERT (id, building_id, name, elevation_m, sort_order, bim_ref, source_system, external_id, height_m, elevation_source,
              model_level_guid)
  ON core.level TO nexus_worker;
GRANT UPDATE (name, elevation_m, sort_order, bim_ref, retired_at, height_m, elevation_source, model_level_guid)
  ON core.level TO nexus_worker;
GRANT INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
  ON core.zone TO nexus_worker;
GRANT UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone TO nexus_worker;
GRANT UPDATE (project_id, asset_type_id, building_id, level_id, zone_id) ON core.asset TO nexus_api;    -- assign/link assets (not `kind`: set by the connector, ADR 0009)
GRANT INSERT, UPDATE ON core.asset_type, core.feature_flag TO nexus_api;                            -- incl. asset_type.poll_interval_seconds (ADR 0006)
-- core.setting: INSERT, and UPDATE of the edited columns only. The sensitive keys (budget.*, poll.*, retention.*,
-- catalogue.retire_*, privacy.*, linking.*, access.admin_check_recent_days) are refused to every member of
-- nexus_api by the trigger setting_guard_write (migration 0011, Q53); the settings screen also keeps an allowlist.
GRANT INSERT ON core.setting TO nexus_api;
REVOKE UPDATE ON core.setting FROM nexus_api;
GRANT UPDATE (value, updated_at) ON core.setting TO nexus_api;
-- The environment marker (migration 0011) is written by nexus_migrator only; the apps read it at boot (S8-01 L3).
REVOKE ALL ON public.nexus_environment FROM PUBLIC, nexus_api, nexus_worker;
GRANT SELECT ON public.nexus_environment TO nexus_api, nexus_worker;
GRANT INSERT, UPDATE, DELETE ON telemetry.status_map TO nexus_api;
GRANT UPDATE (display_name, unit, category, is_hidden) ON telemetry.parameter TO nexus_api;           -- fill gaps only
GRANT UPDATE ON integration.link_todo TO nexus_api;
-- Location history is not the API's (Q71 security review, second round L-b). Positions stored before a category was
-- withheld, or before Q71 hid unreviewed categories, stay in this table (rows are never deleted; the purge is open
-- question Q74), and no endpoint reads it (apps/api/test/location-history-guard.test.ts). The database enforces
-- that: nexus_api has no SELECT on the parent or on any partition that exists now. Partitions created later get no
-- grants at all (no default privileges), and a read through the parent needs the parent's privilege. The worker
-- keeps SELECT (it writes the history and its maintenance prunes it).
REVOKE ALL ON telemetry.asset_location_history FROM nexus_api;
DO $$
DECLARE child regclass;
BEGIN
  -- pg_partition_tree lists partitions at every level (pg_inherits only the direct children; final review Low-3).
  FOR child IN
    SELECT t.relid FROM pg_partition_tree('telemetry.asset_location_history'::regclass) t
     WHERE t.relid <> 'telemetry.asset_location_history'::regclass
  LOOP
    EXECUTE format('REVOKE ALL ON %s FROM nexus_api', child);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- Worker writes: synced data, telemetry, events, integration bookkeeping. No DELETE except where a job needs it.
-- ---------------------------------------------------------------------
GRANT INSERT, UPDATE ON core.project, core.asset, core.asset_type TO nexus_worker;
-- Source links: the worker inserts (it creates a project from a site, or links by exact name) and updates only
-- what the source reports. It cannot move a link to another project or change who made it (ADR 0012).
GRANT INSERT (project_id, source_system, external_id, link_method, feeds_fields, source_name, source_payload, first_seen_at, last_seen_at)
  ON core.project_source TO nexus_worker;
GRANT UPDATE (source_name, source_payload, first_seen_at, last_seen_at, retired_at) ON core.project_source TO nexus_worker;
-- A project the worker creates from a site (linking.create_projects_for_new_sites) carries its name and, from the
-- site record, its position and type (D21-06, Q79); the column defaults give state 'unknown'. Everything else about
-- a project is an admin's (S3-02 security review, L4).
REVOKE INSERT, UPDATE ON core.project FROM nexus_worker;
GRANT INSERT (name, latitude, longitude, project_type) ON core.project TO nexus_worker;
-- The worker updates only the source-owned position and type (fed by the link with feeds_fields, ADR 0012 section 4.4
-- as amended by D21-06) and retired_at (project retirement, ADR 0012 section 5). Never name, state, name_changed_at,
-- the owners or anything else. The trigger project_field_owner (migration 0020) refuses a change of an admin-owned
-- field, a change without an active feeding link, a NULL, an owner change, clearing retired_at (never un-retire), and
-- retiring a project unless its own created link is retired and no other link is active; it stamps retired_at now().
-- A project's own created link has linked_at = the project's created_at, and no app session can choose either: neither
-- role may set linked_at, the trigger stamps created_at = now() on every API and worker insert (nexus_api has table-wide
-- INSERT on core.project), and the trigger project_source_worker_insert refuses a worker 'created' link for a project
-- not created in the same transaction, and feeds_fields on any other link (the column grant above includes both).
GRANT UPDATE (latitude, longitude, project_type, retired_at) ON core.project TO nexus_worker;
-- Site records (migration 0020): the catalogue sync inserts a site and updates what the source reports, last_seen_at
-- and retired_at (set by the safe-retire rule, cleared when the site comes back). Never external_id, source_system or
-- first_seen_at after insert. Nobody has DELETE. The API reads, and may set retired_at only (the admin action "retire
-- this site", migration 0023): the trigger source_site_api_retire refuses to clear or move it and stamps now().
REVOKE ALL ON core.source_site FROM nexus_worker, nexus_api;
GRANT SELECT ON core.source_site TO nexus_worker, nexus_api;
GRANT UPDATE (retired_at) ON core.source_site TO nexus_api;
GRANT INSERT (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude, first_seen_at, last_seen_at)
  ON core.source_site TO nexus_worker;
GRANT UPDATE (name, site_type_id, site_type_name, latitude, longitude, last_seen_at, retired_at)
  ON core.source_site TO nexus_worker;
-- Modules of a project (migration 0026, phase 2; docs/proposals/phase2/05-architecture.md section 8.11). The worker
-- is the only writer (one set-based statement per run). The API only reads (migration worker_only, ADR 0026): it
-- feeds no module itself any more, so its INSERT and UPDATE are revoked and the trigger project_module_api_guard is
-- gone. Nobody has DELETE. The REVOKE also takes back the older column grants on a database that has them.
-- The worker's grant is the columns its two steps write (migration 0036, P2-50b; module-freshness.step.ts and
-- bim-model-sync/model-sync-step.ts): never connected_at, and never the key or feed_kind of a row after the insert.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON core.project_module FROM nexus_api, nexus_worker;
GRANT INSERT (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, last_checked_at)
  ON core.project_module TO nexus_worker;
GRANT UPDATE (poll_interval_seconds, last_data_at, last_checked_at, retired_at) ON core.project_module TO nexus_worker;
GRANT INSERT, UPDATE ON ALL TABLES IN SCHEMA telemetry TO nexus_worker;
REVOKE INSERT, UPDATE ON telemetry.status_map FROM nexus_worker;       -- display mapping is managed by admins (API)
-- events.event: events never change (ADR 0015 section 3.3, migration 0015). The worker inserts an event once and may
-- later fill only the links that were unknown when it was stored (asset_id, project_id); every DATOMS column, the BIM
-- links, id, occurred_at (the partition key: moving a row into an old partition would defeat the retention floor in
-- core.drop_partitions_before), source_system, external_id and received_at stay as written. The trigger
-- event_guard_worker_update also refuses a change of a link that is already set (fill once). The REVOKE removes the
-- older, wider column list too (revoking a table privilege revokes the column privileges of the same kind).
GRANT INSERT ON events.event TO nexus_worker;
REVOKE UPDATE ON events.event FROM nexus_worker;
GRANT UPDATE (asset_id, project_id) ON events.event TO nexus_worker;
-- The partitions of events.event are tables of their own: neither app role may write them directly (D21-03d security
-- review L2), so every write goes through the parent, its column grant and the fill-once trigger. SELECT on them comes
-- from the schema-wide grant above. Partitions created later get no grants at all (no default privileges).
DO $$
DECLARE child regclass;
BEGIN
  FOR child IN
    SELECT t.relid FROM pg_partition_tree('events.event'::regclass) t
     WHERE t.relid <> 'events.event'::regclass
  LOOP
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON %s FROM nexus_worker, nexus_api', child);
  END LOOP;
END $$;
-- (no access to the read-state tables events.event_read and its partitions, below)
GRANT INSERT, UPDATE ON ALL TABLES IN SCHEMA integration TO nexus_worker;
-- Least privilege (S3-03 security review): the call log is append-only for the worker, and the live poll
-- changes only data_type and last_seen_at of the parameter dictionary (it inserts new rows).
REVOKE UPDATE ON integration.api_call FROM nexus_worker;
REVOKE UPDATE ON telemetry.parameter FROM nexus_worker;
GRANT UPDATE (data_type, last_seen_at) ON telemetry.parameter TO nexus_worker;
-- The poll inserts a new dictionary row with only its identity and data type (apps/worker/src/poll/poll-store.ts);
-- display name, unit, category, hidden flag, display_format and energy_role are admin or migration data the worker
-- may not set, not even on insert (0017 security review M1). The REVOKE also removes any older column INSERT grant.
REVOKE INSERT ON telemetry.parameter FROM nexus_worker;
GRANT INSERT (source_system, source_type_name, key, data_type) ON telemetry.parameter TO nexus_worker;
-- The linking writes only these columns of a to-do item: it never changes who an item is about (source system,
-- entity type, id), nor who resolved it (resolved_by is cleared when a retired project reopens an item).
REVOKE INSERT, UPDATE ON integration.link_todo FROM nexus_worker;
GRANT INSERT (source_system, entity_type, external_id, payload, suggested_project_id) ON integration.link_todo TO nexus_worker;
GRANT UPDATE (payload, suggested_project_id, status, resolved_by, resolved_at) ON integration.link_todo TO nexus_worker;
-- A trigger (core.link_todo_worker_resolver) lets the worker clear resolved_by but never set it to a user.
GRANT DELETE ON integration.sync_run TO nexus_worker;                  -- maintenance prunes old run history
-- Per-user read state is API-only. The partitions of events.event_read are separate tables: the worker
-- gets nothing on them, not even SELECT. (Partitions created later by core.create_range_partitions get
-- no grants at all, because there are no default privileges.)
REVOKE ALL ON events.event_read, events.read_marker FROM nexus_worker;
DO $$
DECLARE child regclass;
BEGIN
  FOR child IN
    SELECT i.inhrelid::regclass FROM pg_inherits i WHERE i.inhparent = 'events.event_read'::regclass
  LOOP
    EXECUTE format('REVOKE ALL ON %s FROM nexus_worker', child);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- Data issue reports (ADR 0016, migration 0021): user notes about data, never DATOMS events.
-- ---------------------------------------------------------------------
-- The API inserts a report (never id, reported_at, status or the resolution: no backdating, no pre-resolved report)
-- and may later update only status, resolved_by and resolution_note: resolved_at is stamped now() by the trigger
-- data_issue_resolution_guard (which also clears the three on reopen and refuses any other change of them), and
-- updated_at by the touch trigger. It can never rewrite who reported what, when, or
-- about which project, asset, parameter or time (description, reported_by, reported_at, project_id, asset_id,
-- parameter_key, data_from, data_to, context). Read rows are inserted with read_at = now() only and never updated.
-- Nobody has DELETE or TRUNCATE: reports and read rows are kept (no purge, ADR 0016 section 6). The REVOKE ALL also
-- removes what the schema-wide grants above gave, before the narrow grants are given back.
REVOKE ALL ON events.data_issue, events.data_issue_read FROM nexus_api;
GRANT SELECT ON events.data_issue, events.data_issue_read TO nexus_api;
GRANT INSERT (project_id, asset_id, parameter_key, data_from, data_to, context, description, reported_by)
  ON events.data_issue TO nexus_api;
GRANT UPDATE (status, resolved_by, resolution_note) ON events.data_issue TO nexus_api;
GRANT INSERT (user_id, data_issue_id) ON events.data_issue_read TO nexus_api;
-- The worker has NO privilege on either table, not even SELECT (the schema-wide events grant above would give it
-- one): it never reads or writes user text. db/test/data-issues.test.ts checks 42501 for every statement.
REVOKE ALL ON events.data_issue, events.data_issue_read FROM nexus_worker;

-- ---------------------------------------------------------------------
-- Model registry (schema bim, migration 0029; docs/proposals/phase2/05-architecture.md sections 8.6 and 8.11).
-- ---------------------------------------------------------------------
-- No schema-wide grant: each table is named. Both roles read the two tables. Nobody has DELETE or TRUNCATE (rows are
-- retired, never deleted). The REVOKE also removes any older, wider grant before the narrow ones are given back.
-- ADR 0026: the registry is a read copy that the worker fills from Autodesk.
-- API: SELECT only.
-- Worker: it makes models and versions (always 'syncing': no INSERT of status) and moves a version through the sync
-- life cycle. It never chooses created_at or updated_at and never changes the identity of a row.
-- Two triggers (SQLSTATE 42501 for a service session): model_guard lets only the worker write a model, and for every
-- session a model's building is a building of the model (source system bim; SQLSTATE 23514). A grant cannot name
-- steps, so model_version_guard does: only the worker writes a
-- version, a new one is 'syncing', and the steps are syncing -> ready | failed | retired, failed -> syncing | retired,
-- ready -> superseded | retired, superseded -> ready | retired.
GRANT USAGE ON SCHEMA bim TO nexus_api, nexus_worker;
REVOKE ALL ON bim.model, bim.model_version FROM nexus_api, nexus_worker;
GRANT SELECT ON bim.model, bim.model_version TO nexus_api, nexus_worker;
GRANT INSERT (id, project_id, building_id, kind, name, source_system, external_id) ON bim.model TO nexus_worker;
GRANT UPDATE (building_id, name, retired_at) ON bim.model TO nexus_worker;
GRANT INSERT (id, model_id, project_id, version_no, source_version_id, delivery, provider_ref)
  ON bim.model_version TO nexus_worker;
GRANT UPDATE (status, failure_reason, ready_at, retired_at) ON bim.model_version TO nexus_worker;

-- ---------------------------------------------------------------------
-- Source catalogue (schema bim, migration 0032; docs/proposals/phase2/05-architecture.md section 8.6a; ADR 0025, 0026).
-- ---------------------------------------------------------------------
-- A read copy of what the model source lists, filled by the worker job bim-source-sync and its steps. No schema-wide
-- grant: each table is named. Nobody has DELETE or TRUNCATE (rows are retired, never deleted). The REVOKE also removes
-- any older, wider grant before the narrow ones are given back.
-- API: SELECT on what a level's plan is read from: the link, its view, the versions, and the file through the view
-- bim.api_source_item, and its sheets and views through bim.api_source_view. Nothing on bim.source_item,
-- bim.source_view, bim.source_project and bim.source_level.
-- Worker: it inserts what the source lists and updates what the source can change, the miss count and retired_at. It
-- never changes the key of a row (source system, external id, the project or file a row belongs to, the kind of an
-- item) and never chooses first_seen_at, created_at or updated_at. A floor plan link is inserted and retired, never
-- changed.
-- The API reads the catalogue's files only through the view bim.api_source_item (a file named by a live floor plan
-- link or a live model of the same project; a few columns): it has NO SELECT on bim.source_item (M4).
-- Triggers: source_catalogue_guard (the five source_* tables) and floor_plan_guard refuse a write by an API session
-- (SQLSTATE 42501; defence in depth). For every session (23514): a plan's level is a model level of the plan's
-- project and its view is a 2D view of a file that feeds that project; a folder is never below itself
-- (source_item_cycle_guard).
REVOKE ALL ON bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level, bim.floor_plan,
  bim.api_source_item, bim.api_source_view
  FROM nexus_api, nexus_worker;
GRANT SELECT ON bim.api_source_item, bim.api_source_view, bim.source_version, bim.floor_plan TO nexus_api;
GRANT SELECT ON bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level,
  bim.floor_plan TO nexus_worker;
-- job_number, job_number_misses and source_item.model_sync_failed_at: migration 0035 (P2-50), the key a source
-- project is linked by, its miss count (review M2), and the back-off of a file the model sync failed on (L4).
GRANT INSERT (id, source_system, external_id, hub_external_id, hub_name, name, region, job_number)
  ON bim.source_project TO nexus_worker;
GRANT UPDATE (hub_external_id, hub_name, name, region, project_id, walk_requested_at, last_walk_at,
              last_walk_complete, walk_started_at, last_walk_attempt_at, walk_failed_runs, missed_reads, retired_at,
              job_number, job_number_misses)
  ON bim.source_project TO nexus_worker;
GRANT INSERT (id, source_project_id, external_id, parent_id, kind, name, path, file_type, latest_version_no)
  ON bim.source_item TO nexus_worker;
GRANT UPDATE (parent_id, name, path, file_type, latest_version_no, tracked, walk_seen_at, walk_listed_at, missed_reads,
              retired_at, model_sync_failed_at)
  ON bim.source_item TO nexus_worker;
-- RESERVED (Q712): the INSERT of `derivative_state` is written by no code yet. The catalogue sync (P2-28) inserts a
-- version without it, and the levels and plans step (P2-39) sets it by UPDATE when it reads the version. The INSERT
-- is for the wiring of the real connector (Q527) if its version list reports the state with the version.
GRANT INSERT (id, source_item_id, external_id, version_no, source_created_at, size_bytes, authoring_version,
              has_derivative, derivative_state)
  ON bim.source_version TO nexus_worker;
-- translate_*: migration 0041 (P2-OSS, ADR 0027), the model-translate step's bookkeeping of a Forge bucket file's
-- conversion order. UPDATE only: the step never inserts a version.
GRANT UPDATE (version_no, source_created_at, size_bytes, authoring_version, has_derivative, derivative_state,
              missed_reads, retired_at, detail_read_at, detail_tried_at, translate_requested_at,
              translate_checked_at, translate_result, translate_source_state, translate_tries)
  ON bim.source_version TO nexus_worker;
GRANT INSERT (id, source_item_id, external_id, name, kind, dimension, first_seen_version_id, last_seen_version_id)
  ON bim.source_view TO nexus_worker;
GRANT UPDATE (name, kind, dimension, last_seen_version_id, retired_at) ON bim.source_view TO nexus_worker;
-- plan_view_id and detail_read_at: migration 0033 (P2-39), the step that reads what is inside a file version.
GRANT INSERT (id, source_item_id, level_guid, name, elevation, elevation_unit, height, building_story,
              first_seen_version_id, last_seen_version_id, plan_view_id)
  ON bim.source_level TO nexus_worker;
GRANT UPDATE (level_guid, name, elevation, elevation_unit, height, building_story, last_seen_version_id, retired_at,
              plan_view_id)
  ON bim.source_level TO nexus_worker;
GRANT INSERT (id, project_id, level_id, source_view_id, source_item_id) ON bim.floor_plan TO nexus_worker;
GRANT UPDATE (retired_at) ON bim.floor_plan TO nexus_worker;
