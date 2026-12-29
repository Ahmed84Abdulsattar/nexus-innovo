import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { zoneListSchema, type Zone } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';
import {
  addBuilding,
  addLevel,
  addProject,
  addZone,
  setSiteLayoutFlag,
  siteLayoutStatements,
} from './helpers/site-layout-fixture.js';

/**
 * P2-31 (trimmed by ADR 0026 to the read route): GET /v1/projects/{projectId}/zones on PostgreSQL. What is listed,
 * the `levelId` and `scope` filters, the boundary as stored, 404 for everything a caller may not see, the ETag
 * with its 304, and that no route writes a zone.
 */
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
const SQUARE = {
  type: 'Polygon',
  coordinates: [
    [
      [55.2624, 25.0453],
      [55.2625, 25.0453],
      [55.2625, 25.0454],
      [55.2624, 25.0454],
      [55.2624, 25.0453],
    ],
  ],
};

describe.skipIf(testDatabaseAdminUrl === undefined)('zones read on PostgreSQL (P2-31)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let t: DbApp;
  let A: string;
  let B: string;
  let RETIRED: string;
  type Key =
    | 'building'
    | 'l0'
    | 'l1'
    | 'goneLevel'
    | 'goneBuildingLevel'
    | 'plant'
    | 'plantL1'
    | 'store'
    | 'laydown'
    | 'gate'
    | 'retired'
    | 'onGoneLevel'
    | 'inGoneBuilding'
    | 'bLevel'
    | 'bZone';
  const id = {} as Record<Key, string>;

  const url = (project: string, query = ''): string => `/v1/projects/${project}/zones${query}`;
  const zones = async (project: string, query = '', user = 'admin'): Promise<Zone[]> => {
    const res = await t.get(url(project, query), user);
    expect(res.statusCode, res.body).toBe(200);
    return zoneListSchema.parse(res.json()).items;
  };
  const names = (items: Zone[]): string[] => items.map((z) => z.name);

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
    await usePerProjectAccess(testDb.adminUrl);
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await setSiteLayoutFlag(admin, true);

    A = await addProject(admin, 'P2-31 project A');
    B = await addProject(admin, 'P2-31 project B');
    RETIRED = await addProject(admin, 'P2-31 retired project');
    await admin.query(
      `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)`,
      [A, PM_GROUP],
    );

    id.building = await addBuilding(admin, A, 'Alpha');
    id.l0 = await addLevel(admin, id.building, { name: 'L00', sortOrder: 1 });
    id.l1 = await addLevel(admin, id.building, { name: 'L01', sortOrder: 2 });
    id.goneLevel = await addLevel(admin, id.building, { name: 'Gone', sortOrder: 3 });
    const goneBuilding = await addBuilding(admin, A, 'Gone building');
    id.goneBuildingLevel = await addLevel(admin, goneBuilding, { name: 'L00', sortOrder: 1 });

    // Since migration 0034 the database refuses a boundary that is not a Polygon or MultiPolygon. The read still
    // answers such a row as "no outline" (the second line, Q539): the state after the migration's down. So this
    // test database drops the check to hold two such rows.
    await admin.query('ALTER TABLE core.zone DROP CONSTRAINT zone_boundary_chk');

    id.plant = await addZone(admin, A, {
      name: 'Plant room 01',
      kind: 'Rooms',
      levelId: id.l0,
      boundary: SQUARE,
    });
    // The same name on another level: stored as the model has it.
    id.plantL1 = await addZone(admin, A, { name: 'Plant room 01', kind: 'Rooms', levelId: id.l1 });
    id.store = await addZone(admin, A, { name: 'Store', levelId: id.l0, boundary: [1, 2] });
    id.laydown = await addZone(admin, A, { name: 'Laydown area', kind: 'Areas' });
    id.gate = await addZone(admin, A, {
      name: 'Gate',
      kind: 'x'.repeat(700),
      boundary: { type: 'Point', coordinates: [55.26, 25.04] },
    });
    id.retired = await addZone(admin, A, { name: 'Retired zone', levelId: id.l0 });
    await admin.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [id.retired]);
    id.onGoneLevel = await addZone(admin, A, { name: 'On a retired level', levelId: id.goneLevel });
    await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [id.goneLevel]);
    id.inGoneBuilding = await addZone(admin, A, {
      name: 'In a retired building',
      levelId: id.goneBuildingLevel,
    });
    await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [goneBuilding]);

    const bBuilding = await addBuilding(admin, B, 'B building');
    id.bLevel = await addLevel(admin, bBuilding, { name: 'B level', sortOrder: 1 });
    id.bZone = await addZone(admin, B, { name: 'B zone', levelId: id.bLevel, boundary: SQUARE });

    await addZone(admin, RETIRED, { name: 'Zone of a retired project' });
    await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [RETIRED]);

    t = await createDbApp(testDb.adminUrl, {
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '100000',
    });
  }, 180_000);

  afterAll(async () => {
    await t?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  it('lists the live zones by name, then id; not a retired zone, nor one on a retired level or building', async () => {
    const items = await zones(A);
    const plants = [id.plant, id.plantL1].sort();
    expect(items.map((z) => z.id)).toEqual([id.gate, id.laydown, ...plants, id.store]);
  });

  it('gives a zone its name, kind, level, building and boundary as stored', async () => {
    const byId = new Map((await zones(A)).map((z) => [z.id, z]));
    expect(byId.get(id.plant)).toEqual({
      id: id.plant,
      name: 'Plant room 01',
      kind: 'Rooms',
      levelId: id.l0,
      buildingId: id.building,
      boundary: SQUARE,
    });
    // A zone with no level has no building; nothing stored is null.
    expect(byId.get(id.laydown)).toEqual({
      id: id.laydown,
      name: 'Laydown area',
      kind: 'Areas',
      levelId: null,
      buildingId: null,
      boundary: null,
    });
    expect(byId.get(id.plantL1)).toMatchObject({ kind: 'Rooms', levelId: id.l1, boundary: null });
    expect(byId.get(id.store)?.kind).toBeNull();
  });

  it('answers a stored boundary that is not a Polygon or MultiPolygon as no outline, and clips a long kind', async () => {
    const byId = new Map((await zones(A)).map((z) => [z.id, z]));
    expect(byId.get(id.gate)?.boundary).toBeNull(); // a Point
    expect(byId.get(id.store)?.boundary).toBeNull(); // not an object
    expect(byId.get(id.gate)?.kind).toBe('x'.repeat(600));
  });

  it('filters by level and by scope', async () => {
    expect(names(await zones(A, `?levelId=${id.l0}`))).toEqual(['Plant room 01', 'Store']);
    expect(names(await zones(A, `?scope=level&levelId=${id.l1}`))).toEqual(['Plant room 01']);
    expect(names(await zones(A, `?levelId=${id.l0.toUpperCase()}`))).toEqual([
      'Plant room 01',
      'Store',
    ]);
    expect(names(await zones(A, '?scope=site'))).toEqual(['Gate', 'Laydown area']);
    expect(await zones(A, '?scope=all')).toEqual(await zones(A));
  });

  it('a level of another project, a retired one and an unknown one match no zone: an empty list', async () => {
    for (const level of [id.bLevel, id.goneLevel, id.goneBuildingLevel, NO_SUCH]) {
      expect(await zones(A, `?levelId=${level}`), level).toEqual([]);
    }
  });

  it('refuses a query the contract does not have: 422', async () => {
    for (const query of [
      '?scope=level',
      `?scope=site&levelId=${id.l0}`,
      '?scope=building',
      '?levelId=not-a-uuid',
      '?zoneId=1',
    ]) {
      const res = await t.get(url(A, query));
      expect(res.statusCode, query).toBe(422);
      // An error of a kept read is never kept, and has no tag.
      expect(res.headers['etag'], query).toBeUndefined();
      expect(res.headers['cache-control'], query).toBe('no-store');
    }
  });

  it('checks the query before the project and its flag, and after the scope: 422 with the flag off, 404 out of scope', async () => {
    // Out of scope: the guard answers first, whatever the query is.
    const outOfScope = await t.get(url(B, '?scope=building'), 'project_manager');
    expect(outOfScope.statusCode).toBe(404);
    // In scope with the module off: the query is checked before the handler looks at the project and the flag.
    await setSiteLayoutFlag(admin, false);
    try {
      const bad = await t.get(url(A, '?scope=building'), 'project_manager');
      expect(bad.statusCode).toBe(422);
      expect(bad.headers['cache-control']).toBe('no-store');
      expect((await t.get(url(A), 'project_manager')).statusCode).toBe(404);
    } finally {
      await setSiteLayoutFlag(admin, true);
    }
  });

  it('never shows a zone of another project', async () => {
    const text = (await t.get(url(A))).body;
    for (const key of ['bZone', 'bLevel', 'retired', 'onGoneLevel', 'inGoneBuilding'] as const) {
      expect(text, key).not.toContain(id[key]);
    }
    expect((await zones(B)).map((z) => z.id)).toEqual([id.bZone]);
  });

  describe('who may read, and what is hidden', () => {
    const problem = (res: { body: string }): unknown => {
      const body = JSON.parse(res.body) as Record<string, unknown>;
      delete body['correlationId'];
      return body;
    };

    it('needs a token; every role reads a project in its scope', async () => {
      expect((await t.app.inject({ method: 'GET', url: url(A) })).statusCode).toBe(401);
      for (const user of ['admin', 'leadership', 'project_manager']) {
        expect((await t.get(url(A), user)).statusCode, user).toBe(200);
      }
    });

    it('a project out of scope, an unknown one and a retired one look the same: 404', async () => {
      const unknown = await t.get(url(NO_SUCH), 'project_manager');
      expect(unknown.statusCode).toBe(404);
      for (const [name, project] of [
        ['out of scope', B],
        ['retired', RETIRED],
      ] as const) {
        const res = await t.get(url(project), 'project_manager');
        expect(res.statusCode, name).toBe(404);
        expect(problem(res), name).toEqual(problem(unknown));
        expect(res.headers['cache-control'], name).toBe('no-store');
        expect(res.headers['etag'], name).toBeUndefined();
      }
      expect((await t.get(url(A), 'viewer')).statusCode).toBe(404);
      expect((await t.get(url(RETIRED))).statusCode).toBe(404);
      // A level of a project the caller may not see, asked for through one it may: an empty list, as for any
      // level that is not of this project.
      expect(await zones(A, `?levelId=${id.bLevel}`, 'project_manager')).toEqual([]);
    });

    it('answers 404 while the feature flag project.bim is off', async () => {
      await setSiteLayoutFlag(admin, false);
      try {
        const off = await t.get(url(A));
        expect(off.statusCode).toBe(404);
        expect(problem(off)).toEqual(problem(await t.get(url(NO_SUCH))));
        // From the handler, as from the guard: not kept, no tag.
        expect(off.headers['cache-control']).toBe('no-store');
        expect(off.headers['etag']).toBeUndefined();
      } finally {
        await setSiteLayoutFlag(admin, true);
      }
      expect((await t.get(url(A))).statusCode).toBe(200);
    });

    it('names no person: a zone has exactly the six keys of the contract', async () => {
      for (const zone of (await t.get(url(A))).json<{ items: object[] }>().items) {
        expect(Object.keys(zone).sort()).toEqual([
          'boundary',
          'buildingId',
          'id',
          'kind',
          'levelId',
          'name',
        ]);
      }
    });
  });

  it('carries a strong ETag and private, no-cache; the same tag answers 304, per query', async () => {
    const first = await t.get(url(A));
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
    const send = (query: string, token = t.tokens['admin']) =>
      t.app.inject({
        method: 'GET',
        url: url(A, query),
        headers: { 'if-none-match': etag, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      });
    const again = await send('');
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
    expect(again.headers['etag']).toBe(etag);
    // HEAD is answered as GET, without the body.
    const head = await t.app.inject({
      method: 'HEAD',
      url: url(A),
      headers: { authorization: `Bearer ${t.tokens['admin']}` },
    });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
    expect(head.headers['etag']).toBe(etag);
    // Another filter is another answer: the tag of the whole list does not match it.
    expect((await send('?scope=site')).statusCode).toBe(200);
    // A matching tag never opens what the caller may not read.
    expect((await send('', '')).statusCode).toBe(401);
    expect((await send('', t.tokens['viewer'])).statusCode).toBe(404);
  });

  it('reads the zones in one statement, whatever their number', async () => {
    await zones(A); // warm up
    const query = vi.spyOn(pg.Client.prototype, 'query');
    try {
      expect((await t.get(url(A))).statusCode).toBe(200);
      expect(siteLayoutStatements(query.mock.calls)).toHaveLength(1);
    } finally {
      query.mockRestore();
    }
  });

  it('has no route that writes a zone', async () => {
    const headers = { authorization: `Bearer ${t.tokens['admin']}` };
    const before = await admin.query(`SELECT count(*)::int AS n FROM core.zone`);
    for (const [method, path] of [
      ['POST', url(A)],
      ['PUT', `${url(A)}/${id.plant}`],
      ['PATCH', `${url(A)}/${id.plant}`],
      ['DELETE', `${url(A)}/${id.plant}`],
      ['POST', `/v1/admin/projects/${A}/zones`],
    ] as const) {
      const res = await t.app.inject({ method, url: path, headers, payload: { name: 'New zone' } });
      expect(res.statusCode, `${method} ${path}`).toBe(404);
    }
    const after = await admin.query(`SELECT count(*)::int AS n FROM core.zone`);
    expect(after.rows).toEqual(before.rows);
  });
});
