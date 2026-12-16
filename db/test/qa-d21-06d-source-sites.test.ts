import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { seed } from '../src/admin/seed.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * QA D21-06d (migration 0020): the write paths the D21-06e / D21-06f plan describes, run in SQL the way the
 * worker's catalogue sync and SiteLinker will run them, as nexus_worker (SET ROLE) and as an Entra-style member login,
 * plus the API's admin edits, ON CONFLICT upserts on core.source_site, Q96 (no rename by the worker) and the
 * backfill on the seeded database with projects the pre-0020 worker made.
 */

const FROM_0020 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0020_source_sites')
  .sort();

const IDENTITY_LOCK = `SELECT pg_advisory_xact_lock(hashtextextended('nexus.admin_projects.identity', 0))`;

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('QA D21-06d: 0020 under the D21-06e/f write paths (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const tag = `nexus_test_qa06d_${randomBytes(4).toString('hex')}`;
  const entraWorker = `${tag}_w`;
  const entraApi = `${tag}_a`;
  const ROLES = [entraWorker, entraApi];

  const connect = async <T>(url: string, setRole: string | null, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      if (setRole !== null) await c.query(`SET ROLE "${setRole}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  const loginUrl = (role: string): string => {
    const url = new URL(db.adminUrl);
    url.username = role;
    url.password = '';
    return url.toString();
  };
  const asWorker = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    who === 'nexus_worker' ? connect(db.adminUrl, 'nexus_worker', fn) : connect(loginUrl(entraWorker), null, fn);
  const asApi = <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> =>
    who === 'nexus_api' ? connect(db.adminUrl, 'nexus_api', fn) : connect(loginUrl(entraApi), null, fn);

  const projectRow = async (id: string, c: pg.Client = admin): Promise<Record<string, unknown>> =>
    (
      await c.query(
        `SELECT name, latitude::float8 AS lat, longitude::float8 AS lon, project_type, location_origin, type_origin,
                state, state_origin, retired_at
           FROM core.project WHERE id = $1`,
        [id],
      )
    ).rows[0];

  interface CreatedSite {
    externalId: string;
    name: string;
    lat: number | null;
    lon: number | null;
    type: string | null;
  }
  const newSite = (over: Partial<CreatedSite> = {}): CreatedSite => ({
    externalId: `qa-${randomBytes(4).toString('hex')}`,
    name: `QA site ${randomBytes(4).toString('hex')}`,
    lat: 25.204,
    lon: 55.27,
    type: 'Water Treatment Plant',
    ...over,
  });

  /**
   * SiteLinker's create (D21-06f step 3) as the worker: under the identity lock, in ONE transaction, a savepoint,
   * the project from the site (name, position only as a pair, type = siteTypeName), then the created link that feeds.
   */
  const workerCreate = async (c: pg.Client, site: CreatedSite): Promise<string> => {
    await c.query('BEGIN');
    try {
      await c.query(IDENTITY_LOCK);
      await c.query('SAVEPOINT linker_create');
      const cols = ['name'];
      const vals: unknown[] = [site.name];
      if (site.lat !== null && site.lon !== null) {
        cols.push('latitude', 'longitude');
        vals.push(site.lat, site.lon);
      }
      if (site.type !== null) {
        cols.push('project_type');
        vals.push(site.type);
      }
      const r = await c.query<{ id: string }>(
        `INSERT INTO core.project (${cols.join(', ')}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        vals,
      );
      const id = r.rows[0]!.id;
      await c.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, source_name,
                                          source_payload, first_seen_at, last_seen_at)
         VALUES ($1, 'datoms', $2, 'created', true, $3, $4, now(), now())`,
        [id, site.externalId, site.name, JSON.stringify({ externalId: site.externalId, name: site.name })],
      );
      await c.query('RELEASE SAVEPOINT linker_create');
      await c.query('COMMIT');
      return id;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  };

  beforeAll(async () => {
    db = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraWorker}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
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

  describe('worker: create, feed, retire (D21-06f simulated)', () => {
    it.each(['nexus_worker', 'entra'])('%s: a project created from a site carries its position and type, owned by the source, with its own created link', async (who) => {
      const site = newSite();
      const id = await asWorker(who, (c) => workerCreate(c, site));
      expect(await projectRow(id)).toEqual({
        name: site.name,
        lat: site.lat,
        lon: site.lon,
        project_type: site.type,
        location_origin: 'source',
        type_origin: 'source',
        state: 'unknown',
        state_origin: 'source',
        retired_at: null,
      });
      const link = await admin.query(
        `SELECT s.linked_at = p.created_at AS own, s.linked_by, s.feeds_fields
           FROM core.project_source s JOIN core.project p ON p.id = s.project_id WHERE s.project_id = $1`,
        [id],
      );
      expect(link.rows).toEqual([{ own: true, linked_by: null, feeds_fields: true }]);
    });

    it.each(['nexus_worker', 'entra'])('%s: a site with no position or type gives a project owned by the source for both, filled by a later walk', async (who) => {
      const site = newSite({ lat: null, lon: null, type: null });
      const id = await asWorker(who, async (c) => {
        const pid = await workerCreate(c, site);
        await c.query(`UPDATE core.project SET latitude = 24.5, longitude = 54.4, project_type = 'Mall' WHERE id = $1`, [pid]);
        return pid;
      });
      expect(await projectRow(id)).toMatchObject({ lat: 24.5, lon: 54.4, project_type: 'Mall', location_origin: 'source', type_origin: 'source' });
    });

    it.each(['nexus_worker', 'entra'])('%s: refuses half a position on create (the whole create rolls back, no orphan project)', async (who) => {
      const name = `QA half ${randomBytes(4).toString('hex')}`;
      await asWorker(who, async (c) => {
        await c.query('BEGIN');
        expect(await sqlState(c.query(`INSERT INTO core.project (name, latitude) VALUES ($1, 25)`, [name]))).toBe('42501');
        await c.query('ROLLBACK');
      });
      const r = await admin.query(`SELECT count(*)::int AS n FROM core.project WHERE name = $1`, [name]);
      expect(r.rows[0].n).toBe(0);
    });

    it.each(['nexus_worker', 'entra'])('%s: Q96, a created project keeps its name: the worker can never rename it', async (who) => {
      const site = newSite();
      const id = await asWorker(who, (c) => workerCreate(c, site));
      await asWorker(who, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET name = 'Renamed by DATOMS' WHERE id = $1`, [id]))).toBe('42501');
        // Not even together with a field it may feed.
        expect(
          await sqlState(c.query(`UPDATE core.project SET name = 'Renamed', latitude = 24.1, longitude = 54.1 WHERE id = $1`, [id])),
        ).toBe('42501');
        // Nor through an upsert on core.project (no conflict target it can name, and no UPDATE (name)).
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.project (name) VALUES ('x') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
            ),
          ),
        ).toBe('42501');
      });
      expect((await projectRow(id))['name']).toBe(site.name);
    });

    it.each(['nexus_worker', 'entra'])('%s: feeds changed values while source-owned; a null never clears; nothing else moves', async (who) => {
      const site = newSite();
      const id = await asWorker(who, (c) => workerCreate(c, site));
      await asWorker(who, async (c) => {
        await c.query(`UPDATE core.project SET latitude = 25.3, longitude = 55.4, project_type = 'Hospital' WHERE id = $1`, [id]);
        for (const set of ['latitude = NULL, longitude = NULL', 'latitude = NULL', 'longitude = NULL', 'project_type = NULL']) {
          expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
        }
        for (const set of ["state = 'active'", "state_origin = 'admin'", "code = 'X'", "district_id = NULL", "address = 'a'", "client_name = 'c'"]) {
          expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), set).toBe('42501');
        }
      });
      expect(await projectRow(id)).toMatchObject({ lat: 25.3, lon: 55.4, project_type: 'Hospital', location_origin: 'source', type_origin: 'source' });
    });

    it.each(['nexus_worker', 'entra'])('%s: link retired, then project retired under the identity lock; never un-retired when the site comes back', async (who) => {
      const site = newSite();
      const id = await asWorker(who, (c) => workerCreate(c, site));
      await asWorker(who, async (c) => {
        // D21-06e: the site's link is retired by the safe-retire rule.
        await c.query(`UPDATE core.project_source SET retired_at = now() WHERE source_system = 'datoms' AND external_id = $1`, [site.externalId]);
        // D21-06f step 5: the project, under the same lock as the admin link path.
        await c.query('BEGIN');
        await c.query(IDENTITY_LOCK);
        const r = await c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1 AND retired_at IS NULL`, [id]);
        expect(r.rowCount).toBe(1);
        await c.query('COMMIT');
        // The site comes back: the link is un-retired (allowed), the project stays retired (refused).
        await c.query(`UPDATE core.project_source SET retired_at = NULL WHERE source_system = 'datoms' AND external_id = $1`, [site.externalId]);
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [id]))).toBe('42501');
      });
      expect((await projectRow(id))['retired_at']).not.toBeNull();
    });

    it.each(['nexus_worker', 'entra'])('%s: a created link in a later transaction than its project is refused, so the project can never be retired', async (who) => {
      // Guards D21-06f: the create must stay one transaction (project_source_worker_insert, 9e69ac5). A split create
      // is refused at the link, leaving a project with no link the worker can never retire or feed.
      const site = newSite();
      const id = await asWorker(who, async (c) => {
        const r = await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [site.name]);
        const pid = r.rows[0]!.id;
        await c.query(`SELECT pg_sleep(0.01)`);
        for (const feeds of [true, false]) {
          expect(
            await sqlState(
              c.query(
                `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
                 VALUES ($1, 'datoms', $2, 'created', $3)`,
                [pid, site.externalId, feeds],
              ),
            ),
            `feeds ${feeds}`,
          ).toBe('42501');
        }
        expect(await sqlState(c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [pid]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 1, longitude = 1 WHERE id = $1`, [pid]))).toBe('42501');
        return pid;
      });
      expect((await projectRow(id))['retired_at']).toBeNull();
      const links = await admin.query(`SELECT count(*)::int AS n FROM core.project_source WHERE project_id = $1`, [id]);
      expect(links.rows[0].n).toBe(0);
    });

    it.each(['nexus_worker', 'entra'])('%s: an auto_name link never feeds, and a created link to another project is refused (42501)', async (who) => {
      const existing = await asWorker(who, (c) => workerCreate(c, newSite()));
      const adminMade = (
        await admin.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`QA am ${randomBytes(4).toString('hex')}`])
      ).rows[0]!.id;
      await asWorker(who, async (c) => {
        await c.query('BEGIN');
        // Even inside a transaction that created a project of its own, a created link to an older project is refused.
        await c.query(`INSERT INTO core.project (name) VALUES ($1)`, [`QA own ${randomBytes(4).toString('hex')}`]);
        for (const pid of [existing, adminMade]) {
          await c.query('SAVEPOINT s');
          expect(
            await sqlState(
              c.query(
                `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
                 VALUES ($1, 'datoms', $2, 'created', false)`,
                [pid, `qa-x-${randomBytes(4).toString('hex')}`],
              ),
            ),
          ).toBe('42501');
          await c.query('ROLLBACK TO SAVEPOINT s');
        }
        await c.query('COMMIT');
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
               VALUES ($1, 'datoms', $2, 'auto_name', true)`,
              [adminMade, `qa-an-${randomBytes(4).toString('hex')}`],
            ),
          ),
        ).toBe('42501');
        // auto_name without feeding stays allowed (S3-02 linking.name_match = auto).
        await c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
           VALUES ($1, 'datoms', $2, 'auto_name', false)`,
          [adminMade, `qa-an-${randomBytes(4).toString('hex')}`],
        );
      });
    });

    it.each(['nexus_api', 'entra'])('%s: created_at is stamped now() on an API insert, whatever it sends', async (a) => {
      const id = await asApi(a, async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO core.project (name, created_at) VALUES ($1, '2000-01-01T00:00:00Z') RETURNING id`,
            [`QA ts ${randomBytes(4).toString('hex')}`],
          )
        ).rows[0]!.id,
      );
      const r = await admin.query(`SELECT created_at > now() - interval '1 minute' AS recent FROM core.project WHERE id = $1`, [id]);
      expect(r.rows[0].recent).toBe(true);
    });

    it.each(['nexus_worker', 'entra'])('%s: a savepoint rollback before the create keeps the own-link rule (same transaction time)', async (who) => {
      const site = newSite();
      const id = await asWorker(who, async (c) => {
        await c.query('BEGIN');
        await c.query(IDENTITY_LOCK);
        await c.query('SAVEPOINT linker_create');
        await c.query(`INSERT INTO core.project (name) VALUES ('QA rolled back attempt')`);
        await c.query('ROLLBACK TO SAVEPOINT linker_create');
        const pid = await c
          .query<{ id: string }>(`INSERT INTO core.project (name, project_type) VALUES ($1, 'Plant') RETURNING id`, [site.name])
          .then((r) => r.rows[0]!.id);
        await c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
           VALUES ($1, 'datoms', $2, 'created', true)`,
          [pid, site.externalId],
        );
        await c.query('COMMIT');
        await c.query(`UPDATE core.project_source SET retired_at = now() WHERE project_id = $1`, [pid]);
        await c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [pid]);
        return pid;
      });
      expect((await projectRow(id))['retired_at']).not.toBeNull();
    });
  });

  describe('API: an admin edit takes ownership for good', () => {
    it.each([
      ['nexus_worker', 'nexus_api'],
      ['entra', 'entra'],
    ])('worker %s / API %s: position then type become admin-owned; the worker then changes only what is still source-owned', async (w, a) => {
      const site = newSite();
      const id = await asWorker(w, (c) => workerCreate(c, site));

      // A full-form save that rewrites the same position and type and changes only the name keeps both owners.
      await asApi(a, (c) =>
        c.query(`UPDATE core.project SET name = $2, latitude = $3, longitude = $4, project_type = $5 WHERE id = $1`, [
          id,
          `${site.name} (renamed by admin)`,
          site.lat,
          site.lon,
          site.type,
        ]),
      );
      expect(await projectRow(id)).toMatchObject({ location_origin: 'source', type_origin: 'source' });

      // The admin moves the pin.
      await asApi(a, (c) => c.query(`UPDATE core.project SET latitude = 24.9, longitude = 55.1 WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({ lat: 24.9, lon: 55.1, location_origin: 'admin', type_origin: 'source' });

      await asWorker(w, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 25.5, longitude = 55.5 WHERE id = $1`, [id]))).toBe('42501');
        await c.query(`UPDATE core.project SET project_type = 'Fed type' WHERE id = $1`, [id]);
        // The worker cannot hand the field back to the source.
        expect(await sqlState(c.query(`UPDATE core.project SET location_origin = 'source' WHERE id = $1`, [id]))).toBe('42501');
      });

      // The admin sets the type; even setting the value the source last fed is an edit only if it changes.
      await asApi(a, (c) => c.query(`UPDATE core.project SET project_type = 'Admin type' WHERE id = $1`, [id]));
      await asWorker(w, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET project_type = 'Fed again' WHERE id = $1`, [id]))).toBe('42501');
      });

      // Moving the pin back to the source's value does not hand it back either.
      await asApi(a, (c) =>
        c.query(`UPDATE core.project SET latitude = $2, longitude = $3 WHERE id = $1`, [id, site.lat, site.lon]),
      );
      // Retire and restore by the admin keep the owners.
      await asApi(a, (c) => c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [id]));
      await asApi(a, (c) => c.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [id]));
      expect(await projectRow(id)).toMatchObject({
        name: `${site.name} (renamed by admin)`,
        lat: site.lat,
        lon: site.lon,
        project_type: 'Admin type',
        location_origin: 'admin',
        type_origin: 'admin',
        retired_at: null,
      });
      // The API holds no grant on the owners: it cannot hand a field back to the source either.
      await asApi(a, async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET type_origin = 'source' WHERE id = $1`, [id]))).toBe('42501');
      });
    });

    it.each(['nexus_api', 'entra'])('%s: a project the API creates is admin-owned, so linking DATOMS to it never feeds it', async (a) => {
      const id = await asApi(a, async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO core.project (name, latitude, longitude, project_type, location_origin, type_origin)
             VALUES ($1, 24.4, 54.6, 'Admin made', 'source', 'source') RETURNING id`,
            [`QA admin made ${randomBytes(4).toString('hex')}`],
          )
        ).rows[0]!.id,
      );
      // An admin turns feeds_fields on for a DATOMS link (as the API would; the administrator writes it here).
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', $2, 'auto_name', true)`,
        [id, `qa-al-${randomBytes(4).toString('hex')}`],
      );
      await asWorker('nexus_worker', async (c) => {
        expect(await sqlState(c.query(`UPDATE core.project SET latitude = 25, longitude = 55 WHERE id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`UPDATE core.project SET project_type = 'From DATOMS' WHERE id = $1`, [id]))).toBe('42501');
      });
      expect(await projectRow(id)).toMatchObject({ lat: 24.4, lon: 54.6, project_type: 'Admin made', location_origin: 'admin', type_origin: 'admin' });
    });
  });

  describe('core.source_site upserts (D21-06e simulated)', () => {
    /** Batched upsert written on change only, as CatalogueRepository.upsertSites will. Returns the rows touched. */
    const upsert = (c: pg.Client, rows: Array<[string, string | null, string | null, string | null, number | null, number | null]>): Promise<number> =>
      c
        .query(
          `INSERT INTO core.source_site AS s (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude,
                                              first_seen_at, last_seen_at)
           SELECT 'datoms', x.id, x.name, x.tid, x.tname, x.lat, x.lon, now(), now()
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::numeric[], $6::numeric[])
                  AS x(id, name, tid, tname, lat, lon)
           ON CONFLICT (source_system, external_id) DO UPDATE
              SET name = coalesce(EXCLUDED.name, s.name),
                  site_type_id = EXCLUDED.site_type_id, site_type_name = EXCLUDED.site_type_name,
                  latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude,
                  retired_at = NULL
            WHERE (coalesce(EXCLUDED.name, s.name), EXCLUDED.site_type_id, EXCLUDED.site_type_name, EXCLUDED.latitude, EXCLUDED.longitude)
                  IS DISTINCT FROM (s.name, s.site_type_id, s.site_type_name, s.latitude, s.longitude)
               OR s.retired_at IS NOT NULL`,
          [0, 1, 2, 3, 4, 5].map((i) => rows.map((r) => r[i])),
        )
        .then((r) => r.rowCount ?? 0);

    it.each(['nexus_worker', 'entra'])('%s: inserts, re-runs with no write, updates on change, stores a null pair, brings a retired site back', async (who) => {
      const p = `qa-up-${randomBytes(3).toString('hex')}`;
      const rows: Array<[string, string | null, string | null, string | null, number | null, number | null]> = [
        [`${p}-1`, 'Pune WTP', '12', 'Water Treatment Plant', 18.52, 73.856],
        [`${p}-2`, 'Chakan Plant', '7', 'Plant', null, null],
        [`${p}-3`, null, null, null, null, null],
      ];
      await asWorker(who, async (c) => {
        expect(await upsert(c, rows)).toBe(3);
        const before = await c.query(`SELECT external_id, updated_at FROM core.source_site WHERE external_id LIKE $1 ORDER BY 1`, [`${p}-%`]);
        expect(await upsert(c, rows)).toBe(0);
        const after = await c.query(`SELECT external_id, updated_at FROM core.source_site WHERE external_id LIKE $1 ORDER BY 1`, [`${p}-%`]);
        expect(after.rows).toEqual(before.rows);
        // DATOMS drops the position of site 1 (a null pair) and renames site 2; an absent name never clears one.
        expect(
          await upsert(c, [
            [`${p}-1`, null, '12', 'Water Treatment Plant', null, null],
            [`${p}-2`, 'Chakan Plant 2', '7', 'Plant', null, null],
            rows[2]!,
          ]),
        ).toBe(2);
        // last_seen_at for every listed site, one batched UPDATE.
        await c.query(`UPDATE core.source_site SET last_seen_at = now() WHERE source_system = 'datoms' AND external_id = ANY($1::text[])`, [
          rows.map((r) => r[0]),
        ]);
        // Retired by the safe-retire rule, then listed again.
        await c.query(`UPDATE core.source_site SET retired_at = now() WHERE external_id = $1`, [`${p}-3`]);
        expect(await upsert(c, [rows[2]!])).toBe(1);
      });
      const r = await admin.query(
        `SELECT external_id, name, site_type_id, site_type_name, latitude::float8 AS lat, longitude::float8 AS lon, retired_at
           FROM core.source_site WHERE external_id LIKE $1 ORDER BY 1`,
        [`${p}-%`],
      );
      expect(r.rows).toEqual([
        { external_id: `${p}-1`, name: 'Pune WTP', site_type_id: '12', site_type_name: 'Water Treatment Plant', lat: null, lon: null, retired_at: null },
        { external_id: `${p}-2`, name: 'Chakan Plant 2', site_type_id: '7', site_type_name: 'Plant', lat: null, lon: null, retired_at: null },
        { external_id: `${p}-3`, name: null, site_type_id: null, site_type_name: null, lat: null, lon: null, retired_at: null },
      ]);
    });

    it.each(['nexus_worker', 'entra'])('%s: an upsert can never rewrite identity, first sighting or bookkeeping (42501)', async (who) => {
      const id = `qa-id-${randomBytes(3).toString('hex')}`;
      await asWorker(who, async (c) => {
        await c.query(
          `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())`,
          [id],
        );
        for (const set of [
          "external_id = 'other'",
          "source_system = 'datoms'",
          "first_seen_at = now() - interval '1 year'",
          'id = gen_random_uuid()',
          'created_at = now()',
          'updated_at = now()',
        ]) {
          expect(
            await sqlState(
              c.query(
                `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())
                 ON CONFLICT (source_system, external_id) DO UPDATE SET ${set}`,
                [id],
              ),
            ),
            set,
          ).toBe('42501');
        }
        // DO NOTHING is fine, and so is the named constraint.
        await c.query(
          `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())
           ON CONFLICT DO NOTHING`,
          [id],
        );
        await c.query(
          `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())
           ON CONFLICT ON CONSTRAINT source_site_source_external_uq DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
          [id],
        );
        // Without ON CONFLICT a second row is a unique violation; an unknown source system a foreign key violation.
        expect(
          await sqlState(
            c.query(`INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())`, [id]),
          ),
        ).toBe('23505');
        expect(
          await sqlState(
            c.query(`INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('nosuch', 'x', now(), now())`),
          ),
        ).toBe('23503');
        // Half a position, by insert or by update (23514).
        expect(await sqlState(c.query(`UPDATE core.source_site SET latitude = 25 WHERE external_id = $1`, [id]))).toBe('23514');
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.source_site (source_system, external_id, longitude, first_seen_at, last_seen_at) VALUES ('datoms', $1, 55, now(), now())`,
              [`${id}-h`],
            ),
          ),
        ).toBe('23514');
        expect(await sqlState(c.query(`DELETE FROM core.source_site WHERE external_id = $1`, [id]))).toBe('42501');
      });
      const r = await admin.query(`SELECT count(*)::int AS n FROM core.source_site WHERE external_id = $1`, [id]);
      expect(r.rows[0].n).toBe(1);
    });

    it.each(['nexus_api', 'entra'])('%s: reads sites but cannot upsert, update or delete one (42501)', async (a) => {
      const id = `qa-api-${randomBytes(3).toString('hex')}`;
      await admin.query(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at) VALUES ('datoms', $1, 'Read me', now(), now())`,
        [id],
      );
      await asApi(a, async (c) => {
        const r = await c.query(`SELECT name FROM core.source_site WHERE external_id = $1`, [id]);
        expect(r.rows).toEqual([{ name: 'Read me' }]);
        expect(
          await sqlState(
            c.query(
              `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', $1, now(), now())
               ON CONFLICT DO NOTHING`,
              [id],
            ),
          ),
        ).toBe('42501');
        // retired_at is the API's since migration 0023 (source-site-admin-retire.test.ts).
        expect(await sqlState(c.query(`UPDATE core.source_site SET last_seen_at = now() WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`DELETE FROM core.source_site WHERE external_id = $1`, [id]))).toBe('42501');
        expect(await sqlState(c.query(`TRUNCATE core.source_site`))).toBe('42501');
      });
    });

    it('takes a full page of 1,000 sites in one batched upsert as the worker', async () => {
      const p = `qa-k-${randomBytes(3).toString('hex')}`;
      const rows = Array.from({ length: 1000 }, (_, i) => [`${p}-${i}`, `Site ${i}`, String(i % 13), `Type ${i % 13}`, 24 + (i % 100) / 100, 54 + (i % 100) / 100] as [
        string,
        string,
        string,
        string,
        number,
        number,
      ]);
      await asWorker('nexus_worker', async (c) => {
        expect(await upsert(c, rows)).toBe(1000);
        expect(await upsert(c, rows)).toBe(0);
      });
    });
  });

  it('backfill on the seeded database with projects the pre-0020 worker made; down / up twice', async () => {
    const fresh = await createTestDatabase({ seed: true });
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const owners = async (): Promise<Map<string, [string, string]>> =>
      new Map(
        (await c.query<{ id: string; l: string; t: string }>(`SELECT id, location_origin AS l, type_origin AS t FROM core.project`)).rows.map(
          (r) => [r.id, [r.l, r.t]],
        ),
      );
    /** The S3-02 worker create before 0020: INSERT (name) only, and the created link, in one transaction. */
    const oldWorkerCreate = async (name: string): Promise<string> => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL ROLE nexus_worker');
        const id = (await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [name])).rows[0]!.id;
        await c.query(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
           VALUES ($1, 'datoms', $2, 'created', true)`,
          [id, `bf-${randomBytes(4).toString('hex')}`],
        );
        await c.query('COMMIT');
        return id;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    };
    try {
      await c.connect();
      const sample = (await c.query<{ id: string }>(`SELECT id FROM core.project WHERE name LIKE 'Sample project %' ORDER BY name`)).rows.map(
        (r) => r.id,
      );
      expect(sample).toHaveLength(10);

      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0020.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0020);

      const workerNameOnly = await oldWorkerCreate('Worker made, name only');
      const workerHalf = await oldWorkerCreate('Worker made, admin set half a position');
      await c.query(`UPDATE core.project SET latitude = 25.1 WHERE id = $1`, [workerHalf]);
      const workerTyped = await oldWorkerCreate('Worker made, admin set the type');
      await c.query(`UPDATE core.project SET project_type = 'Admin type' WHERE id = $1`, [workerTyped]);
      const workerUnlinked = await oldWorkerCreate('Worker made, created link unlinked');
      await c.query(
        `UPDATE core.project_source SET unlinked_at = now(), feeds_fields = false, unlink_reason = 'wrong' WHERE project_id = $1`,
        [workerUnlinked],
      );
      const workerRetiredLink = await oldWorkerCreate('Worker made, created link retired');
      await c.query(`UPDATE core.project_source SET retired_at = now() WHERE project_id = $1`, [workerRetiredLink]);
      const apiMade = (
        await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ('Admin made, no position') RETURNING id`)
      ).rows[0]!.id;
      // Pre-0020 the worker could add a created link to a project in a later transaction (no guard then): the
      // backfill does not treat it as the project's own created link (linked_at <> created_at), so it stays admin.
      const lateLink = (
        await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ('Admin made, later created link') RETURNING id`)
      ).rows[0]!.id;
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE nexus_worker');
      await c.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
         VALUES ($1, 'datoms', $2, 'created', true)`,
        [lateLink, `bf-${randomBytes(4).toString('hex')}`],
      );
      await c.query('COMMIT');

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0020);

      const o = await owners();
      // Seeded projects: sample 01-09 have a created 'sample' link but an admin-entered position and type; 10 has none.
      for (const id of sample) expect(o.get(id), id).toEqual(['admin', 'admin']);
      expect(o.get(workerNameOnly)).toEqual(['source', 'source']);
      expect(o.get(workerHalf)).toEqual(['admin', 'source']);
      expect(o.get(workerTyped)).toEqual(['source', 'admin']);
      expect(o.get(workerUnlinked)).toEqual(['admin', 'admin']);
      expect(o.get(workerRetiredLink)).toEqual(['source', 'source']);
      expect(o.get(apiMade)).toEqual(['admin', 'admin']);
      expect(o.get(lateLink)).toEqual(['admin', 'admin']);

      // The dev seeds still run (as nexus_migrator, through both triggers) and stay idempotent on the migrated database.
      await c.query(`UPDATE public.nexus_environment SET environment = 'dev'`);
      try {
        const s = await seed({ url: fresh.adminUrl, appEnv: 'dev' });
        expect(s.ran).toContain('dev-sample-projects.sql');
      } finally {
        await c.query(`UPDATE public.nexus_environment SET environment = 'local'`);
      }
      expect(await owners()).toEqual(o);

      // After the backfill the worker feeds only what it owns, and retires only its own project.
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL ROLE nexus_worker');
        await c.query(`UPDATE core.project SET latitude = 24.2, longitude = 54.3, project_type = 'Fed' WHERE id = $1`, [workerNameOnly]);
        await c.query(`UPDATE core.project SET project_type = 'Fed' WHERE id = $1`, [workerHalf]);
        await c.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [workerRetiredLink]);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
      for (const [id, set] of [
        [sample[0]!, 'latitude = 1, longitude = 1'],
        [sample[0]!, `project_type = 'x'`],
        [sample[9]!, 'latitude = 1, longitude = 1'],
        [workerHalf, 'latitude = 25.2, longitude = 55.2'],
        [workerTyped, `project_type = 'x'`],
        [workerUnlinked, 'latitude = 1, longitude = 1'],
        [apiMade, 'latitude = 1, longitude = 1'],
        [sample[0]!, 'retired_at = now()'],
        [sample[9]!, 'retired_at = now()'],
        [apiMade, 'retired_at = now()'],
      ] as const) {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE nexus_worker');
        expect(await sqlState(c.query(`UPDATE core.project SET ${set} WHERE id = $1`, [id])), `${id} ${set}`).toBe('42501');
        await c.query('ROLLBACK');
      }

      // Down and up again: the owners and site records are lossy by design (the header says so), the grants come back.
      await c.query(
        `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at) VALUES ('datoms', 'gone-on-down', now(), now())`,
      );
      await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0020.length, confirmDatabase: fresh.name });
      const mid = await c.query(
        `SELECT has_column_privilege('nexus_worker', 'core.project', 'latitude', 'UPDATE') AS upd,
                has_column_privilege('nexus_worker', 'core.project', 'project_type', 'INSERT') AS ins,
                to_regclass('core.source_site') AS t`,
      );
      expect(mid.rows[0]).toEqual({ upd: false, ins: false, t: null });
      await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      const again = await owners();
      // workerNameOnly now has a fed position and type, so the second backfill makes it admin-owned (lossy owners).
      expect(again.get(workerNameOnly)).toEqual(['admin', 'admin']);
      const g = await c.query(
        `SELECT has_table_privilege('nexus_worker', 'core.source_site', 'DELETE') AS wdel,
                has_table_privilege('nexus_api', 'core.source_site', 'INSERT') AS ains,
                has_table_privilege('nexus_api', 'core.source_site', 'SELECT') AS asel,
                has_column_privilege('nexus_worker', 'core.project', 'name', 'UPDATE') AS wname,
                (SELECT count(*)::int FROM core.source_site) AS sites`,
      );
      expect(g.rows[0]).toEqual({ wdel: false, ains: false, asel: true, wname: false, sites: 0 });
      // A second `up` with nothing to apply changes nothing.
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual([]);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
