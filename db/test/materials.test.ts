import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0029_materials (P2-10; ADR 0021; docs/proposals/phase2/05-architecture.md sections 8.7 and 8.11): the four
 * tables of the schema materials, their checks and keys, the source system, the settings, the opening of the settings
 * guard for the column map, the grants of both service roles and the down.
 * In Azure the API logs in as a MEMBER of nexus_api, so both are tried.
 */

/** 0029 and every migration after it: the down tests revert them all, so a later migration does not break them. */
const FROM_0029 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0029_materials')
  .sort();

/**
 * The seed of `materials.column_map.materials_sheet`, written out: all 11 fields. It must equal
 * DEFAULT_MATERIALS_COLUMN_MAP of packages/connectors/materials-sheet (Q419); this package cannot import it, so a test
 * of P2-12 compares the stored row with the parser's constant.
 */
const DEFAULT_MAP = {
  version: 1,
  columns: {
    serialNo: 'Serial No',
    package: 'Package',
    status: 'Status',
    description: 'Description',
    supplier: 'Supplier',
    lpoNumber: 'LPO number',
    orderDate: 'Order date',
    requiredOnSiteDate: 'Required-on-site date',
    expectedDeliveryDate: 'Expected delivery date',
    sourceUpdatedAt: 'Last update',
    remarks: 'Remarks',
  },
  ignoredColumns: [],
};
const MAP_KEY = 'materials.column_map.materials_sheet';
const LIMIT_KEYS = ['materials.max_cell_chars', 'materials.max_file_bytes', 'materials.max_rows', 'materials.retire_confirm_fraction'];
const TABLES = ['import', 'material_package', 'package_history', 'status_label'] as const;
const COUNTS = { rows: 2, created: 2, changed: 0, retired: 0, restored: 0, unchanged: 0 };
const SHA = 'a'.repeat(64);

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0029_materials (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let user: string;
  const entraApi = `nexus_test_mat_${randomBytes(4).toString('hex')}`;

  const connectTo = async <T>(adminUrl: string, who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(adminUrl);
    if (who === 'entra') {
      url.username = entraApi;
      url.password = '';
    }
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      if (who !== 'entra') await c.query(`SET ROLE "${who}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  const connect = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => connectTo(db.adminUrl, who, fn);

  const project = async (c: pg.Client = admin): Promise<string> =>
    (await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${randomBytes(4).toString('hex')}`]))
      .rows[0]!.id;
  const appUser = async (c: pg.Client = admin): Promise<string> =>
    (
      await c.query<{ id: string }>(`INSERT INTO access.app_user (entra_oid, tenant_id) VALUES ($1, $2) RETURNING id`, [
        randomUUID(),
        randomUUID(),
      ])
    ).rows[0]!.id;

  /** One applied import. `over` replaces a column value (a SQL parameter). */
  const importRow = async (c: pg.Client, projectId: string, over: Record<string, unknown> = {}, by: string = user): Promise<string> => {
    const row: Record<string, unknown> = {
      project_id: projectId,
      source_system: 'materials_sheet',
      file_name: 'store list.xlsx',
      file_sha256: SHA,
      file_bytes: 1024,
      column_map_version: 1,
      counts: JSON.stringify(COUNTS),
      imported_by: by,
      ...over,
    };
    const cols = Object.keys(row);
    const res = await c.query<{ id: string }>(
      `INSERT INTO materials.import (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
    return res.rows[0]!.id;
  };
  /** One material. `over` replaces or adds a column value. */
  const packageRow = async (
    c: pg.Client,
    projectId: string,
    importId: string,
    serial: string,
    over: Record<string, unknown> = {},
  ): Promise<string> => {
    const row: Record<string, unknown> = {
      project_id: projectId,
      source_system: 'materials_sheet',
      external_id: serial,
      serial_no: serial,
      package: 'Chillers',
      source_state: 'Ordered',
      last_import_id: importId,
      ...over,
    };
    const cols = Object.keys(row);
    const res = await c.query<{ id: string }>(
      `INSERT INTO materials.material_package (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
    return res.rows[0]!.id;
  };
  const historyRow = (c: pg.Client, packageId: string, projectId: string, importId: string, change: string, fields: unknown = null) =>
    c.query(
      `INSERT INTO materials.package_history (package_id, project_id, import_id, change, source_state, changed_fields)
       VALUES ($1, $2, $3, $4, 'Ordered', $5)`,
      [packageId, projectId, importId, change, fields === null ? null : JSON.stringify(fields)],
    );
  const setting = async (key: string, c: pg.Client = admin): Promise<unknown> =>
    (await c.query<{ value: unknown }>(`SELECT value FROM core.setting WHERE key = $1`, [key])).rows[0]?.value;

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    user = await appUser();
  }, 120_000);
  afterAll(async () => {
    await admin?.query(`DROP ROLE IF EXISTS "${entraApi}"`);
    await admin?.end();
    await db?.drop();
  });

  // ---- Structure ----

  it('has the four tables of the design, with their columns, and they start empty', async () => {
    const cols = await admin.query<{ t: string; c: string; ty: string; n: boolean; d: string | null }>(
      `SELECT c.relname::text AS t, a.attname::text AS c, format_type(a.atttypid, a.atttypmod) AS ty, a.attnotnull AS n,
              pg_get_expr(d.adbin, d.adrelid) AS d
         FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'materials'
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE c.relkind = 'r' ORDER BY c.relname, a.attnum`,
    );
    const of = (table: string) =>
      cols.rows.filter((r) => r.t === table).map((r) => `${r.c} ${r.ty}${r.n ? ' not null' : ''}${r.d ? ` default ${r.d}` : ''}`);
    expect([...new Set(cols.rows.map((r) => r.t))]).toEqual([...TABLES]);
    expect(of('import')).toEqual([
      'id uuid not null default gen_random_uuid()',
      'project_id uuid not null',
      'source_system text not null',
      'file_name text not null',
      'file_sha256 text not null',
      'file_bytes integer not null',
      'column_map_version integer not null',
      'counts jsonb not null',
      'imported_by uuid not null',
      'imported_at timestamp with time zone not null default now()',
    ]);
    expect(of('material_package')).toEqual([
      'id uuid not null default gen_random_uuid()',
      'project_id uuid not null',
      'source_system text not null',
      'external_id text not null',
      'serial_no text not null',
      'package text not null',
      'description text',
      'supplier text',
      'lpo_number text',
      'order_date date',
      'required_on_site_date date',
      'expected_delivery_date date',
      'source_state text not null',
      'source_updated_at date',
      'remarks text',
      'building_id uuid',
      'level_id uuid',
      'zone_id uuid',
      'last_import_id uuid not null',
      'retired_at timestamp with time zone',
      'created_at timestamp with time zone not null default now()',
      'updated_at timestamp with time zone not null default now()',
    ]);
    expect(of('package_history')).toEqual([
      'id bigint not null',
      'package_id uuid not null',
      'project_id uuid not null',
      'import_id uuid not null',
      'change text not null',
      'source_state text',
      'source_updated_at date',
      'changed_fields jsonb',
      'at timestamp with time zone not null default now()',
    ]);
    expect(of('status_label')).toEqual([
      'source_system text not null',
      'source_value text not null',
      'display_tone text not null',
      "sort_order integer not null default 0",
      'updated_by uuid',
      'updated_at timestamp with time zone not null default now()',
    ]);
    // An import record holds applied imports only: no status and no errors column. No price and no person name.
    expect(cols.rows.filter((r) => /status$|error|price|amount|cost|name$/.test(r.c)).map((r) => `${r.t}.${r.c}`)).toEqual([
      'import.file_name',
    ]);
    for (const t of TABLES) {
      expect((await admin.query(`SELECT 1 FROM materials.${t}`)).rowCount, t).toBe(0);
    }
  });

  it('has the keys, the foreign keys and the indexes of the design; no row-level security', async () => {
    const meta = await admin.query<{ t: string; keys: string[]; fks: string[]; rls: boolean; options: string[] | null }>(
      `SELECT c.relname::text AS t, c.relrowsecurity AS rls, c.reloptions AS options,
              (SELECT array_agg(pg_get_constraintdef(oid) ORDER BY 1) FROM pg_constraint
                WHERE conrelid = c.oid AND contype IN ('p', 'u')) AS keys,
              (SELECT array_agg(pg_get_constraintdef(oid) ORDER BY 1) FROM pg_constraint
                WHERE conrelid = c.oid AND contype = 'f') AS fks
         FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'materials'
        WHERE c.relkind = 'r' ORDER BY c.relname`,
    );
    // Sorted here, not by the server: its collation may ignore punctuation.
    const by = Object.fromEntries(meta.rows.map((r) => [r.t, { ...r, keys: [...(r.keys ?? [])].sort(), fks: [...(r.fks ?? [])].sort() }]));
    for (const r of meta.rows) {
      expect(r.rls, r.t).toBe(false);
      expect(r.options, r.t).toBeNull();
    }
    expect(by['import']!.keys).toEqual(['PRIMARY KEY (id)', 'UNIQUE (id, project_id)']);
    expect(by['import']!.fks).toEqual([
      'FOREIGN KEY (imported_by) REFERENCES access.app_user(id)',
      'FOREIGN KEY (project_id) REFERENCES core.project(id)',
      'FOREIGN KEY (source_system) REFERENCES core.source_system(code)',
    ]);
    expect(by['material_package']!.keys).toEqual([
      'PRIMARY KEY (id)',
      'UNIQUE (id, project_id)',
      'UNIQUE (project_id, source_system, external_id)',
    ]);
    expect(by['material_package']!.fks).toEqual([
      'FOREIGN KEY (building_id) REFERENCES core.building(id)',
      'FOREIGN KEY (building_id, project_id) REFERENCES core.building(id, project_id)',
      'FOREIGN KEY (last_import_id, project_id) REFERENCES materials.import(id, project_id)',
      'FOREIGN KEY (level_id) REFERENCES core.level(id)',
      'FOREIGN KEY (level_id, building_id) REFERENCES core.level(id, building_id)',
      'FOREIGN KEY (project_id) REFERENCES core.project(id)',
      'FOREIGN KEY (source_system) REFERENCES core.source_system(code)',
      'FOREIGN KEY (zone_id) REFERENCES core.zone(id)',
      'FOREIGN KEY (zone_id, project_id) REFERENCES core.zone(id, project_id)',
    ]);
    expect(by['package_history']!.keys).toEqual(['PRIMARY KEY (id)']);
    expect(by['package_history']!.fks).toEqual([
      'FOREIGN KEY (import_id, project_id) REFERENCES materials.import(id, project_id)',
      'FOREIGN KEY (package_id, project_id) REFERENCES materials.material_package(id, project_id)',
      'FOREIGN KEY (project_id) REFERENCES core.project(id)',
    ]);
    expect(by['status_label']!.keys).toEqual(['PRIMARY KEY (source_system, source_value)']);
    expect(by['status_label']!.fks).toEqual([
      'FOREIGN KEY (source_system) REFERENCES core.source_system(code)',
      'FOREIGN KEY (updated_by) REFERENCES access.app_user(id)',
    ]);

    const indexes = await admin.query<{ def: string }>(
      `SELECT indexdef AS def FROM pg_indexes WHERE schemaname = 'materials'
          AND indexname NOT IN (SELECT conname FROM pg_constraint) ORDER BY indexname`,
    );
    expect(indexes.rows.map((r) => r.def.replace(/^CREATE INDEX \S+ ON /, ''))).toEqual([
      'materials.import USING btree (project_id, imported_at DESC)',
      'materials.material_package USING btree (project_id, required_on_site_date, id) WHERE (retired_at IS NULL)',
      'materials.material_package USING btree (project_id, source_state) WHERE (retired_at IS NULL)',
      'materials.package_history USING btree (package_id, at DESC)',
    ]);
    // Nothing else lives in the schema: no function, no view, no sequence but the identity of the history.
    const other = await admin.query<{ kind: string; n: number }>(
      `SELECT c.relkind::text AS kind, count(*)::int AS n FROM pg_class c
         JOIN pg_namespace ns ON ns.oid = c.relnamespace AND ns.nspname = 'materials'
        WHERE c.relkind NOT IN ('r', 'i') GROUP BY 1`,
    );
    expect(other.rows).toEqual([{ kind: 'S', n: 1 }]);
    expect((await admin.query(`SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE ns.nspname = 'materials'`)).rowCount).toBe(0);
  });

  it('seeds the source system and the settings; the column map is the default map with all 11 fields', async () => {
    const source = await admin.query(`SELECT code, name, enabled FROM core.source_system WHERE code = 'materials_sheet'`);
    expect(source.rows).toEqual([{ code: 'materials_sheet', name: 'Site store list (uploaded)', enabled: true }]);
    const settings = await admin.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM core.setting WHERE key LIKE 'materials.%' ORDER BY key`,
    );
    expect(Object.fromEntries(settings.rows.map((r) => [r.key, r.value]))).toEqual({
      [MAP_KEY]: DEFAULT_MAP,
      'materials.max_cell_chars': 1000,
      'materials.max_file_bytes': 5242880,
      'materials.max_rows': 20000,
      'materials.retire_confirm_fraction': 0.3,
    });
    expect(Object.keys(DEFAULT_MAP.columns)).toHaveLength(11);
    // The flag of the module was seeded in phase 1 and stays off; no permission is added.
    expect((await admin.query(`SELECT enabled FROM core.feature_flag WHERE key = 'project.materials'`)).rows).toEqual([{ enabled: false }]);
    expect((await admin.query(`SELECT 1 FROM access.permission WHERE key LIKE 'materials%'`)).rowCount).toBe(0);
    expect((await admin.query(`SELECT 1 FROM materials.status_label`)).rowCount).toBe(0);
  });

  // ---- Constraints ----

  it('refuses an import record that is not a real applied import (23514, 23502, 23503)', async () => {
    const p = await project();
    for (const [over, why] of [
      [{ file_name: '' }, 'empty name'],
      [{ file_name: 'x'.repeat(201) }, 'name over 200'],
      [{ file_sha256: 'A'.repeat(64) }, 'upper-case hash'],
      [{ file_sha256: 'a'.repeat(63) }, 'short hash'],
      [{ file_sha256: `${'a'.repeat(64)}\n` }, 'hash with a line break'],
      [{ file_bytes: 0 }, 'no bytes'],
      [{ column_map_version: 0 }, 'version 0'],
      [{ counts: '[]' }, 'counts not an object'],
      [{ counts: '{}' }, 'counts empty'],
      [{ counts: JSON.stringify({ ...COUNTS, retired: '1' }) }, 'a count as text'],
      [{ counts: JSON.stringify({ ...COUNTS, unchanged: undefined }) }, 'a count missing'],
    ] as const) {
      expect(await sqlState(importRow(admin, p, over)), why).toBe('23514');
    }
    expect(await sqlState(importRow(admin, p, { imported_by: null }))).toBe('23502');
    expect(await sqlState(importRow(admin, p, { imported_by: randomUUID() }))).toBe('23503');
    expect(await sqlState(importRow(admin, randomUUID()))).toBe('23503');
    expect(await sqlState(importRow(admin, p, { source_system: 'nobody' }))).toBe('23503');
    await importRow(admin, p, { file_name: 'x'.repeat(200) });
    // The same file may be applied again later (A, then B, then A): the hash is not unique.
    await importRow(admin, p);
    await importRow(admin, p);
  });

  it('refuses a material with a bad identity or a text over its cap (23514)', async () => {
    const p = await project();
    const i = await importRow(admin, p);
    for (const [serial, over, why] of [
      ['', {}, 'empty serial number'],
      [' A-1', { serial_no: 'A-1' }, 'identity not trimmed, left'],
      ['A-1 ', { serial_no: 'A-1' }, 'identity not trimmed, right'],
      ['x'.repeat(201), {}, 'serial over 200 (Q472: it is in the unique index)'],
      ['A-1', { serial_no: 'x'.repeat(201) }, 'serial as written over 200'],
      ['A-1', { serial_no: '' }, 'empty serial as written'],
      ['A-1', { package: '' }, 'empty package'],
      ['A-1', { package: 'x'.repeat(1001) }, 'package over 1,000'],
      ['A-1', { source_state: '' }, 'empty status'],
      ['A-1', { source_state: 'x'.repeat(121) }, 'status over 120'],
      ['A-1', { supplier: 'x'.repeat(601) }, 'supplier over 600'],
      ['A-1', { lpo_number: 'x'.repeat(601) }, 'LPO over 600'],
      ['A-1', { description: 'x'.repeat(2001) }, 'description over 2,000'],
      ['A-1', { remarks: 'x'.repeat(2001) }, 'remarks over 2,000'],
    ] as const) {
      expect(await sqlState(packageRow(admin, p, i, serial, over)), why).toBe('23514');
    }
    for (const col of ['serial_no', 'package', 'source_state', 'last_import_id', 'source_system']) {
      expect(await sqlState(packageRow(admin, p, i, 'A-1', { [col]: null })), col).toBe('23502');
    }
    // At the caps, with the serial number as written (not trimmed) beside its trimmed identity, and every date free:
    // no rule compares two dates, so a delivery after the required date is stored as the store wrote it.
    const id = await packageRow(admin, p, i, 'A-1', {
      serial_no: '  A-1 ',
      package: 'x'.repeat(1000),
      source_state: 'x'.repeat(120),
      supplier: 'x'.repeat(600),
      lpo_number: 'x'.repeat(600),
      description: 'x'.repeat(2000),
      remarks: 'x'.repeat(2000),
      order_date: '2027-03-01',
      required_on_site_date: '2026-01-01',
      expected_delivery_date: '2027-06-30',
      source_updated_at: '2020-01-01',
    });
    const stored = await admin.query(
      `SELECT serial_no, retired_at, to_char(expected_delivery_date, 'YYYY-MM-DD') AS d FROM materials.material_package WHERE id = $1`,
      [id],
    );
    expect(stored.rows).toEqual([{ serial_no: '  A-1 ', retired_at: null, d: '2027-06-30' }]);
    // A serial number of 200 characters of a 4-byte script (800 bytes) fits the unique index.
    await packageRow(admin, p, i, '\u{1F9F1}'.repeat(200));
    expect(await sqlState(packageRow(admin, p, i, '\u{1F9F1}'.repeat(200)))).toBe('23505');
  });

  it('keeps one row per project and serial number, retired or not; a retired row is restored, never doubled (23505)', async () => {
    const p = await project();
    const q = await project();
    const i = await importRow(admin, p);
    const id = await packageRow(admin, p, i, 'CH-001');
    expect(await sqlState(packageRow(admin, p, i, 'CH-001'))).toBe('23505');
    // Retired: the serial number is still taken, so a returning row can only be the same row.
    await admin.query(`UPDATE materials.material_package SET retired_at = now() WHERE id = $1`, [id]);
    expect(await sqlState(packageRow(admin, p, i, 'CH-001'))).toBe('23505');
    const restored = await admin.query<{ id: string; retired_at: Date | null }>(
      `INSERT INTO materials.material_package (project_id, source_system, external_id, serial_no, package, source_state, last_import_id)
       VALUES ($1, 'materials_sheet', 'CH-001', 'CH-001', 'Chillers', 'Delivered', $2)
       ON CONFLICT (project_id, source_system, external_id) DO UPDATE
         SET source_state = EXCLUDED.source_state, last_import_id = EXCLUDED.last_import_id, retired_at = NULL
       RETURNING id, retired_at`,
      [p, i],
    );
    expect(restored.rows).toEqual([{ id, retired_at: null }]);
    // Another serial number, another letter case and another project are other rows.
    await packageRow(admin, p, i, 'CH-002');
    await packageRow(admin, p, i, 'ch-001');
    await packageRow(admin, q, await importRow(admin, q), 'CH-001');
    expect((await admin.query(`SELECT 1 FROM materials.material_package WHERE project_id = $1`, [p])).rowCount).toBe(3);
  });

  it('keeps a material, its import, its history and its place inside one project (23503)', async () => {
    const p = await project();
    const q = await project();
    const ip = await importRow(admin, p);
    const iq = await importRow(admin, q);
    // A material cannot name an import of another project, or one that does not exist.
    expect(await sqlState(packageRow(admin, p, iq, 'X-1'))).toBe('23503');
    expect(await sqlState(packageRow(admin, p, randomUUID(), 'X-1'))).toBe('23503');
    const pkg = await packageRow(admin, p, ip, 'X-1');
    expect(await sqlState(admin.query(`UPDATE materials.material_package SET last_import_id = $2 WHERE id = $1`, [pkg, iq]))).toBe('23503');
    // A history row cannot tie a material to another project, or to an import of another project.
    expect(await sqlState(historyRow(admin, pkg, q, iq, 'created'))).toBe('23503');
    expect(await sqlState(historyRow(admin, pkg, p, iq, 'created'))).toBe('23503');
    await historyRow(admin, pkg, p, ip, 'created');
    // The BIM-ready links follow the rules of core.asset: the project's own building and zone, a level with its building.
    const building = async (projectId: string) =>
      (await admin.query<{ id: string }>(`INSERT INTO core.building (project_id, name) VALUES ($1, 'B') RETURNING id`, [projectId])).rows[0]!.id;
    const bp = await building(p);
    const bq = await building(q);
    const level = (await admin.query<{ id: string }>(`INSERT INTO core.level (building_id, name) VALUES ($1, 'L1') RETURNING id`, [bp])).rows[0]!.id;
    const zq = (await admin.query<{ id: string }>(`INSERT INTO core.zone (project_id, name) VALUES ($1, 'Z') RETURNING id`, [q])).rows[0]!.id;
    const place = (set: string, params: unknown[]) =>
      sqlState(admin.query(`UPDATE materials.material_package SET ${set} WHERE id = $1`, [pkg, ...params]));
    expect(await place('building_id = $2', [bq])).toBe('23503');
    expect(await place('zone_id = $2', [zq])).toBe('23503');
    expect(await place('level_id = $2', [level])).toBe('23514');
    expect(await place('building_id = $2, level_id = $3', [bp, level])).toBeUndefined();
  });

  it('refuses a history row or a status tone outside the contract lists (23514)', async () => {
    const p = await project();
    const i = await importRow(admin, p);
    const pkg = await packageRow(admin, p, i, 'H-1');
    expect(await sqlState(historyRow(admin, pkg, p, i, 'deleted'))).toBe('23514');
    // changed_fields belongs to a `changed` entry only, and is an object.
    expect(await sqlState(historyRow(admin, pkg, p, i, 'created', { status: { before: null, after: 'Ordered' } }))).toBe('23514');
    expect(await sqlState(historyRow(admin, pkg, p, i, 'changed', ['status']))).toBe('23514');
    for (const change of ['created', 'retired', 'restored']) await historyRow(admin, pkg, p, i, change);
    await historyRow(admin, pkg, p, i, 'changed', { status: { before: 'Ordered', after: 'Delivered' } });
    const ids = await admin.query<{ id: string }>(`SELECT id FROM materials.package_history WHERE package_id = $1 ORDER BY id`, [pkg]);
    expect(ids.rowCount).toBe(4);
    // The id is the database's own: a writer cannot choose it.
    expect(
      await sqlState(
        admin.query(
          `INSERT INTO materials.package_history (id, package_id, project_id, import_id, change) VALUES (1, $1, $2, $3, 'created')`,
          [pkg, p, i],
        ),
      ),
    ).toBe('428C9');

    const label = (word: string, tone: string, order = 0, source = 'materials_sheet') =>
      sqlState(
        admin.query(`INSERT INTO materials.status_label (source_system, source_value, display_tone, sort_order) VALUES ($1, $2, $3, $4)`, [
          source,
          word,
          tone,
          order,
        ]),
      );
    expect(await label('Ordered', 'unknown')).toBe('23514');
    expect(await label('Ordered', 'delayed')).toBe('23514');
    expect(await label('', 'neutral')).toBe('23514');
    expect(await label('x'.repeat(121), 'neutral')).toBe('23514');
    expect(await label('Ordered', 'neutral', -1)).toBe('23514');
    expect(await label('Ordered', 'neutral', 1001)).toBe('23514');
    expect(await label('Ordered', 'neutral', 0, 'nobody')).toBe('23503');
    for (const tone of ['positive', 'caution', 'negative', 'neutral']) expect(await label(`Word ${tone}`, tone, 1000)).toBeUndefined();
    // The word is matched exactly as the store wrote it: another case or a space is another word.
    expect(await label('Word neutral', 'neutral')).toBe('23505');
    expect(await label('word neutral', 'neutral')).toBeUndefined();
    expect(await label('Word neutral ', 'neutral')).toBeUndefined();
    await admin.query(`DELETE FROM materials.status_label`);
  });

  // ---- Grants ----

  it('grants the API a few columns of each table and the worker nothing; nobody may delete', async () => {
    const { rows } = await admin.query<{ who: string; t: string; privs: string; ins: string[] | null; upd: string[] | null }>(
      `SELECT r AS who, t,
              concat_ws(',',
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'SELECT') THEN 'select' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'INSERT') THEN 'INSERT' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'UPDATE') THEN 'UPDATE' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'DELETE') THEN 'DELETE' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'TRUNCATE') THEN 'TRUNCATE' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'REFERENCES') THEN 'REFERENCES' END,
                CASE WHEN has_table_privilege(r, 'materials.' || t, 'TRIGGER') THEN 'TRIGGER' END) AS privs,
              (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
                WHERE attrelid = ('materials.' || t)::regclass AND attnum > 0 AND NOT attisdropped
                  AND has_column_privilege(r, attrelid, attname, 'INSERT')) AS ins,
              (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
                WHERE attrelid = ('materials.' || t)::regclass AND attnum > 0 AND NOT attisdropped
                  AND has_column_privilege(r, attrelid, attname, 'UPDATE')) AS upd
         FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r CROSS JOIN unnest($1::text[]) AS t ORDER BY r, t`,
      [[...TABLES]],
    );
    const got = Object.fromEntries(rows.map((r) => [`${r.who} ${r.t}`, { privs: r.privs, ins: r.ins, upd: r.upd }]));
    const sheet = [
      'serial_no',
      'package',
      'description',
      'supplier',
      'lpo_number',
      'order_date',
      'required_on_site_date',
      'expected_delivery_date',
      'source_state',
      'source_updated_at',
      'remarks',
    ];
    const nothing = { privs: '', ins: null, upd: null };
    expect(got).toEqual({
      'nexus_api import': {
        privs: 'select',
        ins: ['id', 'project_id', 'source_system', 'file_name', 'file_sha256', 'file_bytes', 'column_map_version', 'counts', 'imported_by'],
        upd: null,
      },
      'nexus_api material_package': {
        privs: 'select',
        ins: ['id', 'project_id', 'source_system', 'external_id', ...sheet, 'last_import_id'],
        upd: [...sheet, 'last_import_id', 'retired_at'],
      },
      'nexus_api package_history': {
        privs: 'select',
        ins: ['package_id', 'project_id', 'import_id', 'change', 'source_state', 'source_updated_at', 'changed_fields'],
        upd: null,
      },
      'nexus_api status_label': {
        privs: 'select',
        ins: ['source_system', 'source_value', 'display_tone', 'sort_order', 'updated_by'],
        upd: ['display_tone', 'sort_order', 'updated_by'],
      },
      'nexus_worker import': nothing,
      'nexus_worker material_package': nothing,
      'nexus_worker package_history': nothing,
      'nexus_worker status_label': nothing,
    });
    const schema = await admin.query(
      `SELECT r AS who, has_schema_privilege(r, 'materials', 'USAGE') AS usage, has_schema_privilege(r, 'materials', 'CREATE') AS create
         FROM unnest(ARRAY['nexus_api', 'nexus_worker', 'public']) AS r ORDER BY r`,
    );
    expect(schema.rows).toEqual([
      { who: 'nexus_api', usage: true, create: false },
      { who: 'nexus_worker', usage: false, create: false },
      { who: 'public', usage: false, create: false },
    ]);
  });

  it.each(['nexus_api', 'entra'])('%s applies an import: rows, history, retire, restore and the status tones', async (who) => {
    const p = await project();
    const before = Date.now();
    const out = await connect(who, async (c) => {
      await c.query('BEGIN');
      const first = await importRow(c, p, { id: randomUUID() });
      const a = await packageRow(c, p, first, 'CH-001', { id: randomUUID(), supplier: 'Supplier LLC', required_on_site_date: '2027-02-01' });
      const b = await packageRow(c, p, first, 'CH-002');
      await historyRow(c, a, p, first, 'created');
      await historyRow(c, b, p, first, 'created');
      await c.query('COMMIT');

      // The next file: CH-001 changed, CH-002 is missing, so it is retired with the import that missed it.
      const second = await importRow(c, p, { file_sha256: 'b'.repeat(64), counts: JSON.stringify({ ...COUNTS, created: 0, changed: 1, retired: 1 }) });
      await c.query(
        `INSERT INTO materials.material_package (project_id, source_system, external_id, serial_no, package, source_state, last_import_id)
         VALUES ($1, 'materials_sheet', 'CH-001', 'CH-001', 'Chillers', 'Delivered', $2)
         ON CONFLICT (project_id, source_system, external_id) DO UPDATE
           SET serial_no = EXCLUDED.serial_no, package = EXCLUDED.package, source_state = EXCLUDED.source_state,
               supplier = EXCLUDED.supplier, last_import_id = EXCLUDED.last_import_id, retired_at = NULL`,
        [p, second],
      );
      await historyRow(c, a, p, second, 'changed', { status: { before: 'Ordered', after: 'Delivered' } });
      await c.query(`UPDATE materials.material_package SET retired_at = now(), last_import_id = $2 WHERE id = $1`, [b, second]);
      await historyRow(c, b, p, second, 'retired');
      // The third file has CH-002 again: the same row is restored.
      const third = await importRow(c, p, { file_sha256: 'c'.repeat(64) });
      await c.query(`UPDATE materials.material_package SET retired_at = NULL, last_import_id = $2 WHERE id = $1`, [b, third]);
      await historyRow(c, b, p, third, 'restored');

      // The admin picks a tone for a word, then changes it. Like the import, an upsert.
      const tone = (value: string, order: number) =>
        c.query(
          `INSERT INTO materials.status_label (source_system, source_value, display_tone, sort_order, updated_by)
           VALUES ('materials_sheet', $1, $2, $3, $4)
           ON CONFLICT (source_system, source_value) DO UPDATE
             SET display_tone = EXCLUDED.display_tone, sort_order = EXCLUDED.sort_order, updated_by = EXCLUDED.updated_by`,
          [`Delivered ${who}`, value, order, user],
        );
      await tone('neutral', 1);
      await tone('positive', 2);
      // What the screens read.
      const list = await c.query(
        `SELECT external_id, source_state, supplier FROM materials.material_package
          WHERE project_id = $1 AND retired_at IS NULL ORDER BY required_on_site_date, id`,
        [p],
      );
      const last = await c.query<{ file_sha256: string }>(
        `SELECT file_sha256 FROM materials.import WHERE project_id = $1 ORDER BY imported_at DESC, id LIMIT 1`,
        [p],
      );
      return { a, b, list: list.rows, last: last.rows[0]!.file_sha256.slice(0, 1) };
    });
    expect(out.list).toHaveLength(2);
    expect(out.list.find((r: { external_id: string }) => r.external_id === 'CH-001')).toEqual({
      external_id: 'CH-001',
      source_state: 'Delivered',
      supplier: null,
    });
    expect(['a', 'b', 'c']).toContain(out.last);
    const rows = await admin.query<{ id: string; created_at: Date; updated_at: Date; retired_at: Date | null }>(
      `SELECT id, created_at, updated_at, retired_at FROM materials.material_package WHERE project_id = $1`,
      [p],
    );
    for (const r of rows.rows) {
      expect(r.retired_at).toBeNull();
      expect(r.created_at.getTime()).toBeGreaterThan(before - 60_000);
      // The touch trigger stamps every change.
      expect(r.updated_at.getTime()).toBeGreaterThan(r.created_at.getTime());
    }
    const history = await admin.query<{ change: string }>(
      `SELECT change FROM materials.package_history WHERE package_id = $1 ORDER BY at, id`,
      [out.b],
    );
    expect(history.rows.map((r) => r.change)).toEqual(['created', 'retired', 'restored']);
    const label = await admin.query(
      `SELECT display_tone, sort_order, updated_by, updated_at > now() - interval '1 minute' AS fresh
         FROM materials.status_label WHERE source_value = $1`,
      [`Delivered ${who}`],
    );
    expect(label.rows).toEqual([{ display_tone: 'positive', sort_order: 2, updated_by: user, fresh: true }]);
    await admin.query(`DELETE FROM materials.status_label`);
  });

  it.each(['nexus_api', 'entra'])('%s cannot delete, rewrite history, move a material or backdate anything (42501)', async (who) => {
    const p = await project();
    const q = await project();
    const i = await importRow(admin, p);
    const iq = await importRow(admin, q);
    const pkg = await packageRow(admin, p, i, 'G-1');
    await historyRow(admin, pkg, p, i, 'created');
    await admin.query(`INSERT INTO materials.status_label (source_system, source_value, display_tone) VALUES ('materials_sheet', $1, 'neutral')`, [
      `Guard ${who}`,
    ]);
    const T_OLD = '2020-01-01T00:00:00Z';
    await connect(who, async (c) => {
      const no = async (sql: string, params: unknown[] = []) => expect(await sqlState(c.query(sql, params)), sql).toBe('42501');
      // Rule 8: nothing is ever deleted.
      for (const t of TABLES) {
        await no(`DELETE FROM materials.${t}`);
        await no(`TRUNCATE materials.${t}`);
      }
      // An import record never changes, and is never backdated.
      for (const set of [`file_name = 'other.xlsx'`, `file_sha256 = '${'f'.repeat(64)}'`, `counts = '{}'`, 'imported_by = imported_by', `imported_at = '${T_OLD}'`, 'project_id = project_id']) {
        await no(`UPDATE materials.import SET ${set} WHERE id = $1`, [i]);
      }
      expect(await sqlState(importRow(c, p, { imported_at: T_OLD }))).toBe('42501');
      // A material keeps its identity and its project.
      for (const set of [
        'id = gen_random_uuid()',
        `project_id = '${q}', last_import_id = '${iq}'`,
        `source_system = 'datoms'`,
        `external_id = 'G-2'`,
        `created_at = '${T_OLD}'`,
        `updated_at = '${T_OLD}'`,
        'building_id = NULL',
        'level_id = NULL',
        'zone_id = NULL',
      ]) {
        await no(`UPDATE materials.material_package SET ${set} WHERE id = $1`, [pkg]);
      }
      // A new row is live and is created now: no retired_at, no dates of its own, no place.
      for (const over of [{ retired_at: T_OLD }, { created_at: T_OLD }, { updated_at: T_OLD }, { building_id: null }, { zone_id: null }]) {
        expect(await sqlState(packageRow(c, p, i, `G-${randomBytes(3).toString('hex')}`, over)), Object.keys(over)[0]).toBe('42501');
      }
      // The timeline is append-only, with the database's own id and time.
      await no(`UPDATE materials.package_history SET change = 'retired' WHERE package_id = $1`, [pkg]);
      await no(`UPDATE materials.package_history SET at = '${T_OLD}' WHERE package_id = $1`, [pkg]);
      await no(`INSERT INTO materials.package_history (package_id, project_id, import_id, change, at) VALUES ($1, $2, $3, 'changed', '${T_OLD}')`, [pkg, p, i]);
      // A tone is changed; the word itself is not, and neither is the time.
      await no(`UPDATE materials.status_label SET source_value = 'Other' WHERE source_value = $1`, [`Guard ${who}`]);
      await no(`UPDATE materials.status_label SET source_system = 'datoms' WHERE source_value = $1`, [`Guard ${who}`]);
      await no(`UPDATE materials.status_label SET updated_at = '${T_OLD}' WHERE source_value = $1`, [`Guard ${who}`]);
      await no(`INSERT INTO materials.status_label (source_system, source_value, display_tone, updated_at) VALUES ('materials_sheet', 'Backdated', 'neutral', '${T_OLD}')`);
      // The foreign keys hold for the API too: no import of another project.
      expect(await sqlState(c.query(`UPDATE materials.material_package SET last_import_id = $2 WHERE id = $1`, [pkg, iq]))).toBe('23503');
      // No DDL in the schema.
      await no(`CREATE TABLE materials.extra (id int)`);
    });
    const kept = await admin.query(
      `SELECT (SELECT project_id FROM materials.material_package WHERE id = $1) AS project,
              (SELECT count(*)::int FROM materials.material_package WHERE project_id = $2) AS packages,
              (SELECT count(*)::int FROM materials.package_history WHERE package_id = $1) AS history,
              (SELECT file_name FROM materials.import WHERE id = $3) AS file`,
      [pkg, p, i],
    );
    expect(kept.rows).toEqual([{ project: p, packages: 1, history: 1, file: 'store list.xlsx' }]);
    await admin.query(`DELETE FROM materials.status_label`);
  });

  it('gives the worker nothing in the schema, not even a read (42501)', async () => {
    const p = await project();
    const i = await importRow(admin, p);
    await packageRow(admin, p, i, 'W-1');
    await connect('nexus_worker', async (c) => {
      for (const t of TABLES) {
        expect(await sqlState(c.query(`SELECT 1 FROM materials.${t}`)), t).toBe('42501');
        expect(await sqlState(c.query(`DELETE FROM materials.${t}`)), t).toBe('42501');
      }
      expect(await sqlState(importRow(c, p))).toBe('42501');
      expect(await sqlState(packageRow(c, p, i, 'W-2'))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE materials.material_package SET retired_at = now()`))).toBe('42501');
      expect(await sqlState(c.query(`INSERT INTO materials.status_label (source_system, source_value, display_tone) VALUES ('materials_sheet', 'W', 'neutral')`))).toBe('42501');
      // It still reads the settings (it reads every setting), and cannot write them.
      expect((await c.query(`SELECT 1 FROM core.setting WHERE key = $1`, [MAP_KEY])).rowCount).toBe(1);
      expect(await sqlState(c.query(`UPDATE core.setting SET value = value WHERE key = $1`, [MAP_KEY]))).toBe('42501');
    });
  });

  // ---- The settings guard ----

  it.each(['nexus_api', 'entra'])('%s changes the column map, one version at a time, in the shape of the contract', async (who) => {
    // Each run starts from the seed, whatever an earlier run stored.
    await admin.query(`UPDATE core.setting SET value = $2 WHERE key = $1`, [MAP_KEY, JSON.stringify(DEFAULT_MAP)]);
    const put = (c: pg.Client, value: unknown, key = MAP_KEY) =>
      sqlState(c.query(`UPDATE core.setting SET value = $2::jsonb, updated_at = now() WHERE key = $1`, [key, JSON.stringify(value)]));
    const next = { version: 2, columns: { serialNo: 'S/N', package: 'Pkg', status: 'State' }, ignoredColumns: ['Price', 'Notes'] };
    await connect(who, async (c) => {
      // The version goes up by exactly one. The same version with another map, a jump and a step back are refused.
      expect(await put(c, { ...next, version: 1 })).toBe('23514');
      expect(await put(c, { ...next, version: 3 })).toBe('23514');
      expect(await put(c, { ...next, version: 0 })).toBe('23514');
      expect(await put(c, { ...next, version: 2.5 })).toBe('23514');
      expect(await put(c, { ...next, version: '2' })).toBe('23514');
      expect(await put(c, { columns: next.columns })).toBe('23514');
      // Wrong shapes.
      for (const [value, why] of [
        [[next], 'a list'],
        ['map', 'a text'],
        [null, 'null'],
        [{ ...next, extra: true }, 'an unknown key'],
        [{ ...next, sourceSystem: 'datoms' }, 'the source of another key'],
        [{ ...next, sourceSystem: 7 }, 'a source that is not text'],
        [{ ...next, columns: ['Serial No'] }, 'columns as a list'],
        [{ version: 2, ignoredColumns: [] }, 'no columns'],
        [{ ...next, columns: { serialNo: 'S/N', package: 'Pkg' } }, 'status not mapped'],
        [{ ...next, columns: { ...next.columns, price: 'Price' } }, 'a field outside the list'],
        [{ ...next, columns: { ...next.columns, importedBy: 'Clerk' } }, 'a person field'],
        [{ ...next, columns: { ...next.columns, remarks: 7 } }, 'a column name that is not text'],
        [{ ...next, columns: { ...next.columns, remarks: null } }, 'a null column name'],
        [{ ...next, columns: { ...next.columns, remarks: 'x'.repeat(121) } }, 'a column name over 120'],
        [{ ...next, ignoredColumns: 'Price' }, 'ignoredColumns as text'],
        [{ ...next, ignoredColumns: [7] }, 'an ignored column that is not text'],
        [{ ...next, ignoredColumns: ['x'.repeat(121)] }, 'an ignored column over 120'],
        [{ ...next, ignoredColumns: Array.from({ length: 51 }, (_, n) => `c${n}`) }, '51 ignored columns'],
      ] as const) {
        expect(await put(c, value), why).toBe('23514');
      }
      expect(await setting(MAP_KEY, c)).toEqual(DEFAULT_MAP);

      // A good change, with or without the optional parts.
      expect(await put(c, next)).toBeUndefined();
      expect(await put(c, { ...next, version: 2, columns: { ...next.columns, remarks: 'Remarks' } })).toBe('23514');
      // Writing the stored map again (a retry) is not a new version and changes nothing.
      expect(await put(c, next)).toBeUndefined();
      expect(await put(c, { version: 3, sourceSystem: 'materials_sheet', columns: { ...DEFAULT_MAP.columns, remarks: 'x'.repeat(120) } })).toBeUndefined();
      expect(await put(c, { version: 4, columns: next.columns, ignoredColumns: Array.from({ length: 50 }, (_, n) => `c${n}`) })).toBeUndefined();
      // The key is never renamed, and the row is never deleted.
      expect(await sqlState(c.query(`UPDATE core.setting SET key = 'materials.column_map.datoms' WHERE key = $1`, [MAP_KEY]))).toBe('42501');
      expect(await sqlState(c.query(`DELETE FROM core.setting WHERE key = $1`, [MAP_KEY]))).toBe('42501');
    });
    expect(((await setting(MAP_KEY)) as { version: number }).version).toBe(4);

    // A map for another source system starts at version 1, and only for a source that exists.
    const code = `src_${randomBytes(4).toString('hex')}`;
    await admin.query(`INSERT INTO core.source_system (code, name) VALUES ($1, 'Another store list')`, [code]);
    const insert = (c: pg.Client, key: string, value: unknown) =>
      sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)`, [key, JSON.stringify(value)]));
    await connect(who, async (c) => {
      const first = { version: 1, columns: next.columns };
      expect(await insert(c, `materials.column_map.${code}`, { ...first, version: 2 })).toBe('23514');
      expect(await insert(c, `materials.column_map.${code}`, { ...first, sourceSystem: 'materials_sheet' })).toBe('23514');
      expect(await insert(c, `materials.column_map.${code}`, first)).toBeUndefined();
      for (const key of [
        'materials.column_map.nobody',
        'materials.column_map.',
        'materials.column_map',
        `materials.column_map.${code}.x`,
        ` materials.column_map.${code}`,
        `Materials.Column_Map.${code}`,
        `materials.column_map.${code} `,
        `materials.column_map.${code.toUpperCase()}`,
      ]) {
        expect(await insert(c, key, first), key).toBe('42501');
      }
    });
    await admin.query(`DELETE FROM core.setting WHERE key = $1`, [`materials.column_map.${code}`]);
    await admin.query(`DELETE FROM core.source_system WHERE code = $1`, [code]);
    await admin.query(`UPDATE core.setting SET value = $2 WHERE key = $1`, [MAP_KEY, JSON.stringify(DEFAULT_MAP)]);
  });

  it.each(['nexus_api', 'entra'])('%s cannot lift an upload limit or the retire guard (42501)', async (who) => {
    const before = await admin.query(`SELECT key, value FROM core.setting WHERE key LIKE 'materials.%' ORDER BY key`);
    await connect(who, async (c) => {
      for (const key of LIMIT_KEYS) {
        for (const value of [1, 0.99, 999999999, { version: 1, columns: DEFAULT_MAP.columns }]) {
          expect(
            await sqlState(c.query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [key, JSON.stringify(value)])),
            `${key} = ${JSON.stringify(value)}`,
          ).toBe('42501');
        }
      }
      // A new key under the prefix, padded, split or in another case, is refused by name as well.
      for (const key of ['materials.max_rows2', ' materials.max_rows', 'Materials.Max_Rows', 'materials.\tretire_confirm_fraction', 'materials.anything']) {
        expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '1')`, [key])), key).toBe('42501');
      }
      // The four number settings of the settings screen still work, and the older deploy-only keys stay closed.
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '90' WHERE key = 'catalogue.interval_minutes'`))).toBeUndefined();
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '14' WHERE key = 'catalogue.interval_minutes'`))).toBe('23514');
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '1' WHERE key = 'data_issue.max_per_user_per_hour'`))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '1' WHERE key = 'budget.max_share'`))).toBe('42501');
    });
    await admin.query(`UPDATE core.setting SET value = '60' WHERE key = 'catalogue.interval_minutes'`);
    expect((await admin.query(`SELECT key, value FROM core.setting WHERE key LIKE 'materials.%' ORDER BY key`)).rows).toEqual(before.rows);
  });

  it('refuses an API session behind a SECURITY DEFINER function owned by nexus_migrator (session_user is checked)', async () => {
    const fn = `core.test_mat_definer_${randomBytes(4).toString('hex')}`;
    await admin.query(
      `CREATE FUNCTION ${fn}(k text, v jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
       AS $$ UPDATE core.setting SET value = v WHERE key = k $$`,
    );
    try {
      await admin.query(`ALTER FUNCTION ${fn}(text, jsonb) OWNER TO nexus_migrator`);
      await admin.query(`GRANT EXECUTE ON FUNCTION ${fn}(text, jsonb) TO nexus_api`);
      await connect('entra', async (c) => {
        expect(await sqlState(c.query(`SELECT ${fn}('materials.max_rows', '999999')`))).toBe('42501');
        expect(await sqlState(c.query(`SELECT ${fn}($1, $2)`, [MAP_KEY, JSON.stringify({ ...DEFAULT_MAP, version: 9 })]))).toBe('23514');
      });
      expect(await setting('materials.max_rows')).toBe(20000);
      expect(await setting(MAP_KEY)).toEqual(DEFAULT_MAP);
    } finally {
      await admin.query(`DROP FUNCTION ${fn}(text, jsonb)`);
    }
  });

  it('lets a migration or an administrator write any materials setting (the guard is for API sessions)', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query(`UPDATE core.setting SET value = '10' WHERE key = 'materials.max_rows'`);
      await admin.query(`UPDATE core.setting SET value = $2 WHERE key = $1`, [MAP_KEY, JSON.stringify({ ...DEFAULT_MAP, version: 7 })]);
      await admin.query(`SET LOCAL ROLE nexus_migrator`);
      await admin.query(`UPDATE core.setting SET value = '0.5' WHERE key = 'materials.retire_confirm_fraction'`);
      expect(await setting('materials.retire_confirm_fraction')).toBe(0.5);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await setting('materials.max_rows')).toBe(20000);
  });

  // ---- Down and up ----

  it('goes down and up again: everything of the migration leaves and comes back, with its grants; a second up does nothing', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const state = async () =>
      (
        await c.query(
          `SELECT (SELECT nspname FROM pg_namespace WHERE nspname = 'materials') IS NOT NULL AS schema,
                  (SELECT count(*)::int FROM pg_class k JOIN pg_namespace ns ON ns.oid = k.relnamespace
                    WHERE ns.nspname = 'materials' AND k.relkind = 'r') AS tables,
                  (SELECT count(*)::int FROM core.setting WHERE key LIKE 'materials.%') AS settings,
                  (SELECT count(*)::int FROM core.source_system WHERE code = 'materials_sheet') AS source,
                  (SELECT prosrc LIKE '%(materials limits, ADR 0021)%' FROM pg_proc WHERE oid = 'core.guard_setting_write'::regproc) AS guard,
                  (SELECT prosrc LIKE '%(data issue limits, ADR 0016)%' FROM pg_proc WHERE oid = 'core.guard_setting_write'::regproc) AS guard_0021`,
        )
      ).rows[0] as unknown;
    const up = { schema: true, tables: 4, settings: 5, source: 1, guard: true, guard_0021: true };
    try {
      expect(await state()).toEqual(up);
      const guardBefore = (await c.query(`SELECT prosrc FROM pg_proc WHERE oid = 'core.guard_setting_write'::regproc`)).rows[0];
      // An empty schema goes down without the switch. A module row of this source goes with its source system.
      const p = await project(c);
      const other = await project(c);
      await c.query(
        `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind) VALUES ($1, 'materials', 'materials_sheet', 'static'),
                ($2, 'equipment', 'datoms', 'live')`,
        [p, other],
      );
      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0029.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0029);
      expect(await state()).toEqual({ schema: false, tables: 0, settings: 0, source: 0, guard: false, guard_0021: true });
      expect((await c.query(`SELECT module_key FROM core.project_module`)).rows).toEqual([{ module_key: 'equipment' }]);
      // Without the materials block the guard refuses the API the column map key again (the 0021 body).
      await c.query(`INSERT INTO core.setting (key, value) VALUES ('${MAP_KEY}', '{"version": 1, "columns": {"serialNo": "Kept", "package": "P", "status": "S"}}')`);
      await connectTo(fresh.adminUrl, 'nexus_api', async (api) => {
        expect(await sqlState(api.query(`UPDATE core.setting SET value = value WHERE key = $1`, [MAP_KEY]))).toBe('42501');
        expect(await sqlState(api.query(`SELECT 1 FROM materials.import`))).toBe('42P01');
      });

      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0029);
      expect(await state()).toEqual(up);
      expect((await c.query(`SELECT prosrc FROM pg_proc WHERE oid = 'core.guard_setting_write'::regproc`)).rows[0]).toEqual(guardBefore);
      // A setting that was already there is kept (ON CONFLICT DO NOTHING), like a source system row.
      expect(((await setting(MAP_KEY, c)) as { columns: { serialNo: string } }).columns.serialNo).toBe('Kept');
      // The grants come back with the tables: the API writes, the worker does not read.
      const u = await appUser(c);
      await connectTo(fresh.adminUrl, 'nexus_api', async (api) => {
        const i = await importRow(api, p, {}, u);
        await packageRow(api, p, i, 'UP-1');
        expect(await sqlState(api.query(`DELETE FROM materials.material_package`))).toBe('42501');
      });
      await connectTo(fresh.adminUrl, 'nexus_worker', async (worker) => {
        expect(await sqlState(worker.query(`SELECT 1 FROM materials.material_package`))).toBe('42501');
      });
      // Idempotent: nothing is pending, and the roles file applies again without a change.
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual([]);
      expect(await state()).toEqual(up);
      expect((await c.query(`SELECT 1 FROM materials.material_package`)).rowCount).toBe(1);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });

  it('the down refuses to drop materials unless nexus.allow_lossy_down = 0029', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const schemaExists = async (): Promise<boolean> =>
      (await c.query(`SELECT to_regclass('materials.material_package') IS NOT NULL AS x`)).rows[0].x;
    const down = (): Promise<unknown> =>
      migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0029.length, confirmDatabase: fresh.name });
    try {
      await c.connect();
      // A status tone alone is admin work that would be lost.
      await c.query(`INSERT INTO materials.status_label (source_system, source_value, display_tone) VALUES ('materials_sheet', 'Ordered', 'neutral')`);
      await expect(down()).rejects.toThrow(/would drop every material/);
      await c.query(`DELETE FROM materials.status_label`);
      const p = await project(c);
      const i = await importRow(c, p, {}, await appUser(c));
      await expect(down()).rejects.toThrow(/would drop every material/);
      await packageRow(c, p, i, 'KEEP-1');
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0029-not'`);
      await expect(down()).rejects.toThrow(/would drop every material/);
      expect(await schemaExists()).toBe(true);
      expect((await c.query(`SELECT 1 FROM materials.material_package`)).rowCount).toBe(1);
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0029'`);
      await down();
      expect(await schemaExists()).toBe(false);
      await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.allow_lossy_down`);
      await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(await schemaExists()).toBe(true);
      expect((await c.query(`SELECT 1 FROM materials.material_package`)).rowCount).toBe(0);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
