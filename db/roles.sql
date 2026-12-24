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
-- access.admin_wide_role_guard, core.api_site_retire_guard, core.project_module_api_guard, bim.model_version_guard,
-- bim.file_guard) need no grant. access.admin_wide_permission_keys and access.assert_admin_wide_roles
-- (migration 0022, Q115) are for migrations and the guard only: no service role gets EXECUTE.
-- ---------------------------------------------------------------------
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA core, access, telemetry, events FROM PUBLIC, nexus_api, nexus_worker;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA bim FROM PUBLIC, nexus_api, nexus_worker;       -- migration 0028: trigger functions only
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
                          core.drop_partitions_before(text, timestamptz)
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
GRANT INSERT ON core.project, core.district, core.building, core.level, core.zone TO nexus_api;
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
GRANT UPDATE (name, code, bim_ref, retired_at) ON core.building TO nexus_api;
GRANT UPDATE (name, elevation_m, sort_order, bim_ref, retired_at) ON core.level TO nexus_api;
-- The shape of a building and the height of a level (migration 0027): the light 3D blocks on the map. An admin draws
-- or corrects a shape through the API; the worker's source sync fills it from the model (P2-37). These columns are
-- the worker's only write to the spatial tables: it cannot insert, rename or retire a building or a level.
GRANT UPDATE (footprint, base_elevation_m, height_m, footprint_source, shape_updated_at, shape_updated_by)
  ON core.building TO nexus_api, nexus_worker;
-- elevation_source says where a level's elevation_m came from; it is NULL exactly when elevation_m is. The worker has
-- no UPDATE on elevation_m itself.
GRANT UPDATE (height_m, elevation_source) ON core.level TO nexus_api, nexus_worker;
-- updated_by (migration 0027): who last changed a zone. created_by is written at INSERT only and never updated;
-- updated_at is stamped by the trigger zone_touch.
GRANT UPDATE (level_id, name, kind, boundary, bim_ref, retired_at, updated_by) ON core.zone TO nexus_api;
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
-- writes every row (one set-based statement per run). The API feeds only two modules itself, materials (an applied
-- import) and site_layout (a published model version): it inserts a row and later changes only last_data_at and
-- retired_at, never connected_at, the poll interval or the key of a row. A grant cannot name rows, so the trigger
-- project_module_api_guard refuses an API session any other module, any feed kind but static, and a last_data_at
-- that is cleared, moved back or set more than 5 minutes in the future. Nobody has DELETE. The REVOKE also removes any older, wider column grant.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON core.project_module FROM nexus_api, nexus_worker;
GRANT INSERT (project_id, module_key, source_system, feed_kind, last_data_at) ON core.project_module TO nexus_api;
GRANT UPDATE (last_data_at, retired_at) ON core.project_module TO nexus_api;
GRANT INSERT, UPDATE ON core.project_module TO nexus_worker;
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
-- Model registry (schema bim, migration 0028; docs/proposals/phase2/05-architecture.md sections 8.6 and 8.11).
-- ---------------------------------------------------------------------
-- No schema-wide grant: each table is named. Both roles read the four tables. Nobody has DELETE or TRUNCATE (rows are
-- retired, never deleted). The REVOKE also removes any older, wider grant before the narrow ones are given back.
-- API: it makes models, versions (always a draft: no INSERT of status), file rows (always pending: no INSERT of state)
-- and element links. It never chooses created_at, updated_at or checked_at, never changes the identity of a row or
-- what the admin declared (manifest, delivery, provider_ref, georeference, declared size and hash), and never writes
-- the worker's check results (check_report, check_claimed_at, check_attempts, checked_at, reject_reason).
-- Worker: no INSERT anywhere (it never makes a version). It updates only the check columns of a version and the
-- state, reject reason and blob place of a file.
-- A grant cannot name rows or steps, so two triggers do, for both service roles (SQLSTATE 42501):
--   * model_version_guard: the state diagram of 05 section 10.1. Only the worker's check makes a version 'ready' or
--     'failed'; the API submits a draft, publishes a 'ready' or 'superseded' version and retires (also a 'failed'
--     one); only the worker expires a draft (the maintenance job); the worker changes
--     only a version it is checking, and may expire a draft.
--   * file_guard: the API adds files and marks them uploaded only while the version is a draft; the worker marks an
--     uploaded file clean or rejected only while the version is 'checking'.
GRANT USAGE ON SCHEMA bim TO nexus_api, nexus_worker;
REVOKE ALL ON bim.model, bim.model_version, bim.file, bim.element_link FROM nexus_api, nexus_worker;
GRANT SELECT ON bim.model, bim.model_version, bim.file, bim.element_link TO nexus_api, nexus_worker;
GRANT INSERT (id, project_id, building_id, kind, name, created_by) ON bim.model TO nexus_api;
GRANT UPDATE (building_id, name, current_version_id, retired_at, retired_by) ON bim.model TO nexus_api;
GRANT INSERT (id, model_id, project_id, version_no, delivery, provider_ref, georeference, manifest, note, created_by)
  ON bim.model_version TO nexus_api;
GRANT UPDATE (status, submitted_at, published_by, published_at, retired_by, retired_at) ON bim.model_version TO nexus_api;
GRANT INSERT (id, model_version_id, project_id, role, relative_path, level_ref, content_type, size_bytes, sha256,
              blob_container, blob_path) ON bim.file TO nexus_api;
GRANT UPDATE (state, blob_container, blob_path, uploaded_at) ON bim.file TO nexus_api;
GRANT INSERT (id, model_id, project_id, element_key, key_kind, category, level_id, zone_id, asset_id,
              first_version_id, last_seen_version_id, created_by) ON bim.element_link TO nexus_api;
GRANT UPDATE (category, level_id, zone_id, asset_id, last_seen_version_id, retired_at) ON bim.element_link TO nexus_api;
GRANT UPDATE (status, check_report, check_claimed_at, check_attempts, checked_at) ON bim.model_version TO nexus_worker;
GRANT UPDATE (state, reject_reason, blob_container, blob_path) ON bim.file TO nexus_worker;
