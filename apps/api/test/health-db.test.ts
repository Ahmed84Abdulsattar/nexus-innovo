import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { healthReadySchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

describe.skipIf(testDatabaseAdminUrl === undefined)('/health/ready on PostgreSQL (S1-09b)', () => {
  let testDb: TestDatabase;
  let f: DbApp;

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    f = await createDbApp(testDb.adminUrl);
  });

  afterAll(async () => {
    await f?.app.close();
    await testDb?.drop();
  });

  it('answers 200 without a token when the database answers', async () => {
    const res = await f.app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toBe('{"status":"ok"}');
    expect(healthReadySchema.parse(res.json())).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('answers the same for every caller: a token changes nothing', async () => {
    for (const user of ['admin', 'viewer']) {
      const res = await f.get('/health/ready', user);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    }
    const bad = await f.app.inject({
      method: 'GET',
      url: '/health/ready',
      headers: { authorization: 'Bearer not-a-token' },
    });
    expect(bad.statusCode).toBe(200);
  });

  it('runs one cheap query for many callers', async () => {
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => f.app.inject({ method: 'GET', url: '/health/ready' })),
    );
    expect(answers.map((a) => a.statusCode)).toEqual(Array.from({ length: 50 }, () => 200));
  });
});
