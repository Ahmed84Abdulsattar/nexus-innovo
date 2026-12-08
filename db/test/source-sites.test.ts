import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0020_source_sites (D21-06d; ADR 0012 as amended by D21-06; Q79): core.source_site, the field owners of
 * core.project and their trigger, the worker's narrow grants, and the two catalogue settings. In Azure the worker and
 * the API log in as Entra principals that are MEMBERS of nexus_worker / nexus_api, so the tests use such members (real
 * logins, session_user = the member) as well as SET ROLE to the roles themselves.
 */

/** 0020 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0020 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0020_source_sites')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

const columnsWith = async (c: pg.Client, role: string, table: string, priv: string): Promise<string[]> =>
  (
    await c.query<{ a: string }>(
      `SELECT attname AS a FROM pg_attribute WHERE attrelid = $2::regclass AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege($1, $2::regclass, attname, $3) ORDER BY 1`,
      [role, table, priv],
    )
  ).rows.map((r) => r.a);

describe.skipIf(testDatabaseAdminUrl === undefined)('0020_source_sites (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const tag = `nexus_test_ss_${randomBytes(4).toString('hex')}`;
  const entraWorker = `${tag}_w`; // member of nexus_worker, like the worker's Azure login
  const entraWorkerWide = `${tag}_ww`; // the same, plus table-level UPDATE on core.project (reaches the trigger, not the grant)
  const workerAndMigrator = `${tag}_wm`; // member of nexus_worker AND nexus_migrator (an administrator)
  const entraApi = `${tag}_a`; // member of nexus_api, like the API's Azure login
  const entraApiWide = `${tag}_aw`; // the same, plus table-level UPDATE on core.project
  const ROLES = [entraWorker, entraWorkerWide, workerAndMigrator, entraApi, entraApiWide];

  const as = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    try {
      await c.query(`SET ROLE "${role}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  /** A real login (session_user is the role), as in Azure. */
  const login = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(db.adminUrl);
    url.username = role;
    url.password = '';
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  /** The worker as nexus_worker itself (SET ROLE) or as an Entra member (login). */
  const asWorker = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    who === 'nexus_worker' ? as('nexus_worker', fn) : login(entraWorker, fn);
  const asApi = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    who === 'nexus_api' ? as('nexus_api', fn) : login(entraApi, fn);

  interface ProjectSeed {
    lat?: number;
    lon?: number;
    type?: string;
    location?: 'source' | 'admin';
    typeOrigin?: 'source' | 'admin';
    created?: boolean;
    retired?: boolean;
  }
  /** A project written by the administrator (the trigger lets it through untouched), optionally with a created link. */
  const project = async (seed: ProjectSeed = {}): Promise<string> => {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO core.project (name, latitude, longitude, project_type, location_origin, type_origin, retired_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7 THEN now() END) RETURNING id`,
      [
        `P ${randomBytes(4).toString('hex')}`,
        seed.lat ?? null,
        seed.lon ?? null,
        seed.type ?? null,
        seed.location ?? 'admin',
        seed.typeOrigin ?? 'admin',
        seed.retired === true,
      ],
    );
    const id = r.rows[0]!.id;
    if (seed.created === true) {
      // The project's own created link: made with the project (linked_at = created_at), as the worker's create does
      // in one transaction and the 0008 backfill did.
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, linked_at)
         VALUES ($1, 'datoms', $2, 'created', true, (SELECT created_at FROM core.project WHERE id = $1))`,
        [id, `site-${randomBytes(4).toString('hex')}`],
      );
    }
    return id;
  };
  /** Another link of a project (administrator), active unless told otherwise. */
  const addLink = async (
    projectId: string,
    method: 'auto_name' | 'created',
    state: { retired?: boolean; unlinked?: boolean; feeds?: boolean } = {},
  ): Promise<void> => {
    await admin.query(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, retired_at, unlinked_at)
       VALUES ($1, 'datoms', $2, $3, $4, CASE WHEN $5 THEN now() END, CASE WHEN $6 THEN now() END)`,
      [projectId, `l-${randomBytes(4).toString('hex')}`, method, state.feeds === true, state.retired === true, state.unlinked === true],
    );
  };
  /** The source stopped reporting the project's site: its created link is retired (D21-06e). */
  const retireCreatedLink = (projectId: string): Promise<unknown> =>
    admin.query(`UPDATE core.project_source SET retired_at = now() WHERE project_id = $1 AND link_method = 'created'`, [projectId]);
  const projectRow = async (id: string): Promise<Record<string, unknown>> =>
    (
      await admin.query(
        `SELECT name, latitude::float8 AS lat, longitude::float8 AS lon, project_type, location_origin, type_origin,
                retired_at, state, state_origin
           FROM core.project WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const sourceOwned = (extra: ProjectSeed = {}): Promise<string> =>
    project({ lat: 25.1, lon: 55.2, type: 'Residential', location: 'source', typeOrigin: 'source', created: true, ...extra });
  const adminOwned = (extra: ProjectSeed = {}): Promise<string> =>
    project({ lat: 24.4, lon: 54.4, type: 'Infra', location: 'admin', typeOrigin: 'admin', created: true, ...extra });

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraWorker}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`CREATE ROLE "${entraWorkerWide}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`GRANT UPDATE ON core.project TO "${entraWorkerWide}"`);
    await admin.query(`CREATE ROLE "${workerAndMigrator}" LOGIN IN ROLE nexus_worker, nexus_migrator`);
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${entraApiWide}" LOGIN IN ROLE nexus_api`);
    await admin.query(`GRANT UPDATE ON core.project TO "${entraApiWide}"`);
  });
  afterAll(async () => {
    for (const r of ROLES) await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of ROLES) await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  describe('core.source_site', () => {
    const insertSite = (c: pg.Client, values: Record<string, unknown>): Promise<unknown> => {
      const row = {
        source_system: 'datoms',
        external_id: `s${randomBytes(4).toString('hex')}`,
        first_seen_at: new Date(),
        last_seen_at: new Date(),
        ...values,
      };
      const keys = Object.keys(row);
      return c.query(
        `INSERT INTO core.source_site (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };

    it('stores a site as reported, with no position or type when the source sends none', async () => {
      await insertSite(admin, { external_id: '1270', name: 'GHAFWOODS' });
      await insertSite(admin, {
        external_id: '4127',
        name: 'Pune WTP',
        site_type_id: '12',
        site_type_name: 'Water Treatment Plant',
        latitude: 18.520431,
        longitude: 73.856743,
      });
      const r = await admin.query(
        `SELECT external_id, name, site_type_id, site_type_name, latitude::text AS lat, longitude::text AS lon, retired_at
           FROM core.source_site WHERE external_id IN ('1270', '4127') ORDER BY external_id`,
      );
      expect(r.rows).toEqual([
        { external_id: '1270', name: 'GHAFWOODS', site_type_id: null, site_type_name: null, lat: null, lon: null, retired_at: null },
        {
          external_id: '4127',
          name: 'Pune WTP',
          site_type_id: '12',
          site_type_name: 'Water Treatment Plant',
          lat: '18.520431',
          lon: '73.856743',
          retired_at: null,
        },
      ]);
    });

    it('keeps one row per (source_system, external_id)', async () => {
      await insertSite(admin, { external_id: 'dup-1' });
      expect(await sqlState(insertSite(admin, { external_id: 'dup-1' }))).toBe('23505');
      // Another source may use the same id.
      await admin.query(`INSERT INTO core.source_system (code, name) VALUES ('other_src', 'Other') ON CONFLICT DO NOTHING`);
      await insertSite(admin, { external_id: 'dup-1', source_system: 'other_src' });
      expect(await sqlState(insertSite(admin, { source_system: 'no_such_source' }))).toBe('23503');
    });

    it.each([
      ['an untrimmed id', { external_id: ' 12' }],
      ['an empty id', { external_id: '' }],
      ['an id over 128 characters', { external_id: 'x'.repeat(129) }],
      ['an empty name', { name: '' }],
      ['a name over 512 characters', { name: 'n'.repeat(513) }],
      ['an empty type id', { site_type_id: '' }],
      ['a type id over 64 characters', { site_type_id: '9'.repeat(65) }],
      ['a type name over 512 characters', { site_type_name: 't'.repeat(513) }],
      ['a latitude out of range', { latitude: 90.5, longitude: 10 }],
      ['a longitude out of range', { latitude: 10, longitude: -180.5 }],
      ['a latitude without a longitude', { latitude: 10 }],
      ['a longitude without a latitude', { longitude: 10 }],
    ])('refuses %s (CHECK, 23514)', async (_label, values) => {
      expect(await sqlState(insertSite(admin, values))).toBe('23514');
    });

    it('accepts the bounds: 128-character id, 512-character names, 64-character type id, the poles', async () => {
      await insertSite(admin, {
        external_id: 'b'.repeat(128),
        name: 'n'.repeat(512),
        site_type_id: '9'.repeat(64),
        site_type_name: 't'.repeat(512),
        latitude: -90,
        longitude: 180,
      });
    });

    it('needs first_seen_at and last_seen_at (23502) and moves updated_at on every update', async () => {
      expect(await sqlState(insertSite(admin, { first_seen_at: null }))).toBe('23502');
      expect(await sqlState(insertSite(admin, { last_seen_at: null }))).toBe('23502');
      await insertSite(admin, { external_id: 'touch-1', updated_at: '2000-01-01T00:00:00Z' });
      await admin.query(`UPDATE core.source_site SET name = 'Touched' WHERE external_id = 'touch-1'`);
      const r = await admin.query(`SELECT updated_at > '2001-01-01' AS moved FROM core.source_site WHERE external_id = 'touch-1'`);
      expect(r.rows[0].moved).toBe(true);
    });

    it('has no index beyond the primary key and the unique pair', async () => {
      const r = await admin.query<{ i: string }>(
        `SELECT indexrelid::regclass::text AS i FROM pg_index WHERE indrelid = 'core.source_site'::regclass ORDER BY 1`,
      );
      expect(r.rows.map((x) => x.i)).toEqual(['core.source_site_pkey', 'core.source_site_source_external_uq']);
    });
  });

  describe('grants on core.source_site', () => {
    it('gives the worker SELECT, a column INSERT and a column UPDATE, and nothing else', async () => {
      const t = await admin.query(`
        SELECT has_table_privilege('nexus_worker', 'core.source_site', 'SELECT') AS s,
               has_table_privilege('nexus_worker', 'core.source_site', 'INSERT') AS i,
               has_table_privilege('nexus_worker', 'core.source_site', 'UPDATE') AS u,
               has_table_privilege('nexus_worker', 'core.source_site', 'DELETE') AS d,
               has_table_privilege('nexus_worker', 'core.source_site', 'TRUNCATE') AS t`);
      expect(t.rows[0]).toEqual({ s: true, i: false, u: false, d: false, t: false });
      expect(await columnsWith(admin, 'nexus_worker', 'core.source_site', 'INSERT')).toEqual([
        'external_id',
        'first_seen_at',
        'last_seen_at',
        'latitude',
        'longitude',
        'name',
        'site_type_id',
        'site_type_name',
        'source_system',
      ]);
      expect(await columnsWith(admin, 'nexus_worker', 'core.source_site', 'UPDATE')).toEqual([
        'last_seen_at',
        'latitude',
        'longitude',
        'name',
        'retired_at',
        'site_type_id',
        'site_type_name',
      ]);
    });

    it('gives the API SELECT only', async () => {
      const t = await admin.query(`
        SELECT has_table_privilege('nexus_api', 'core.source_site', 'SELECT') AS s,
               has_table_privilege('nexus_api', 'core.source_site', 'INSERT') AS i,
               has_table_privilege('nexus_api', 'core.source_site', 'UPDATE') AS u,
               has_table_privilege('nexus_api', 'core.source_site', 'DELETE') AS d`);
      expect(t.rows[0]).toEqual({ s: true, i: false, u: false, d: false });
      expect(await columnsWith(admin, 'nexus_api', 'core.source_site', 'INSERT')).toEqual([]);
      expect(await columnsWith(admin, 'nexus_api', 'core.source_site', 'UPDATE')).toEqual([]);
    });

    it.each(['nexus_worker', 'entra'])('lets %s insert a site, update what the source reports, retire it and bring it back', async (who) => {
      const id = `w-${randomBytes(4).toString('hex')}`;
      await asWorker(who, async (c) => {
        await c.query(
          `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude, first_seen_at, last_seen_at)
           VALUES ('datoms', $1, 'Site', '7', 'Plant', NULL, NULL, now(), now())`,
          [id],
        );
        await c.query(
          `UPDATE core.source_site SET name = 'Site 2', site_type_id = '12', site_type_name = 'WTP', latitude = 25.2, longitude = 55.3,
                  last_seen_at = now() WHERE source_system = 'datoms' AND external_id = $1`,
          [id],
        );
        await c.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = $1`, [id]);
        await c.query(`UPDATE core.source_site SET retired_at = NULL WHERE external_id = $1`, [id]);
        // A batched upsert (the shape D21-06e may use): conflict target and the granted columns only.
        await c.query(
          `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at)
           VALUES ('datoms', $1, 'Site 3', now(), now())
           ON CONFLICT (source_system, external_id) DO UPDATE SET name = EXCLUDED.name, last_seen_at = EXCLUDED.last_seen_at`,
          [id],
        );
      });
      const r = await admin.query(`SELECT name, site_type_name, retired_at FROM core.source_site WHERE external_id = $1`, [id]);
      expect(r.rows[0]).toEqual({ name: 'Site 3', site_type_name: 'WTP', retired_at: null });
    });

    it.each(['nexus_worker', 'entra'])('refuses %s a DELETE, a TRUNCATE and a change of identity or first sighting (42501)', async (who) => {
      const id = `w-${randomBytes(4).toString('hex')}`;
      await admin.query(
        `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())`,
        [id],
      );
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`DELETE FROM core.source_site WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`TRUNCATE core.source_site`))).toBe('42501');
        for (const set of ["external_id = 'moved'", "source_system = 'datoms'", 'first_seen_at = now()', 'created_at = now()', 'id = gen_random_uuid()']) {
          expect(await sqlState(c.query(`UPDATE core.source_site SET ${set} WHERE external_id = $1`, [id])), set).toBe('42501');
        }
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at, retired_at)
               VALUES ('datoms', 'born-retired', now(), now(), now())`,
            ),
          ),
        ).toBe('42501');
      });
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.source_site WHERE external_id = $1`, [id])).rows[0].n).toBe(1);
    });

    it.each(['nexus_api', 'entra'])('lets %s read sites and refuses every write (42501)', async (who) => {
      const id = `a-${randomBytes(4).toString('hex')}`;
      await admin.query(
        `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())`,
        [id],
      );
      await asApi(who, async (c) => {
        expect((await c.query(`SELECT count(*)::int AS n FROM core.source_site WHERE external_id = $1`, [id])).rows[0].n).toBe(1);
        expect(
          await sqlState(
            c.query(`INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', 'api', now(), now())`),
          ),
        ).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.source_site SET name = 'x' WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`DELETE FROM core.source_site WHERE external_id = $1`, [id]))).toBe('42501');
      });
    });
  });

  describe('grants on core.project', () => {
    it('gives the worker INSERT (name, position, type) and UPDATE (position, type, retired_at) only, no DELETE', async () => {
      const t = await admin.query(`
        SELECT has_table_privilege('nexus_worker', 'core.project', 'INSERT') AS i,
               has_table_privilege('nexus_worker', 'core.project', 'UPDATE') AS u,
               has_table_privilege('nexus_worker', 'core.project', 'DELETE') AS d`);
      expect(t.rows[0]).toEqual({ i: false, u: false, d: false });
      expect(await columnsWith(admin, 'nexus_worker', 'core.project', 'INSERT')).toEqual([
        'latitude',
        'longitude',
        'name',
        'project_type',
      ]);
      expect(await columnsWith(admin, 'nexus_worker', 'core.project', 'UPDATE')).toEqual([
        'latitude',
        'longitude',
        'project_type',
        'retired_at',
      ]);
    });

    it('leaves the API update column list unchanged: the owner columns are not granted', async () => {
      const cols = await columnsWith(admin, 'nexus_api', 'core.project', 'UPDATE');
      expect(cols).toEqual(
        [
          'address',
          'boundary',
          'client_name',
          'code',
          'consultant_name',
          'district_id',
          'latitude',
          'longitude',
          'manager_name',
          'name',
          'project_type',
          'retired_at',
          'state',
          'state_origin',
          'timezone',
        ].sort(),
      );
      expect(cols).not.toContain('location_origin');
      expect(cols).not.toContain('type_origin');
    });

    it.each(['nexus_worker', 'entra'])('refuses %s a change of name, state or an owner (grant, 42501)', async (who) => {
      const id = await sourceOwned();
      const before = await projectRow(id);
      await asWorker(who, async (c) => {
        for (const set of ["name = 'Renamed'", "state = 'active'", "location_origin = 'admin'", "type_origin = 'admin'", 'name_changed_at = now()']) {
          expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
        }
        expect(await sqlState(c.query(`DELETE FROM core.project WHERE id = $1`, [id]))).toBe('42501');
        expect(
          await sqlState(c.query(`INSERT INTO core.project (name, location_origin) VALUES ('W', 'admin')`)),
        ).toBe('42501');
      });
      expect(await projectRow(id)).toEqual(before);
    });
  });

  describe('owner trigger: API sessions', () => {
    it.each(['nexus_api', 'entra'])('%s: an update of the position makes it admin-owned, the type keeps its owner', async (who) => {
      const id = await sourceOwned();
      await asApi(who, (c) => c.query(`UPDATE core.project SET latitude = 25.3, longitude = 55.4 WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({ lat: 25.3, lon: 55.4, location_origin: 'admin', type_origin: 'source' });
    });

    it.each(['nexus_api', 'entra'])('%s: an update of the type makes it admin-owned, the position keeps its owner', async (who) => {
      const id = await sourceOwned();
      await asApi(who, (c) => c.query(`UPDATE core.project SET project_type = 'Hotel' WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({ project_type: 'Hotel', location_origin: 'source', type_origin: 'admin' });
    });

    it.each(['nexus_api', 'entra'])('%s: clearing the position or the type is an admin edit too', async (who) => {
      const id = await sourceOwned();
      await asApi(who, (c) => c.query(`UPDATE core.project SET latitude = NULL, longitude = NULL, project_type = NULL WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({ lat: null, lon: null, project_type: null, location_origin: 'admin', type_origin: 'admin' });
    });

    it.each(['nexus_api', 'entra'])('%s: other edits, and writing the same values again, keep both owners', async (who) => {
      const id = await sourceOwned();
      await asApi(who, async (c) => {
        await c.query(`UPDATE core.project SET name = 'Renamed by admin', address = 'Dubai' WHERE id = $1`, [id]);
        await c.query(`UPDATE core.project SET latitude = 25.1, longitude = 55.2, project_type = 'Residential' WHERE id = $1`, [id]);
      });
      expect(await projectRow(id)).toMatchObject({ name: 'Renamed by admin', location_origin: 'source', type_origin: 'source' });
    });

    it.each(['nexus_api', 'entra'])('%s: an insert is admin-owned for both fields, even when it names the source', async (who) => {
      const name = `API ${randomBytes(4).toString('hex')}`;
      await asApi(who, (c) =>
        c.query(
          `INSERT INTO core.project (name, latitude, longitude, project_type, location_origin, type_origin)
           VALUES ($1, 25, 55, 'Villa', 'source', 'source')`,
          [name],
        ),
      );
      const r = await admin.query(`SELECT location_origin, type_origin FROM core.project WHERE name = $1`, [name]);
      expect(r.rows[0]).toEqual({ location_origin: 'admin', type_origin: 'admin' });
    });

    it.each(['nexus_api', 'entra'])('%s: an insert gets created_at = now(), whatever it sends (Low-1)', async (who) => {
      const name = `Old ${randomBytes(4).toString('hex')}`;
      await asApi(who, (c) =>
        c.query(`INSERT INTO core.project (name, created_at) VALUES ($1, '2000-01-01T00:00:00Z')`, [name]),
      );
      const r = await admin.query(
        `SELECT created_at > now() - interval '1 minute' AS recent FROM core.project WHERE name = $1`,
        [name],
      );
      expect(r.rows[0].recent).toBe(true);
    });

    it('refuses the API role an owner column (no grant, 42501)', async () => {
      const id = await adminOwned();
      await asApi('nexus_api', async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET location_origin = 'source' WHERE id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.project SET type_origin = 'source' WHERE id = $1`, [id]))).toBe('42501');
      });
    });

    it('never lets an API member set an owner to source, even with a wider grant (trigger)', async () => {
      const id = await adminOwned();
      await login(entraApiWide, (c) =>
        c.query(`UPDATE core.project SET location_origin = 'source', type_origin = 'source' WHERE id = $1`, [id]),
      );
      expect(await projectRow(id)).toMatchObject({ location_origin: 'admin', type_origin: 'admin' });
      // ...and an owner it did not touch through the fields stays what it was.
      const src = await sourceOwned();
      await login(entraApiWide, (c) => c.query(`UPDATE core.project SET location_origin = 'admin' WHERE id = $1`, [src]));
      expect(await projectRow(src)).toMatchObject({ location_origin: 'source', type_origin: 'source' });
    });
  });

  describe('owner trigger: worker sessions', () => {
    it.each(['nexus_worker', 'entra'])('%s: a project it creates is source-owned for both fields', async (who) => {
      const a = `W ${randomBytes(4).toString('hex')}`;
      const b = `W ${randomBytes(4).toString('hex')}`;
      await asWorker(who, async (c) => {
        await c.query(`INSERT INTO core.project (name, latitude, longitude, project_type) VALUES ($1, 18.52, 73.85, 'Water Treatment Plant')`, [a]);
        await c.query(`INSERT INTO core.project (name) VALUES ($1)`, [b]);
      });
      const r = await admin.query(
        `SELECT name, latitude::float8 AS lat, project_type, location_origin, type_origin, state FROM core.project WHERE name IN ($1, $2) ORDER BY name = $1 DESC`,
        [a, b],
      );
      expect(r.rows).toEqual([
        { name: a, lat: 18.52, project_type: 'Water Treatment Plant', location_origin: 'source', type_origin: 'source', state: 'unknown' },
        { name: b, lat: null, project_type: null, location_origin: 'source', type_origin: 'source', state: 'unknown' },
      ]);
    });

    it.each(['nexus_worker', 'entra'])('%s: refuses a project with half a position (42501)', async (who) => {
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`INSERT INTO core.project (name, latitude) VALUES ('Half', 25)`))).toBe('42501');
        expect(await sqlState(c.query(`INSERT INTO core.project (name, longitude) VALUES ('Half', 55)`))).toBe('42501');
      });
    });

    it.each(['nexus_worker', 'entra'])('%s: feeds a source-owned position and type', async (who) => {
      const id = await sourceOwned();
      const empty = await project({ location: 'source', typeOrigin: 'source', created: true });
      await asWorker(who, async (c) => {
        await c.query(`UPDATE core.project SET latitude = 25.5, longitude = 55.6, project_type = 'Hospital' WHERE id = $1`, [id]);
        await c.query(`UPDATE core.project SET latitude = 1.5, longitude = 2.5, project_type = 'Plant' WHERE id = $1`, [empty]);
      });
      expect(await projectRow(id)).toMatchObject({ lat: 25.5, lon: 55.6, project_type: 'Hospital', location_origin: 'source', type_origin: 'source' });
      expect(await projectRow(empty)).toMatchObject({ lat: 1.5, lon: 2.5, project_type: 'Plant', location_origin: 'source', type_origin: 'source' });
    });

    it.each(['nexus_worker', 'entra'])('%s: refuses a change of an admin-owned position or type (42501)', async (who) => {
      const id = await adminOwned();
      const mixed = await project({ lat: 24, lon: 54, type: 'Mall', location: 'admin', typeOrigin: 'source', created: true });
      const before = [await projectRow(id), await projectRow(mixed)];
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 1, longitude = 1 WHERE id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.project SET longitude = 1 WHERE id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.project SET project_type = 'Other' WHERE id = $1`, [id]))).toBe('42501');
        await expect(c.query(`UPDATE core.project SET latitude = 1, longitude = 1 WHERE id = $1`, [mixed])).rejects.toThrow(
          /position is admin-owned/,
        );
        // Feeding the source-owned type together with the admin-owned position fails as a whole.
        expect(
          await sqlState(c.query(`UPDATE core.project SET latitude = 1, longitude = 1, project_type = 'Other' WHERE id = $1`, [mixed])),
        ).toBe('42501');
      });
      expect([await projectRow(id), await projectRow(mixed)]).toEqual(before);
      // The source-owned type alone still feeds.
      await asWorker(who, (c) => c.query(`UPDATE core.project SET project_type = 'Other' WHERE id = $1`, [mixed]));
      expect(await projectRow(mixed)).toMatchObject({ project_type: 'Other', lat: 24, location_origin: 'admin', type_origin: 'source' });
    });

    it.each(['nexus_worker', 'entra'])('%s: writing an unchanged value is allowed on any owner (an idempotent re-run)', async (who) => {
      const id = await adminOwned();
      await asWorker(who, (c) => c.query(`UPDATE core.project SET latitude = 24.4, longitude = 54.4, project_type = 'Infra' WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({ location_origin: 'admin', type_origin: 'admin' });
    });

    it.each(['nexus_worker', 'entra'])('%s: never clears a stored value, even a source-owned one (42501)', async (who) => {
      const id = await sourceOwned();
      const before = await projectRow(id);
      await asWorker(who, async (c) => {
        for (const set of ['latitude = NULL', 'longitude = NULL', 'latitude = NULL, longitude = NULL', 'project_type = NULL']) {
          expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
        }
        await expect(c.query(`UPDATE core.project SET project_type = NULL WHERE id = $1`, [id])).rejects.toThrow(/never clears/);
      });
      expect(await projectRow(id)).toEqual(before);
      // A source-owned project with no position may not get half of one either.
      const empty = await project({ location: 'source', typeOrigin: 'source', created: true });
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 25 WHERE id = $1`, [empty]))).toBe('42501');
      });
    });

    it('refuses an owner change or another column to a worker member that holds a wider grant (trigger, 42501)', async () => {
      const id = await sourceOwned();
      const before = await projectRow(id);
      await login(entraWorkerWide, async (c) => {
        await expect(c.query(`UPDATE core.project SET location_origin = 'admin' WHERE id = $1`, [id])).rejects.toThrow(/who owns a field/);
        for (const set of ["location_origin = 'admin'", "type_origin = 'admin'", "name = 'x'", "state = 'active'", "state_origin = 'admin'", "address = 'x'", "code = 'x'"]) {
          expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
        }
        await expect(c.query(`UPDATE core.project SET name = 'x' WHERE id = $1`, [id])).rejects.toThrow(/may change only/);
        // What the worker may change still works for this member.
        await c.query(`UPDATE core.project SET latitude = 2, longitude = 3 WHERE id = $1`, [id]);
      });
      expect(await projectRow(id)).toEqual({ ...before, lat: 2, lon: 3 });
    });

    it.each(['nexus_worker', 'entra'])('%s: retires a source-created project once its created link is retired, stamped now(), never un-retires or moves it (42501)', async (who) => {
      const id = await sourceOwned();
      await retireCreatedLink(id);
      await asWorker(who, async (c) => {
        // N3: the value the worker sends is not trusted; the trigger stamps now().
        await c.query(`UPDATE core.project SET retired_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [id]);
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [id]))).toBe('42501');
        await expect(c.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [id])).rejects.toThrow(/never un-retires/);
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = now() - interval '1 day' WHERE id = $1`, [id]))).toBe('42501');
      });
      const r = await admin.query(`SELECT retired_at > now() - interval '1 minute' AS recent FROM core.project WHERE id = $1`, [id]);
      expect(r.rows[0].recent).toBe(true);
    });

    it.each(['nexus_worker', 'entra'])('%s: may retire while another link exists that is retired or unlinked', async (who) => {
      const retiredOther = await sourceOwned();
      await addLink(retiredOther, 'auto_name', { retired: true });
      await retireCreatedLink(retiredOther);
      const unlinkedOther = await sourceOwned();
      await addLink(unlinkedOther, 'auto_name', { unlinked: true });
      await retireCreatedLink(unlinkedOther);
      await asWorker(who, async (c) => {
        await c.query(`UPDATE core.project SET retired_at = now() WHERE id = ANY($1::uuid[])`, [[retiredOther, unlinkedOther]]);
      });
      expect((await projectRow(retiredOther))['retired_at']).not.toBeNull();
      expect((await projectRow(unlinkedOther))['retired_at']).not.toBeNull();
    });

    it.each(['nexus_worker', 'entra'])('%s: refuses the retire while the created link is active or unlinked, or another link is active (42501)', async (who) => {
      const active = await sourceOwned(); // created link not retired
      const unlinked = await sourceOwned(); // created link retired, then unlinked by an admin
      await admin.query(
        `UPDATE core.project_source SET unlinked_at = now(), feeds_fields = false, retired_at = now() WHERE project_id = $1`,
        [unlinked],
      );
      const otherActive = await sourceOwned(); // created link retired, another active link
      await addLink(otherActive, 'auto_name');
      await retireCreatedLink(otherActive);
      await asWorker(who, async (c) => {
        for (const id of [active, unlinked, otherActive]) {
          expect(await sqlState(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id])), id).toBe('42501');
        }
        await expect(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [active])).rejects.toThrow(
          /only a project a source created, once its created link is retired/,
        );
      });
      for (const id of [active, unlinked, otherActive]) {
        expect((await projectRow(id))['retired_at'], id).toBeNull();
      }
    });

    it.each(['nexus_worker', 'entra'])('%s: never retires a project an admin created (no created link, 42501)', async (who) => {
      const id = await project({ created: false });
      await addLink(id, 'auto_name', { retired: true });
      await asWorker(who, async (c) => {
        await expect(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id])).rejects.toThrow(/only a project a source created/);
      });
      expect((await projectRow(id))['retired_at']).toBeNull();
    });

    it.each(['nexus_worker', 'entra'])('%s: cannot forge a created link for an admin-made project to retire it (L1, 42501)', async (who) => {
      const id = await project({ lat: 24, lon: 54, type: 'Mall', created: false });
      const site = `forged-${randomBytes(4).toString('hex')}`;
      await asWorker(who, async (c) => {
        // The worker's INSERT grant on core.project_source has no linked_at: it defaults to now(), never the
        // project's created_at.
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, linked_at)
               VALUES ($1, 'datoms', $2, 'created', true, now())`,
              [id, site],
            ),
          ),
        ).toBe('42501');
        // Low-2: a created link for a project not created in this transaction is refused at insert.
        await expect(
          c.query(
            `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
             VALUES ($1, 'datoms', $2, 'created', false)`,
            [id, site],
          ),
        ).rejects.toThrow(/only for a project it created in the same transaction/);
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id]))).toBe('42501');
      });
      expect((await projectRow(id))['retired_at']).toBeNull();
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.project_source WHERE external_id = $1`, [site])).rows[0].n).toBe(0);
    });

    it.each(['nexus_worker', 'entra'])('%s: may not make a feeding link other than created, nor a created link for an older project (Low-2, 42501)', async (who) => {
      // An admin unlinked the created link of a source project; the worker tries to feed it through another link.
      const id = await sourceOwned();
      await admin.query(`UPDATE core.project_source SET unlinked_at = now(), feeds_fields = false WHERE project_id = $1`, [id]);
      await asWorker(who, async (c) => {
        for (const method of ['auto_name', 'admin']) {
          expect(
            await sqlState(
              c.query(
                `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
                 VALUES ($1, 'datoms', $2, $3, true)`,
                [id, `feed-${randomBytes(4).toString('hex')}`, method],
              ),
            ),
            method,
          ).toBe('42501');
        }
        await expect(
          c.query(
            `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
             VALUES ($1, 'datoms', $2, 'auto_name', true)`,
            [id, `feed-${randomBytes(4).toString('hex')}`],
          ),
        ).rejects.toThrow(/only a link the worker creates with its project may feed fields/);
        // A second created link for the (older) project is refused too, feeding or not.
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
               VALUES ($1, 'datoms', $2, 'created', false)`,
              [id, `again-${randomBytes(4).toString('hex')}`],
            ),
          ),
        ).toBe('42501');
        // The worker's legitimate links: an auto_name link that does not feed.
        await c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
           VALUES ($1, 'datoms', $2, 'auto_name', false)`,
          [id, `auto-${randomBytes(4).toString('hex')}`],
        );
      });
      const r = await admin.query(`SELECT count(*)::int AS n FROM core.project_source WHERE project_id = $1 AND feeds_fields`, [id]);
      expect(r.rows[0].n).toBe(0);
      // The position stays the admin's to change: no feeding link.
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 1, longitude = 1 WHERE id = $1`, [id]))).toBe('42501');
      });
    });

    it.each(['nexus_worker', 'entra'])('%s: the real create sequence (one transaction, savepoint) links, feeds, and later retires (Low-3)', async (who) => {
      const name = `Seq ${randomBytes(4).toString('hex')}`;
      const site = `seq-${randomBytes(4).toString('hex')}`;
      let id = '';
      await asWorker(who, async (c) => {
        await c.query('BEGIN');
        await c.query('SAVEPOINT linker_create');
        id = (
          await c.query<{ id: string }>(
            `INSERT INTO core.project (name, latitude, longitude, project_type) VALUES ($1, 25.2, 55.3, 'Plant') RETURNING id`,
            [name],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, source_name, first_seen_at, last_seen_at)
           VALUES ($1, 'datoms', $2, 'created', true, $3, now(), now()) ON CONFLICT DO NOTHING`,
          [id, site, name],
        );
        await c.query('RELEASE SAVEPOINT linker_create');
        await c.query('COMMIT');
        // A later run feeds the source-owned fields through that link.
        await c.query(`UPDATE core.project SET latitude = 25.4, longitude = 55.5, project_type = 'Hospital' WHERE id = $1`, [id]);
        // The site disappears: D21-06e retires the link, D21-06f the project.
        await c.query(`UPDATE core.project_source SET retired_at = now() WHERE source_system = 'datoms' AND external_id = $1`, [site]);
        await c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id]);
      });
      expect(await projectRow(id)).toMatchObject({
        lat: 25.4,
        lon: 55.5,
        project_type: 'Hospital',
        location_origin: 'source',
        type_origin: 'source',
        retired_at: expect.any(Date),
      });
      const link = await admin.query(
        `SELECT s.linked_at = p.created_at AS same FROM core.project_source s JOIN core.project p ON p.id = s.project_id WHERE s.external_id = $1`,
        [site],
      );
      expect(link.rows[0].same).toBe(true);
    });

    it.each(['nexus_worker', 'entra'])('%s: a created link in a later transaction than its project is refused (Low-3, 42501)', async (who) => {
      const site = `late-${randomBytes(4).toString('hex')}`;
      await asWorker(who, async (c) => {
        const id = (
          await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`Late ${randomBytes(4).toString('hex')}`])
        ).rows[0]!.id;
        await c.query('BEGIN');
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
               VALUES ($1, 'datoms', $2, 'created', true)`,
              [id, site],
            ),
          ),
        ).toBe('42501');
        await c.query('ROLLBACK');
        // So the project can never be retired by the worker either (no own created link).
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id]))).toBe('42501');
      });
    });

    it.each(['nexus_worker', 'entra'])('%s: feeds a field only through an active link with feeds_fields (L2, 42501)', async (who) => {
      const notFeeding = await sourceOwned();
      await admin.query(`UPDATE core.project_source SET feeds_fields = false WHERE project_id = $1`, [notFeeding]);
      const unlinked = await sourceOwned();
      await admin.query(`UPDATE core.project_source SET unlinked_at = now(), feeds_fields = false WHERE project_id = $1`, [unlinked]);
      const retiredLink = await sourceOwned();
      await retireCreatedLink(retiredLink);
      const noLink = await project({ lat: 25, lon: 55, type: 'Villa', location: 'source', typeOrigin: 'source' });
      const cases = [notFeeding, unlinked, retiredLink, noLink];
      const before = await Promise.all(cases.map((id) => projectRow(id)));
      await asWorker(who, async (c) => {
        for (const id of cases) {
          expect(await sqlState(c.query(`UPDATE core.project SET latitude = 1, longitude = 2 WHERE id = $1`, [id])), id).toBe('42501');
          expect(await sqlState(c.query(`UPDATE core.project SET project_type = 'Other' WHERE id = $1`, [id])), id).toBe('42501');
        }
        await expect(c.query(`UPDATE core.project SET project_type = 'Other' WHERE id = $1`, [notFeeding])).rejects.toThrow(
          /only an active link that feeds fields/,
        );
        // Writing the unchanged values stays allowed (a re-run).
        await c.query(`UPDATE core.project SET latitude = 25.1, longitude = 55.2, project_type = 'Residential' WHERE id = $1`, [notFeeding]);
      });
      expect(await Promise.all(cases.map((id) => projectRow(id)))).toEqual(before);
    });

    it('refuses a worker insert of a retired project or another state to a member with a wider grant (N2, 42501)', async () => {
      await admin.query(`GRANT INSERT ON core.project TO "${entraWorkerWide}"`);
      try {
        await login(entraWorkerWide, async (c) => {
          for (const [cols, vals] of [
            ['name, retired_at', "'R', now()"],
            ['name, state', "'S', 'active'"],
            ['name, state_origin', "'O', 'admin'"],
          ] as const) {
            expect(await sqlState(c.query(`INSERT INTO core.project (${cols}) VALUES (${vals})`)), cols).toBe('42501');
          }
          await expect(c.query(`INSERT INTO core.project (name, state) VALUES ('S', 'active')`)).rejects.toThrow(/starts active/);
          await c.query(`INSERT INTO core.project (name, state, state_origin) VALUES ('Defaults spelt out', 'unknown', 'source')`);
        });
      } finally {
        await admin.query(`REVOKE INSERT ON core.project FROM "${entraWorkerWide}"`);
      }
    });

    it('checks session_user too: a SECURITY DEFINER wrapper owned by nexus_migrator does not get around it', async () => {
      const fn = `public.test_feed_${randomBytes(3).toString('hex')}`;
      await as('nexus_migrator', (c) =>
        c.query(
          `CREATE FUNCTION ${fn}(p uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
             AS $f$ UPDATE core.project SET latitude = 1, longitude = 1, location_origin = 'source' WHERE id = p $f$`,
        ),
      );
      await admin.query(`GRANT EXECUTE ON FUNCTION ${fn}(uuid) TO "${entraWorker}"`);
      const id = await adminOwned();
      const before = await projectRow(id);
      try {
        await login(entraWorker, async (c) => {
          expect(await sqlState(c.query(`SELECT ${fn}($1)`, [id]))).toBe('42501');
        });
      } finally {
        await admin.query(`DROP FUNCTION ${fn}(uuid)`);
      }
      expect(await projectRow(id)).toEqual(before);
    });
  });

  describe('owner trigger: administrators', () => {
    it('lets nexus_migrator, a member of the worker and the migrator, and the superuser through untouched', async () => {
      const id = await adminOwned({ retired: true });
      await as('nexus_migrator', (c) =>
        c.query(`UPDATE core.project SET latitude = 1, longitude = 2, location_origin = 'source' WHERE id = $1`, [id]),
      );
      expect(await projectRow(id)).toMatchObject({ lat: 1, lon: 2, location_origin: 'source', type_origin: 'admin' });
      await login(workerAndMigrator, (c) =>
        c.query(`UPDATE core.project SET project_type = NULL, retired_at = NULL WHERE id = $1`, [id]),
      );
      expect(await projectRow(id)).toMatchObject({ project_type: null, type_origin: 'admin', retired_at: null });
      await admin.query(`UPDATE core.project SET type_origin = 'source', latitude = NULL, longitude = NULL WHERE id = $1`, [id]);
      expect(await projectRow(id)).toMatchObject({ lat: null, location_origin: 'source', type_origin: 'source' });
      // An insert by an administrator keeps what it names (the column defaults are 'admin').
      const name = `Seed ${randomBytes(4).toString('hex')}`;
      await as('nexus_migrator', (c) => c.query(`INSERT INTO core.project (name, location_origin) VALUES ($1, 'source')`, [name]));
      const r = await admin.query(`SELECT location_origin, type_origin FROM core.project WHERE name = $1`, [name]);
      expect(r.rows[0]).toEqual({ location_origin: 'source', type_origin: 'admin' });
    });

    it('is a BEFORE INSERT OR UPDATE row trigger, not executable by PUBLIC, the API or the worker', async () => {
      const t = await admin.query(
        `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'core.project'::regclass AND tgname = 'project_field_owner'`,
      );
      expect(t.rows[0]?.def).toBe(
        'CREATE TRIGGER project_field_owner BEFORE INSERT OR UPDATE ON core.project FOR EACH ROW EXECUTE FUNCTION core.project_field_owner()',
      );
      const r = await admin.query(`
        SELECT has_function_privilege('public', 'core.project_field_owner()', 'EXECUTE') AS p,
               has_function_privilege('nexus_api', 'core.project_field_owner()', 'EXECUTE') AS a,
               has_function_privilege('nexus_worker', 'core.project_field_owner()', 'EXECUTE') AS w,
               (SELECT prosecdef FROM pg_proc WHERE oid = 'core.project_field_owner()'::regprocedure) AS definer`);
      expect(r.rows[0]).toEqual({ p: false, a: false, w: false, definer: false });
    });
  });

  it('project_source_worker_insert is a BEFORE INSERT row trigger, SECURITY INVOKER, pinned search_path, executable by nobody', async () => {
    const t = await admin.query(
      `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'core.project_source'::regclass AND tgname = 'project_source_worker_insert'`,
    );
    expect(t.rows[0]?.def).toBe(
      'CREATE TRIGGER project_source_worker_insert BEFORE INSERT ON core.project_source FOR EACH ROW EXECUTE FUNCTION core.project_source_worker_insert()',
    );
    const r = await admin.query(`
      SELECT has_function_privilege('public', 'core.project_source_worker_insert()', 'EXECUTE') AS p,
             has_function_privilege('nexus_api', 'core.project_source_worker_insert()', 'EXECUTE') AS a,
             has_function_privilege('nexus_worker', 'core.project_source_worker_insert()', 'EXECUTE') AS w,
             (SELECT prosecdef FROM pg_proc WHERE oid = 'core.project_source_worker_insert()'::regprocedure) AS definer,
             (SELECT proconfig FROM pg_proc WHERE oid = 'core.project_source_worker_insert()'::regprocedure) AS config,
             (SELECT proconfig FROM pg_proc WHERE oid = 'core.project_field_owner()'::regprocedure) AS owner_config`);
    expect(r.rows[0]).toEqual({
      p: false,
      a: false,
      w: false,
      definer: false,
      config: ['search_path=pg_catalog, pg_temp'],
      owner_config: ['search_path=pg_catalog, pg_temp'],
    });
  });

  describe('settings', () => {
    it('seeds catalogue.sites_enabled (true) and catalogue.retire_max_sites_per_run (1)', async () => {
      const r = await admin.query<{ key: string; value: unknown; description: string }>(
        `SELECT key, value, description FROM core.setting
          WHERE key IN ('catalogue.sites_enabled', 'catalogue.retire_max_sites_per_run') ORDER BY key`,
      );
      expect(r.rows.map((x) => [x.key, x.value])).toEqual([
        ['catalogue.retire_max_sites_per_run', 1],
        ['catalogue.sites_enabled', true],
      ]);
      expect(r.rows[0]!.description).toMatch(/site_retire_blocked/);
      expect(r.rows[1]!.description).toMatch(/sites_forbidden/);
    });

    it.each(['nexus_api', 'entra'])('the 0011 guard refuses both keys to %s (insert and update, 42501)', async (who) => {
      await asApi(who, async (c) => {
        for (const key of ['catalogue.sites_enabled', 'catalogue.retire_max_sites_per_run', ' Catalogue.Retire_Max_Sites_Per_Run ']) {
          expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '5')`, [key])), key).toBe('42501');
        }
        expect(await sqlState(c.query(`UPDATE core.setting SET value = '50' WHERE key = 'catalogue.retire_max_sites_per_run'`))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.setting SET value = 'false' WHERE key = 'catalogue.sites_enabled'`))).toBe('42501');
        await expect(
          c.query(`UPDATE core.setting SET value = '50' WHERE key = 'catalogue.retire_max_sites_per_run'`),
        ).rejects.toThrow(/"catalogue.retire_max_sites_per_run" is deploy-only/);
      });
      const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'catalogue.retire_max_sites_per_run'`);
      expect(r.rows[0].value).toBe(1);
    });
  });

  it('backfills the owners from created links, and down / up remove and restore everything', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const state = async (): Promise<Record<string, unknown>> =>
      (
        await c.query(`
          SELECT to_regclass('core.source_site') IS NOT NULL AS site_table,
                 (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'core.project'::regclass
                     AND attname IN ('location_origin', 'type_origin') AND NOT attisdropped) AS owner_columns,
                 to_regprocedure('core.project_field_owner()') IS NOT NULL AS fn,
                 (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'project_source_worker_insert') AS link_guard,
                 to_regprocedure('core.project_source_worker_insert()') IS NOT NULL AS link_guard_fn,
                 (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'project_field_owner') AS triggers,
                 (SELECT count(*)::int FROM core.setting
                   WHERE key IN ('catalogue.sites_enabled', 'catalogue.retire_max_sites_per_run')) AS settings,
                 has_column_privilege('nexus_worker', 'core.project', 'name', 'INSERT') AS insert_name,
                 has_column_privilege('nexus_worker', 'core.project', 'latitude', 'INSERT') AS insert_latitude,
                 has_column_privilege('nexus_worker', 'core.project', 'latitude', 'UPDATE') AS update_latitude,
                 has_column_privilege('nexus_worker', 'core.project', 'retired_at', 'UPDATE') AS update_retired`)
      ).rows[0];
    /** A link; a created one is the project's own (linked_at = created_at) unless `later`. */
    const link = (projectId: string, method: string, unlinked = false, later = false): Promise<unknown> =>
      c.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, unlinked_at, linked_at)
         VALUES ($1, 'datoms', $2, $3, false, CASE WHEN $4 THEN now() END,
                 CASE WHEN $3 = 'created' AND NOT $5 THEN (SELECT created_at FROM core.project WHERE id = $1) ELSE now() END)`,
        [projectId, `bf-${randomBytes(4).toString('hex')}`, method, unlinked, later],
      );
    const add = async (name: string, lat: number | null, lon: number | null, type: string | null): Promise<string> =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO core.project (name, latitude, longitude, project_type, updated_at) VALUES ($1, $2, $3, $4, '2001-02-03T04:05:06Z') RETURNING id`,
          [name, lat, lon, type],
        )
      ).rows[0]!.id;
    try {
      await c.connect();
      expect(await state()).toEqual({
        site_table: true,
        owner_columns: 2,
        fn: true,
        link_guard: 1,
        link_guard_fn: true,
        triggers: 1,
        settings: 2,
        insert_name: true,
        insert_latitude: true,
        update_latitude: true,
        update_retired: true,
      });
      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0020.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0020);
      expect(await state()).toEqual({
        site_table: false,
        owner_columns: 0,
        fn: false,
        link_guard: 0,
        link_guard_fn: false,
        triggers: 0,
        settings: 0,
        insert_name: true,
        insert_latitude: false,
        update_latitude: false,
        update_retired: false,
      });

      // The projects that exist when 0020 runs.
      const createdEmpty = await add('created, nothing set', null, null, null);
      await link(createdEmpty, 'created');
      const createdPositioned = await add('created, position set', 25, 55, null);
      await link(createdPositioned, 'created');
      const createdTyped = await add('created, type set', null, null, 'Residential');
      await link(createdTyped, 'created');
      const createdHalf = await add('created, half a position', 25, null, null);
      await link(createdHalf, 'created');
      const createdUnlinked = await add('created link unlinked', null, null, null);
      await link(createdUnlinked, 'created', true);
      const autoName = await add('auto_name link only', null, null, null);
      await link(autoName, 'auto_name');
      const noLink = await add('admin project, no link', null, null, null);
      const createdPlusOther = await add('created and another link', null, null, null);
      await link(createdPlusOther, 'created');
      await link(createdPlusOther, 'auto_name');
      const createdLater = await add('created link made later', null, null, null);
      await link(createdLater, 'created', false, true);

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0020);
      expect(await state()).toMatchObject({ site_table: true, owner_columns: 2, fn: true, link_guard: 1, link_guard_fn: true, triggers: 1, settings: 2, update_latitude: true });

      const owners = await c.query<{ id: string; location_origin: string; type_origin: string; touched: boolean }>(
        `SELECT id, location_origin, type_origin, updated_at <> '2001-02-03T04:05:06Z' AS touched FROM core.project`,
      );
      const byId = new Map(owners.rows.map((r) => [r.id, [r.location_origin, r.type_origin]]));
      expect(byId.get(createdEmpty)).toEqual(['source', 'source']);
      expect(byId.get(createdPositioned)).toEqual(['admin', 'source']);
      expect(byId.get(createdTyped)).toEqual(['source', 'admin']);
      expect(byId.get(createdHalf)).toEqual(['admin', 'source']);
      expect(byId.get(createdUnlinked)).toEqual(['admin', 'admin']);
      expect(byId.get(autoName)).toEqual(['admin', 'admin']);
      expect(byId.get(noLink)).toEqual(['admin', 'admin']);
      expect(byId.get(createdPlusOther)).toEqual(['source', 'source']);
      expect(byId.get(createdLater)).toEqual(['admin', 'admin']);
      // The backfill does not move updated_at.
      expect(owners.rows.filter((r) => r.touched)).toEqual([]);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
