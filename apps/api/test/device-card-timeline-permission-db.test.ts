import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { deviceCardSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

const P1 = '00000000-0000-4000-8000-00000000e001';

/** Q68, interim: without telemetry.history the timeline of today only. */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'S6-02 timeline permission (Q68 interim)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    let asset: string;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      // The viewer (asset.read, no telemetry.history) sees P1.
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, '00000000-0000-4000-8000-00000000a005')`,
        [P1],
      );
      asset = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, name, source_system, external_id)
           VALUES ($1, 'A', 'sample', 'x-1') RETURNING id`,
          [P1],
        )
      ).rows[0]?.id as string;
      api = await createDbApp(testDb.adminUrl);
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it('a viewer gets today with no date and with today as the date', async () => {
      for (const q of ['', `?date=${today}`]) {
        const res = await api.get(`/v1/assets/${asset}${q}`, 'viewer');
        expect(res.statusCode, q).toBe(200);
        expect(deviceCardSchema.parse(res.json()).timeline.date).toBe(today);
      }
    });

    it('a viewer gets 403 for any other day, past or future', async () => {
      for (const d of ['2026-03-10', '2099-01-01']) {
        const res = await api.get(`/v1/assets/${asset}?date=${d}`, 'viewer');
        expect(res.statusCode, d).toBe(403);
        expect(res.headers['content-type']).toMatch(/problem\+json/);
      }
    });

    it('a project manager (telemetry.history) gets a past day', async () => {
      expect(
        (await api.get(`/v1/assets/${asset}?date=2026-03-10`, 'project_manager')).statusCode,
      ).toBe(200);
    });

    it('a malformed date is still 422 for the viewer', async () => {
      expect((await api.get(`/v1/assets/${asset}?date=abc`, 'viewer')).statusCode).toBe(422);
    });
  },
);
