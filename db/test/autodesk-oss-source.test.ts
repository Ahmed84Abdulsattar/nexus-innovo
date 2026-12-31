import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0041_autodesk_oss_source (P2-OSS, ADR 0027): the source `autodesk_oss` (enabled: the worker's
 * AUTODESK_OSS_BUCKETS is the gate, the flag the kill switch), and the four `translate_*` columns of
 * `bim.source_version` that only the worker writes. The down refuses while a row carries the source.
 *
 * The number is 0041 for now; if it changes at the merge, so does the name below.
 */

const FROM_0041 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0041_autodesk_oss_source')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

describe.skipIf(testDatabaseAdminUrl === undefined)('0041_autodesk_oss_source (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

  const one = async (c: pg.Client, sql: string, params: unknown[] = []): Promise<string> =>
    (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  /** A source project of the bucket source, a file and one version. */
  const ossVersion = async (c: pg.Client): Promise<{ project: string; version: string }> => {
    const project = await one(
      c,
      `INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name)
       VALUES ('autodesk_oss', $1, 'synthetic-bucket', 'JOB-1') RETURNING id`,
      [`synthetic-bucket/JOB-${tag()}`],
    );
    const item = await one(
      c,
      `INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, file_type)
       VALUES ($1, $2, 'file', 'M.rvt', 'JOB-1/M.rvt', 'rvt') RETURNING id`,
      [project, `urn:adsk.objects:os.object:synthetic-bucket/JOB-1/M-${tag()}.rvt`],
    );
    const version = await one(
      c,
      `INSERT INTO bim.source_version (source_item_id, external_id, version_no) VALUES ($1, $2, 1) RETURNING id`,
      [item, `v-${tag()}`],
    );
    return { project, version };
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  }, 120_000);

  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('adds the source, enabled, beside Forma', async () => {
    const rows = await admin.query(
      `SELECT code, name, enabled FROM core.source_system WHERE code LIKE 'autodesk%' ORDER BY code`,
    );
    expect(rows.rows).toEqual([
      { code: 'autodesk_forma', name: 'Autodesk Forma', enabled: true },
      { code: 'autodesk_oss', name: 'Autodesk Forge buckets', enabled: true },
    ]);
  });

  it('the worker writes the translate columns, with fixed words only; the API cannot', async () => {
    const { version } = await ossVersion(admin);
    const worker = new pg.Client({ connectionString: db.adminUrl });
    const api = new pg.Client({ connectionString: db.adminUrl });
    await worker.connect();
    await api.connect();
    try {
      await worker.query(`SET ROLE "nexus_worker"`);
      await api.query(`SET ROLE "nexus_api"`);
      const set = (c: pg.Client, assignments: string) =>
        sqlState(c.query(`UPDATE bim.source_version SET ${assignments} WHERE id = $1`, [version]));
      expect(
        await set(
          worker,
          `translate_requested_at = now(), translate_checked_at = now(), translate_result = 'ordered', translate_tries = 1`,
        ),
      ).toBeUndefined();
      for (const word of ['unconfirmed', 'refused', 'waiting', 'ready', 'failed']) {
        expect(await set(worker, `translate_result = '${word}'`), word).toBeUndefined();
      }
      expect(await set(worker, `translate_result = 'done'`)).toBe('23514');
      expect(await set(worker, `translate_result = 'requested'`)).toBe('23514');
      expect(await set(worker, `translate_tries = -1`)).toBe('23514');
      expect(await set(worker, `translate_tries = NULL`)).toBe('23502');
      expect(await set(worker, `translate_source_state = 'timeout'`)).toBeUndefined();
      expect(await set(worker, `translate_source_state = 'http_403'`)).toBeUndefined();
      expect(await set(worker, `translate_source_state = 'two words'`)).toBe('23514');
      expect(await set(worker, `translate_source_state = ''`)).toBe('23514');
      expect(await set(api, `translate_result = 'ready'`)).toBe('42501');
      // The worker still deletes nothing.
      expect(await sqlState(worker.query(`DELETE FROM bim.source_version WHERE id = $1`, [version]))).toBe('42501');
      // And the API reads the columns (it reads bim.source_version already).
      expect(
        (await api.query(`SELECT translate_result FROM bim.source_version WHERE id = $1`, [version])).rows,
      ).toHaveLength(1);
    } finally {
      await worker.end();
      await api.end();
    }
  });

  it('down refuses while a row carries the source and changes no row; with none, down and up run', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () =>
      migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0041.length, confirmDatabase: fresh.name });
    try {
      const { version } = await ossVersion(c);
      await c.query(`UPDATE bim.source_version SET translate_result = 'ready' WHERE id = $1`, [version]);
      await expect(down()).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/autodesk_oss_source down: 1 row\(s\)/),
      });
      expect(
        (await c.query(`SELECT translate_result FROM bim.source_version WHERE id = $1`, [version])).rows,
      ).toEqual([{ translate_result: 'ready' }]);

      // A fresh database with no row of the source: the down runs, the source and the columns go; the up again.
      const empty = await createTestDatabase();
      try {
        const downEmpty = () =>
          migrate({ url: empty.adminUrl, direction: 'down', count: FROM_0041.length, confirmDatabase: empty.name });
        const upEmpty = () => migrate({ url: empty.adminUrl, direction: 'up', appEnv: 'local' });
        const e = new pg.Client({ connectionString: empty.adminUrl });
        await e.connect();
        try {
          // A cursor row of the source (a saved budget) also stops the down, with the same friendly refusal.
          await e.query(
            `INSERT INTO integration.cursor (source_system, job, value) VALUES ('autodesk_oss', 'bim-source-sync-oss', '{}')`,
          );
          await expect(downEmpty()).rejects.toMatchObject({ code: '55000' });
          await e.query(`DELETE FROM integration.cursor WHERE source_system = 'autodesk_oss'`);
          expect((await downEmpty()).applied).toEqual(FROM_0041);
          expect((await e.query(`SELECT 1 FROM core.source_system WHERE code = 'autodesk_oss'`)).rows).toEqual([]);
          expect(
            (
              await e.query(
                `SELECT column_name FROM information_schema.columns
                  WHERE table_schema = 'bim' AND table_name = 'source_version' AND column_name LIKE 'translate%'`,
              )
            ).rows,
          ).toEqual([]);
          expect((await upEmpty()).applied).toEqual(FROM_0041);
          expect(
            (await e.query(`SELECT enabled FROM core.source_system WHERE code = 'autodesk_oss'`)).rows,
          ).toEqual([{ enabled: true }]);
        } finally {
          await e.end();
        }
      } finally {
        await empty.drop();
      }
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 300_000);
});
