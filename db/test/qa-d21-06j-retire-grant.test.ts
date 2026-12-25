import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * QA of D21-06j: direct SQL as the API. Every way to use UPDATE (retired_at) of migration 0023 for anything but "set it once,
 * now, on a record and then on its link in force". Both as the role itself and as a login that is a member of it (Azure).
 */
const OLD = '2020-01-01T00:00:00Z';

describe.skipIf(testDatabaseAdminUrl === undefined)('QA D21-06j: the grant and the trigger of 0023', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let site = '';
  const member = `nexus_test_qa06j_${randomBytes(4).toString('hex')}`;

  const connect = async <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(db.adminUrl);
    if (who === 'member') {
      url.username = member;
      url.password = '';
    }
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      if (who !== 'member') await c.query(`SET ROLE "${who}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  const code = (c: pg.Client, sql: string): Promise<string> =>
    c.query(sql).then(
      (r) => `ok ${r.rowCount}`,
      (e: { code?: string }) => e.code ?? 'no code',
    );
  const snapshot = async (id = site) =>
    (
      await admin.query(
        `SELECT (SELECT to_jsonb(s) - 'updated_at' FROM core.source_site s WHERE external_id = $1) AS record,
                (SELECT jsonb_agg(to_jsonb(l) - 'updated_at' ORDER BY l.id) FROM core.project_source l WHERE external_id = $1) AS links`,
        [id],
      )
    ).rows[0] as unknown;
  const newSite = async (): Promise<string> => {
    const id = `qa-${randomBytes(4).toString('hex')}`;
    await admin.query(
      `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at) VALUES ('datoms', $1, 'S', now(), now())`,
      [id],
    );
    await admin.query(
      `WITH p AS (INSERT INTO core.project (name) VALUES ($1) RETURNING id)
       INSERT INTO core.project_source (project_id, source_system, external_id, link_method) SELECT id, 'datoms', $1, 'auto_name' FROM p`,
      [id],
    );
    return id;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${member}" LOGIN IN ROLE nexus_api`);
    await admin.query(
      `INSERT INTO access.app_user (entra_oid, tenant_id, email, display_name)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'qa-06j@example.test', 'QA 06j')`,
    );
  }, 120_000);
  afterAll(async () => {
    await admin?.query(`DROP ROLE IF EXISTS "${member}"`);
    await admin?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    site = await newSite();
  });

  describe.each(['nexus_api', 'member'])('as %s', (who) => {
    it('a live site: nothing but retiring the record works, and nothing else changes', async () => {
      const before = await snapshot();
      const w = `WHERE external_id = '${site}'`;
      const refused: [string, string][] = [
        ['another column of the record', `UPDATE core.source_site SET name = 'x' ${w}`],
        ['last_seen_at', `UPDATE core.source_site SET last_seen_at = now() ${w}`],
        ['another column with it', `UPDATE core.source_site SET retired_at = now(), name = 'x' ${w}`],
        ['the id of the record', `UPDATE core.source_site SET external_id = 'x' ${w}`],
        [
          'an upsert',
          `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at)
           VALUES ('datoms', '${site}', now(), now()) ON CONFLICT (source_system, external_id) DO UPDATE SET retired_at = now()`,
        ],
        ['a delete', `DELETE FROM core.source_site ${w}`],
        ['a truncate', `TRUNCATE core.source_site CASCADE`],
        ['the link of a live record', `UPDATE core.project_source SET retired_at = now() ${w}`],
        [
          'the link in an upsert',
          `INSERT INTO core.project_source (project_id, source_system, external_id, linked_by)
           SELECT project_id, source_system, external_id, (SELECT id FROM access.app_user LIMIT 1) FROM core.project_source ${w}
           ON CONFLICT (source_system, external_id) WHERE unlinked_at IS NULL DO UPDATE SET retired_at = now()`,
        ],
        [
          'the link in a merge',
          `MERGE INTO core.project_source t USING (SELECT '${site}' AS e) s ON t.external_id = s.e
           WHEN MATCHED THEN UPDATE SET retired_at = now()`,
        ],
        ['the link while it is unlinked', `UPDATE core.project_source SET retired_at = now(), unlinked_at = now() ${w}`],
        [
          'a new link that is retired',
          `INSERT INTO core.project_source (project_id, source_system, external_id, retired_at)
           SELECT project_id, source_system, external_id || 'x', now() FROM core.project_source ${w}`,
        ],
        ['the trigger off (record)', `ALTER TABLE core.source_site DISABLE TRIGGER source_site_api_retire`],
        ['the trigger off (link)', `ALTER TABLE core.project_source DISABLE TRIGGER ALL`],
        ['the function away', `DROP FUNCTION core.api_site_retire_guard() CASCADE`],
        // The session of "nexus_api" belongs to the administrator (SET ROLE), who has these rights; the Azure login has not.
        ...(who === 'member'
          ? ([
              ['triggers off for the session', `SET session_replication_role = replica`],
              ['the worker role', `SET ROLE nexus_worker`],
            ] as [string, string][])
          : []),
      ];
      await connect(who, async (c) => {
        for (const [what, sql] of refused) expect(await code(c, sql), what).toBe('42501');
        // Without the grant option this grants nothing (PostgreSQL warns or refuses).
        await code(c, `GRANT UPDATE (retired_at) ON core.source_site TO PUBLIC`);
      });
      expect(await snapshot()).toEqual(before);
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM pg_attribute, aclexplode(attacl) AS a
          WHERE attrelid = 'core.source_site'::regclass AND a.grantee = 0`,
      );
      expect(rows).toEqual([{ n: 0 }]);
    });

    it('whatever value it sends, now() is stored; functions of its own with the same names change nothing', async () => {
      for (const value of [`'infinity'`, `'-infinity'`, `'${OLD}'`, `pg_catalog.now() + interval '9 years'`]) {
        const id = await newSite();
        await connect(who, async (c) => {
          await c.query(`CREATE FUNCTION pg_temp.now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '${OLD}'::timestamptz $$`);
          await c.query(
            `CREATE FUNCTION pg_temp.pg_has_role(name, text, text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$`,
          );
          await c.query(`SET search_path = pg_temp, pg_catalog`);
          await c.query(`UPDATE core.source_site SET retired_at = ${value} WHERE external_id = $1`, [id]);
          await c.query(`UPDATE core.project_source SET retired_at = ${value} WHERE external_id = $1`, [id]);
        });
        const { rows } = await admin.query<{ ok: boolean }>(
          `SELECT s.retired_at BETWEEN now() - interval '1 minute' AND now()
              AND l.retired_at BETWEEN now() - interval '1 minute' AND now() AS ok
             FROM core.source_site s JOIN core.project_source l USING (external_id) WHERE s.external_id = $1`,
          [id],
        );
        expect(rows, value).toEqual([{ ok: true }]);
      }
    });

    it('a retired site stays retired: not cleared, moved, or brought back through the link', async () => {
      for (const table of ['core.source_site', 'core.project_source']) {
        await admin.query(`UPDATE ${table} SET retired_at = $2 WHERE external_id = $1`, [site, OLD]);
      }
      const before = await snapshot();
      const w = `WHERE external_id = '${site}'`;
      await connect(who, async (c) => {
        for (const table of ['core.source_site', 'core.project_source']) {
          for (const value of ['NULL', 'now()', 'DEFAULT', `'infinity'`]) {
            expect(await code(c, `UPDATE ${table} SET retired_at = ${value} ${w}`), `${table} ${value}`).toBe('42501');
          }
          expect(await code(c, `UPDATE ${table} SET retired_at = retired_at ${w}`)).toBe('ok 1'); // no change
        }
        expect(await code(c, `UPDATE core.project_source SET retired_at = NULL, unlinked_at = now() ${w}`)).toBe('42501');
      });
      expect(await snapshot()).toEqual(before);
    });

    it('one refused row undoes the whole statement, also in a data-modifying WITH', async () => {
      const gone = await newSite();
      await admin.query(`UPDATE core.source_site SET retired_at = $2 WHERE external_id = $1`, [gone, OLD]);
      const before = await snapshot();
      await connect(who, async (c) => {
        expect(
          await code(c, `UPDATE core.source_site SET retired_at = now() WHERE external_id IN ('${site}', '${gone}')`),
        ).toBe('42501');
        expect(
          await code(
            c,
            `WITH a AS (UPDATE core.source_site SET retired_at = now() WHERE external_id = '${site}' RETURNING 1)
             UPDATE core.source_site SET retired_at = NULL WHERE external_id = '${gone}'`,
          ),
        ).toBe('42501');
      });
      expect(await snapshot()).toEqual(before);
    });

    it('an unlinked link, and the link of another source with the same id, stay out of reach', async () => {
      await admin.query(`INSERT INTO core.source_system (code, name) VALUES ('qa', 'QA') ON CONFLICT DO NOTHING`);
      await admin.query(
        `WITH p AS (INSERT INTO core.project (name) VALUES ($1::text || ' qa') RETURNING id)
         INSERT INTO core.project_source (project_id, source_system, external_id, link_method) SELECT id, 'qa', $1, 'auto_name' FROM p`,
        [site],
      );
      const link = (set: string, system: string) =>
        `UPDATE core.project_source SET ${set} WHERE external_id = '${site}' AND source_system = '${system}'`;
      await connect(who, async (c) => {
        expect(await code(c, `UPDATE core.source_site SET retired_at = now() WHERE external_id = '${site}'`)).toBe('ok 1');
        expect(await code(c, link('retired_at = now()', 'qa'))).toBe('42501');
        expect(await code(c, link('unlinked_at = now()', 'datoms'))).toBe('ok 1');
        expect(await code(c, link('retired_at = now()', 'datoms'))).toBe('42501');
        expect(await code(c, link('retired_at = now(), unlinked_at = NULL', 'datoms'))).toBe('42501');
      });
    });
  });

  it('the worker sets, moves and clears both as before; so does the owner of the tables', async () => {
    const { rows } = await admin.query<{ owner: string }>(
      `SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = 'core' AND tablename IN ('source_site', 'project_source')`,
    );
    for (const who of ['nexus_worker', rows[0]!.owner]) {
      await connect(who, async (c) => {
        for (const table of ['core.source_site', 'core.project_source']) {
          for (const value of [`'${OLD}'`, 'now()', 'NULL']) {
            const sql = `UPDATE ${table} SET retired_at = ${value} WHERE external_id = '${site}'`;
            expect(await code(c, sql), `${table} ${value}`).toBe('ok 1');
          }
        }
      });
    }
  });

  it('0023 down and up again, twice, on a database with data: no row changes, and the guard works again', async () => {
    const fresh = await createTestDatabase({ seed: true });
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    try {
      await c.query(
        `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at, retired_at)
         SELECT 'datoms', 'm-' || n, now(), now(), CASE WHEN n % 2 = 0 THEN now() END FROM generate_series(1, 20) n`,
      );
      const data = async () =>
        (
          await c.query(
            `SELECT (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM core.source_site s) AS sites,
                    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM core.project_source l) AS links`,
          )
        ).rows[0] as unknown;
      const before = await data();
      const asApi = async (sql: string) => {
        await c.query('SET ROLE nexus_api');
        const got = await code(c, sql);
        await c.query('RESET ROLE');
        return got;
      };
      const clear = `UPDATE core.source_site SET retired_at = NULL WHERE external_id = 'm-2'`;
      const set = `UPDATE core.source_site SET retired_at = now() WHERE external_id = 'm-1'`;
      const { rows } = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.pgmigrations WHERE name >= '0023'`);
      for (let round = 0; round < 2; round++) {
        await migrate({ url: fresh.adminUrl, direction: 'down', count: rows[0]!.n, confirmDatabase: fresh.name });
        expect(await asApi(set)).toBe('42501'); // no grant
        expect(await data()).toEqual(before);
        await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
        expect(await data()).toEqual(before);
        expect(await asApi(clear)).toBe('42501'); // the trigger
      }
      expect(await asApi(set)).toBe('ok 1');
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 180_000);
});
