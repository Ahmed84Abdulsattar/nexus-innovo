import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { eventPageSchema, unreadCountSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * N-04 (docs/02): the event endpoints answer in under 300 ms (p95) on 1,000,000 events (D21-04a, D21-04b acceptance;
 * docs/sprints/D21-events.md section 7 item 7): 100 projects x 50 assets, events over 180 days, one in ten a site
 * event (every asset keeps nine in ten of its events), every asset with a project period. The project manager's group
 * gets 20 of the projects. Parallel query is off in these reads (events.repository.ts withoutParallelQuery).
 */
const P95_LIMIT_MS = 300;
const EVENTS = 1_000_000;
const PROJECTS = 100;
const ASSETS_PER_PROJECT = 50;
const RUNS = 40;
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(`event APIs on ${EVENTS} events`, () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let t: DbApp;
  let projects: string[] = [];
  let assets: string[] = [];
  const report: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(
      `SELECT core.create_range_partitions('events.event', 'month', current_date - 190, 8)`,
    );
    await admin.query(
      `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 190, 8)`,
    );
    projects = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.project (name, code, state, state_origin)
         SELECT 'Perf project ' || lpad(g::text, 3, '0'), 'PF-' || lpad(g::text, 3, '0'), 'active', 'admin'
           FROM generate_series(1, $1::int) g RETURNING id`,
        [PROJECTS],
      )
    ).rows.map((r) => r.id);
    // Created 400 days ago: each asset's first period covers all of its events.
    await admin.query(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       SELECT p.id, 'physical', 'Perf ' || p.code || '-' || n, 'datoms', 'pf-' || p.code || '-' || n, 'DG Set', '18',
              now() - interval '400 days', now() - interval '400 days'
         FROM core.project p CROSS JOIN generate_series(1, $1::int) n
        WHERE p.code LIKE 'PF-%'`,
      [ASSETS_PER_PROJECT],
    );
    assets = (
      await admin.query<{ id: string }>(
        `SELECT a.id FROM core.asset a JOIN core.project p ON p.id = a.project_id
          WHERE p.code LIKE 'PF-%' ORDER BY p.code, a.external_id`,
      )
    ).rows.map((r) => r.id);
    await admin.query(
      `CREATE TEMP TABLE alist AS
         SELECT (row_number() OVER (ORDER BY a.external_id) - 1)::int AS n, a.id, a.project_id
           FROM core.asset a JOIN core.project p ON p.id = a.project_id WHERE p.code LIKE 'PF-%'`,
    );
    const started = performance.now();
    await admin.query(
      `INSERT INTO events.event (occurred_at, source_system, external_id, project_id, asset_id, category, source_state,
                                 title, message, payload)
       SELECT now() - random() * interval '180 days', 'datoms', 'pf-e' || g,
              CASE WHEN (g / $2::int) % 10 = 0 THEN a.project_id END,
              CASE WHEN (g / $2::int) % 10 = 0 THEN NULL ELSE a.id END,
              (ARRAY['activity','fault','maintenance','violation'])[1 + g % 4],
              (ARRAY['violation','revocation'])[1 + g % 2],
              'Rule ' || (g % 20), 'Event message ' || (g % 50),
              jsonb_build_object('entityType', CASE WHEN (g / $2::int) % 10 = 0 THEN 'site' ELSE 'asset' END,
                                 'ruleName', 'Rule ' || (g % 20),
                                 'ruleParams', CASE WHEN g % 4 = 3 THEN
                                   jsonb_build_array(jsonb_build_object('param', 'temp', 'value', 4.8, 'operator', 'gt',
                                                                        'threshold', 4, 'unit', '°C'))
                                   ELSE '[]'::jsonb END)
         FROM generate_series(1, $1::int) g
         JOIN alist a ON a.n = g % $2::int`,
      [EVENTS, PROJECTS * ASSETS_PER_PROJECT],
    );
    report.push(
      `seeded ${EVENTS} events in ${((performance.now() - started) / 1000).toFixed(1)} s`,
    );
    await admin.query(
      `INSERT INTO access.project_access (project_id, entra_group_id)
       SELECT id, $1 FROM core.project WHERE code LIKE 'PF-%' ORDER BY code LIMIT 20`,
      [PM_GROUP],
    );
    for (const table of [
      'events.event',
      'core.asset',
      'core.asset_project_period',
      'core.project',
    ]) {
      await admin.query(`ANALYZE ${table}`);
    }
    t = await createDbApp(db.adminUrl);
  }, 900_000);
  afterAll(async () => {
    console.info(report.join('\n'));
    await t?.app.close();
    await admin?.end();
    await db?.drop();
  });

  async function measure(
    name: string,
    user: string,
    url: (i: number) => string,
    check: (body: string) => void,
  ): Promise<void> {
    const get = (u: string) => t.get(u, user);
    for (let i = 0; i < 5; i++) await get(url(i)); // warm-up
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const start = performance.now();
      const res = await get(url(i));
      times.push(performance.now() - start);
      expect(res.statusCode, res.body).toBe(200);
      if (i === 0) check(res.body);
    }
    const v = p95(times);
    report.push(`${name}: p95 ${v.toFixed(1)} ms over ${RUNS} runs`);
    expect(v).toBeLessThan(P95_LIMIT_MS);
  }

  const full = (body: string) => {
    expect(eventPageSchema.parse(JSON.parse(body)).items.length).toBeGreaterThan(0);
  };

  it('latest 50 for a project (period join, project manager)', async () => {
    await measure(
      'GET /events?projectId (pm)',
      'project_manager',
      (i) => `/v1/events?projectId=${projects[i % 20]}`,
      full,
    );
  }, 120_000);

  it('latest 50 for a leadership user (all projects)', async () => {
    await measure('GET /events (leadership)', 'leadership', () => '/v1/events', full);
  }, 120_000);

  it('latest 50 for a leadership user over 92 days, and the next page', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    const first = eventPageSchema.parse(
      (await t.get(`/v1/events?from=${from}&to=${to}`, 'leadership')).json(),
    );
    expect(first.nextCursor).not.toBeNull();
    await measure(
      'GET /events 92 days, page 2 (leadership)',
      'leadership',
      () => `/v1/events?from=${from}&to=${to}&cursor=${first.nextCursor}`,
      full,
    );
  }, 120_000);

  it('latest 50 for a project manager (20 projects) over 92 days', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    await measure(
      'GET /events 92 days (pm)',
      'project_manager',
      () => `/v1/events?from=${from}&to=${to}`,
      full,
    );
  }, 120_000);

  it('latest 10 of one asset (device card)', async () => {
    await measure(
      'GET /assets/{id}/events?limit=10 (pm)',
      'project_manager',
      (i) => `/v1/assets/${assets[(i * 7) % (20 * ASSETS_PER_PROJECT)]}/events?limit=10`,
      full,
    );
  }, 120_000);

  it('unread count, 20 projects, 30 days, nothing read (stops at the cap)', async () => {
    await measure(
      'GET /events/unread-count (pm, nothing read)',
      'project_manager',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({ count: 100, capped: true });
      },
    );
  }, 120_000);

  it('unread count, 20 projects, 30 days, every project marked read one by one', async () => {
    // Every project of the caller's scope (the 20 perf projects and the sample projects of the dev seed).
    const scope = (await t.get('/v1/projects?limit=500', 'project_manager'))
      .json<{ items: { id: string }[] }>()
      .items.map((p) => p.id);
    expect(scope.length).toBeGreaterThanOrEqual(20);
    for (const projectId of scope) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/events/read',
        headers: { authorization: `Bearer ${t.tokens['project_manager']}` },
        payload: { all: true, projectId },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    await measure(
      'GET /events/unread-count (pm, all read)',
      'project_manager',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({ count: 0, capped: false });
      },
    );
    await measure(
      'GET /events?unread=true (pm, all read)',
      'project_manager',
      () => '/v1/events?unread=true',
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items).toEqual([]);
      },
    );
  }, 240_000);

  it('unread count for leadership (100 projects, nothing read)', async () => {
    await measure(
      'GET /events/unread-count (leadership)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b)).capped).toBe(true);
      },
    );
  }, 120_000);

  // D21-04a security review L1: the two most expensive query shapes.
  it('leadership over 92 days with a category that matches nothing (reads the whole window)', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    await measure(
      'GET /events 92 days, category matches nothing (leadership)',
      'leadership',
      () => `/v1/events?from=${from}&to=${to}&category=no-such-category`,
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items).toEqual([]);
      },
    );
  }, 120_000);

  it('unread count for leadership (100 projects) when every bell event of 30 days was read one by one, no marker', async () => {
    const me = (await t.get('/v1/me', 'leadership')).json<{ id: string }>().id;
    const marked = await admin.query(
      `INSERT INTO events.event_read (user_id, event_id, occurred_at)
       SELECT $1::uuid, e.id, e.occurred_at FROM events.event e
        WHERE e.occurred_at > now() - interval '31 days'
          AND e.category IN (SELECT jsonb_array_elements_text(value) FROM core.setting
                              WHERE key = 'events.bell_categories')
       ON CONFLICT DO NOTHING`,
      [me],
    );
    report.push(`leadership: ${marked.rowCount} events read one by one, no marker`);
    await admin.query('ANALYZE events.event_read');
    expect(
      (await admin.query(`SELECT 1 FROM events.read_marker WHERE user_id = $1`, [me])).rowCount,
    ).toBe(0);
    await measure(
      'GET /events/unread-count (leadership, every bell event read one by one)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({ count: 0, capped: false });
      },
    );
  }, 240_000);
});
