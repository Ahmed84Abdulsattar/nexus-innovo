import 'reflect-metadata';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  cleanDataIssueText,
  createDataIssueResponseSchema,
  myDataIssuePageSchema,
  type CreateDataIssueResponse,
} from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createFixture,
  DAY,
  type Fixture,
  GROUP,
  HOUR,
  type Injected,
  P,
  problemBody,
  scopeOf,
  type UserKey,
} from './qa-di-03-fixture.js';

/**
 * QA DI-03: POST /v1/data-issues against a real database, the app running as the nexus_api role (grants for real).
 * Plan docs/sprints/Q64-data-issue.md section 3 DI-03; ADR 0016; docs/10; docs/08 section 4.
 * Every user-text fixture below is written with \u escapes only (no literal invisible characters in source).
 */
const NO_SUCH = '99999999-0000-4000-8000-0000000000aa';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOT_FOUND = JSON.stringify({
  type: 'about:blank',
  title: 'Not Found',
  status: 404,
  detail: 'Not found.',
});
const PARAM_422 = JSON.stringify({
  type: 'about:blank',
  title: 'Unprocessable Entity',
  status: 422,
  detail: 'The request did not pass validation.',
  errors: [{ path: 'parameterKey', message: 'Parameter not available for this asset.' }],
});
/** Characters that must never survive cleaning (docs/07 section 4 item 13 set, minus the line feed; Cf; lone halves). */
const UNSAFE =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]|\p{Cf}|[\u{E0000}-\u{E0FFF}]/u;

describe.skipIf(testDatabaseAdminUrl === undefined)('QA DI-03: POST /v1/data-issues', () => {
  let f: Fixture;
  const asset: Record<string, string> = {};
  const param: Record<string, number> = {};
  let n = 0;
  /** A distinct description each time, so the duplicate guard never joins two cases. */
  const text = (label = 'QA'): string => `${label} #${++n}`;
  const created = (res: Injected): CreateDataIssueResponse => {
    expect(res.statusCode, res.body).toBe(201);
    return createDataIssueResponseSchema.parse(res.json());
  };
  const post = (payload: Record<string, unknown>, user: UserKey): Promise<Injected> =>
    f.post({ context: 'project', description: text(), ...payload }, user);
  const fetchSpy = vi.spyOn(globalThis, 'fetch');

  beforeAll(async () => {
    f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    await f.setSetting('data_issue.max_per_user_per_hour', 100);
    await f.setSetting('data_issue.max_per_user_per_day', 1000);
    await f.setSetting('privacy.location_reviewed_category_ids', ['18']);
    await f.setSetting('privacy.location_withheld_category_ids', ['67']);

    asset['dg2'] = await f.addAsset({ project: P(2), name: 'QA DG 2' });
    asset['car2'] = await f.addAsset({
      project: P(2),
      name: 'QA Car 2',
      typeName: 'Car',
      typeId: '67',
    });
    asset['notype2'] = await f.addAsset({ project: P(2), name: 'QA no type id', typeId: null });
    asset['site2'] = await f.addAsset({
      project: P(2),
      name: 'QA site meter',
      kind: 'site_metric',
    });
    asset['retired2'] = await f.addAsset({ project: P(2), name: 'QA retired', retired: true });
    asset['p1'] = await f.addAsset({ project: P(1), name: 'QA P1 asset' });
    asset['p3'] = await f.addAsset({ project: P(3), name: 'QA P3 asset' });
    asset['p5'] = await f.addAsset({ project: P(5), name: 'QA P5 asset' });
    asset['loose'] = await f.addAsset({ project: null, name: 'QA unassigned' });
    asset['p6'] = await f.addAsset({ project: P(6), name: 'QA P6 asset' });
    asset['p10'] = await f.addAsset({ project: P(10), name: 'QA P10 asset' });

    param['dgHz'] = await f.addParameter('DG Set', 'di_hz');
    param['dgSecret'] = await f.addParameter('DG Set', 'di_secret', true);
    param['dgLat'] = await f.addParameter('DG Set', 'latitude');
    param['dgGps'] = await f.addParameter('DG Set', 'GPS_Longitude');
    param['dgUnreported'] = await f.addParameter('DG Set', 'di_unreported');
    param['carHz'] = await f.addParameter('Car', 'di_hz');
    param['carLat'] = await f.addParameter('Car', 'latitude');
    param['carOnly'] = await f.addParameter('Car', 'car_only');
    await f.reports(asset['dg2'] ?? '', [
      param['dgHz'] ?? 0,
      param['dgSecret'] ?? 0,
      param['dgLat'] ?? 0,
      param['dgGps'] ?? 0,
    ]);
    await f.reports(asset['car2'] ?? '', [
      param['carHz'] ?? 0,
      param['carLat'] ?? 0,
      param['carOnly'] ?? 0,
    ]);
    await f.reports(asset['notype2'] ?? '', [param['dgHz'] ?? 0, param['dgLat'] ?? 0]);
    await f.reports(asset['site2'] ?? '', [param['dgHz'] ?? 0]);

    // P6: in the site user's scope, then retired (a retired project the caller was assigned to).
    await f.admin.query(
      'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
      [P(6), GROUP(4)],
    );
    await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [P(6)]);
    await f.waitForMe('site_user', (me) => {
      const s = scopeOf(me);
      return s !== 'all' && s.includes(P(6));
    });
  }, 180_000);

  afterAll(async () => {
    fetchSpy.mockRestore();
    await f?.close();
  });

  describe('roles (seed) and default deny', () => {
    it('every seeded role may report on a project it sees (201); the viewer sees none, so 404 until assigned', async () => {
      created(await post({ projectId: P(10) }, 'admin'));
      created(await post({ projectId: P(10) }, 'leadership'));
      created(await post({ projectId: P(2) }, 'project_manager'));
      created(await post({ projectId: P(2) }, 'site_user'));
      const viewerBefore = await post({ projectId: P(2) }, 'viewer');
      expect(viewerBefore.statusCode).toBe(404);
      expect(problemBody(viewerBefore)).toBe(NOT_FOUND);
      await f.admin.query(
        'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
        [P(2), GROUP(5)],
      );
      try {
        await f.waitForMe('viewer', (me) => {
          const s = scopeOf(me);
          return s !== 'all' && s.includes(P(2));
        });
        created(await post({ projectId: P(2), assetId: asset['dg2'] }, 'viewer'));
      } finally {
        await f.admin.query(
          'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
          [P(2), GROUP(5)],
        );
        await f.waitForMe('viewer', (me) => scopeOf(me).length === 0);
      }
      for (const u of ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'] as const) {
        expect((await f.get('/v1/data-issues/mine', u)).statusCode, u).toBe(200);
      }
    });

    it('401 without a token or with a forged one', async () => {
      expect(
        (await f.post({ projectId: P(2), context: 'project', description: text() }, null))
          .statusCode,
      ).toBe(401);
      const forged = await f.app.inject({
        method: 'POST',
        url: '/v1/data-issues',
        headers: { authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.' },
        payload: { projectId: P(2), context: 'project', description: text() },
      });
      expect(forged.statusCode).toBe(401);
      expect((await f.get('/v1/data-issues/mine', null)).statusCode).toBe(401);
    });

    it('403 for a signed-in user with no role, and for a role whose data_issue.report was removed; nothing stored', async () => {
      const stored = await f.reportsOf('viewer');
      await f.admin.query('DELETE FROM access.group_role WHERE entra_group_id = $1', [GROUP(5)]);
      try {
        await f.waitForMe('viewer', (me) => (me['permissions'] as string[]).length === 0);
        expect((await post({ projectId: P(2) }, 'viewer')).statusCode).toBe(403);
        expect((await f.get('/v1/data-issues/mine', 'viewer')).statusCode).toBe(403);
      } finally {
        await f.admin.query(
          `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'viewer', 'Demo: Nexus-Viewers')`,
          [GROUP(5)],
        );
        await f.waitForMe('viewer', (me) =>
          (me['permissions'] as string[]).includes('data_issue.report'),
        );
      }
      expect(await f.reportsOf('viewer')).toBe(stored);

      const siteStored = await f.reportsOf('site_user');
      await f.admin.query(
        `DELETE FROM access.role_permission WHERE role_code = 'site_user' AND permission_key = 'data_issue.report'`,
      );
      try {
        await f.waitForMe(
          'site_user',
          (me) => !(me['permissions'] as string[]).includes('data_issue.report'),
        );
        const res = await post({ projectId: P(2) }, 'site_user');
        expect(res.statusCode).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect((await f.get('/v1/data-issues/mine', 'site_user')).statusCode).toBe(403);
      } finally {
        await f.admin.query(
          `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('site_user', 'data_issue.report')`,
        );
        await f.waitForMe('site_user', (me) =>
          (me['permissions'] as string[]).includes('data_issue.report'),
        );
      }
      expect(await f.reportsOf('site_user')).toBe(siteStored);
    });
  });

  describe('scope: one 404 body for every unknown, out-of-scope, retired or unassigned project and asset', () => {
    it('byte-equal 404s (minus correlationId), same as another endpoint, and nothing stored or audited', async () => {
      const cases: [string, Record<string, unknown>, UserKey][] = [
        ['unknown project', { projectId: NO_SUCH }, 'site_user'],
        ['existing project out of scope', { projectId: P(1) }, 'site_user'],
        ['project in no one-s scope (P10), site user', { projectId: P(10) }, 'site_user'],
        ['retired project in scope', { projectId: P(6) }, 'site_user'],
        [
          'retired project, leadership (all projects, not admin)',
          { projectId: P(6) },
          'leadership',
        ],
        ['retired project, project manager (not assigned)', { projectId: P(6) }, 'project_manager'],
        ['viewer, any project', { projectId: P(2) }, 'viewer'],
        [
          'asset of an out-of-scope project, named on an in-scope project',
          { projectId: P(2), assetId: asset['p1'] },
          'site_user',
        ],
        [
          'asset of another in-scope project',
          { projectId: P(2), assetId: asset['p5'] },
          'site_user',
        ],
        [
          'asset and project both out of scope',
          { projectId: P(3), assetId: asset['p3'] },
          'site_user',
        ],
        ['unknown asset', { projectId: P(2), assetId: NO_SUCH }, 'site_user'],
        ['unassigned asset, site user', { projectId: P(2), assetId: asset['loose'] }, 'site_user'],
        ['unassigned asset, admin', { projectId: P(2), assetId: asset['loose'] }, 'admin'],
        [
          'unassigned asset with a time, admin',
          {
            projectId: P(2),
            assetId: asset['loose'],
            dataFrom: new Date(Date.now() - HOUR).toISOString(),
          },
          'admin',
        ],
        ['retired asset, no time', { projectId: P(2), assetId: asset['retired2'] }, 'site_user'],
        ['retired asset, admin, no time', { projectId: P(2), assetId: asset['retired2'] }, 'admin'],
        ['asset of a retired project', { projectId: P(6), assetId: asset['p6'] }, 'site_user'],
        ['upper-case unknown project id', { projectId: NO_SUCH.toUpperCase() }, 'site_user'],
      ];
      const before = { site: await f.reportsOf('site_user'), admin: await f.reportsOf('admin') };
      const auditBefore = await f.auditRowsOf('site_user');
      const bodies = new Set<string>();
      const ids = new Set<string>();
      for (const [label, payload, user] of cases) {
        const res = await post(payload, user);
        expect(res.statusCode, label).toBe(404);
        expect(res.headers['content-type'], label).toContain('application/problem+json');
        const cid = res.json<{ correlationId: string }>().correlationId;
        expect(cid, label).toMatch(UUID);
        ids.add(cid);
        bodies.add(problemBody(res));
      }
      expect([...bodies]).toEqual([NOT_FOUND]);
      expect(ids.size).toBe(cases.length); // a new correlation id per request
      // The same body as a 404 of another scoped endpoint.
      const other = await f.get(`/v1/projects/${P(1)}`, 'site_user');
      expect(other.statusCode).toBe(404);
      expect(problemBody(other)).toBe(NOT_FOUND);
      expect(await f.reportsOf('site_user')).toBe(before.site);
      expect(await f.reportsOf('admin')).toBe(before.admin);
      expect(await f.auditRowsOf('site_user')).toBe(auditBefore);
    });

    it('allowed: an all-projects admin on a retired project and its live asset; leadership and admin on an unassigned-to-anyone project; a site_metric asset (ADR 0009)', async () => {
      created(await post({ projectId: P(6) }, 'admin'));
      created(await post({ projectId: P(6), assetId: asset['p6'] }, 'admin'));
      created(await post({ projectId: P(10), assetId: asset['p10'] }, 'leadership'));
      created(await post({ projectId: P(10), assetId: asset['p10'] }, 'admin'));
      created(
        await post(
          { projectId: P(2), assetId: asset['site2'], parameterKey: 'di_hz', context: 'energy' },
          'site_user',
        ),
      );
      // A mixed-case project id is the same project.
      created(
        await post(
          { projectId: P(2).toUpperCase(), assetId: asset['dg2']?.toUpperCase() },
          'site_user',
        ),
      );
    });
  });

  describe('an asset that moved between projects (Q110, answered by Ahmed 2026-12-14)', () => {
    // A = P1 (project manager only), B = P5 (site user only). The admin sees both.
    let mv = '';
    let moveAt = 0; // epoch ms (floor) of the end of the asset's period in A
    const send = (projectId: string, user: UserKey, dataFrom?: number, dataTo?: number) =>
      post(
        {
          projectId,
          assetId: mv,
          context: 'explorer',
          ...(dataFrom !== undefined ? { dataFrom: new Date(dataFrom).toISOString() } : {}),
          ...(dataTo !== undefined ? { dataTo: new Date(dataTo).toISOString() } : {}),
        },
        user,
      );
    const code = async (p: Promise<Injected>): Promise<number> => (await p).statusCode;

    it('before the move: only A users; the A report is kept for its reporter after the move', async () => {
      mv = await f.addAsset({ project: P(1), name: 'QA moving DG' });
      const preMove = created(await send(P(1), 'project_manager'));
      expect(await code(send(P(5), 'site_user'))).toBe(404);
      expect(await code(send(P(1), 'site_user'))).toBe(404);

      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [mv, P(5)]);
      const { rows } = await f.admin.query<{ ms: string }>(
        `SELECT floor(extract(epoch FROM valid_to) * 1000)::bigint::text AS ms
           FROM core.asset_project_period WHERE asset_id = $1 AND project_id = $2`,
        [mv, P(1)],
      );
      moveAt = Number(rows[0]?.ms);
      expect(moveAt).toBeGreaterThan(Date.now() - 60_000);
      await new Promise((r) => setTimeout(r, 30));

      const mine = myDataIssuePageSchema.parse(
        (
          await f.get(
            `/v1/data-issues/mine?limit=100&to=${new Date(Date.now() + 60_000).toISOString()}`,
            'project_manager',
          )
        ).json(),
      );
      const kept = mine.items.find((i) => i.id === preMove.id);
      expect(kept?.project.id).toBe(P(1));
      expect(kept?.asset).toEqual({ id: mv, name: 'QA moving DG' });
      const siteMine = myDataIssuePageSchema.parse(
        (
          await f.get(
            `/v1/data-issues/mine?limit=100&to=${new Date(Date.now() + 60_000).toISOString()}`,
            'site_user',
          )
        ).json(),
      );
      expect(siteMine.items.some((i) => i.id === preMove.id)).toBe(false);
    });

    it('after the move: the matrix of project x user x time', async () => {
      const before = moveAt - DAY;
      const now = Date.now();
      // A user (project manager) on A: only a time inside A's period (rule b).
      expect(await code(send(P(1), 'project_manager'))).toBe(404);
      expect(await code(send(P(1), 'project_manager', before))).toBe(201);
      expect(await code(send(P(1), 'project_manager', moveAt - 1))).toBe(201); // last ms of A's period
      expect(await code(send(P(1), 'project_manager', moveAt + 1))).toBe(404); // first ms after it
      expect(await code(send(P(1), 'project_manager', now))).toBe(404);
      // A chart range must lie inside one period of the project: across the move it is 404 (Q110, 2026-12-14).
      expect(await code(send(P(1), 'project_manager', before, now))).toBe(404);
      expect(await code(send(P(1), 'project_manager', before, moveAt))).toBe(201); // ends at the move
      // A user on B: never (out of scope).
      expect(await code(send(P(5), 'project_manager'))).toBe(404);
      expect(await code(send(P(5), 'project_manager', now))).toBe(404);
      // B user (site user) on B: no time, or a time from the move on; never before the move (Q110 (1), Ahmed
      // 2026-12-14: a time must lie inside a period of the reported project).
      expect(await code(send(P(5), 'site_user'))).toBe(201);
      expect(await code(send(P(5), 'site_user', now))).toBe(201);
      expect(await code(send(P(5), 'site_user', moveAt + 1))).toBe(201);
      expect(await code(send(P(5), 'site_user', before))).toBe(404);
      // B user on A: never.
      expect(await code(send(P(1), 'site_user', before))).toBe(404);
      // The admin: like an A user on A, like a B user on B.
      expect(await code(send(P(1), 'admin'))).toBe(404);
      expect(await code(send(P(1), 'admin', before))).toBe(201);
      expect(await code(send(P(5), 'admin', before))).toBe(404);
      expect(await code(send(P(5), 'admin', now))).toBe(201);
    });

    it('Q110 (QA O1, fixed): a past period needs telemetry.history, so a viewer (no history permission) cannot name one', async () => {
      await f.admin.query(
        'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
        [P(1), GROUP(5)],
      );
      try {
        await f.waitForMe('viewer', (me) => {
          const s = scopeOf(me);
          return s !== 'all' && s.includes(P(1));
        });
        const me = (await f.get('/v1/me', 'viewer')).json<{ permissions: string[] }>();
        expect(me.permissions).not.toContain('telemetry.history');
        // The viewer cannot open the trend of a past period, so naming one is 404 like an unknown asset: it no
        // longer tells where the asset was.
        expect(await code(send(P(1), 'viewer', moveAt - DAY))).toBe(404);
        expect(await code(send(P(1), 'viewer', Date.now()))).toBe(404);
      } finally {
        await f.admin.query(
          'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
          [P(1), GROUP(5)],
        );
        await f.waitForMe('viewer', (me) => scopeOf(me).length === 0);
      }
    });

    it('Q110 (3): once unassigned, no project may name it, not even for its own past periods', async () => {
      await f.admin.query('UPDATE core.asset SET project_id = NULL WHERE id = $1', [mv]);
      expect(await code(send(P(1), 'project_manager', moveAt - DAY))).toBe(404);
      expect(await code(send(P(1), 'admin', moveAt - DAY))).toBe(404);
      expect(await code(send(P(5), 'site_user', moveAt + 1))).toBe(404);
      expect(await code(send(P(5), 'site_user'))).toBe(404);
    });

    it('Q110 (2): back in B and retired, it is 404 under every rule, also with a time in a period', async () => {
      await f.admin.query(
        'UPDATE core.asset SET project_id = $2, retired_at = now() WHERE id = $1',
        [mv, P(5)],
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(await code(send(P(5), 'site_user'))).toBe(404);
      expect(await code(send(P(5), 'site_user', moveAt + 1))).toBe(404); // the first B period
      expect(await code(send(P(5), 'site_user', Date.now()))).toBe(404); // the B period now open
      expect(await code(send(P(1), 'project_manager', moveAt - DAY))).toBe(404); // A's period
    });
  });

  describe('parameters: one 422 body for hidden, unknown, unreported and withheld position keys', () => {
    const tryKey = (assetKey: string, parameterKey: string, user: UserKey = 'site_user') =>
      post(
        { projectId: P(2), assetId: asset[assetKey], parameterKey, context: 'device_card' },
        user,
      );

    it('refusals look the same, store nothing and do not count', async () => {
      const cases: [string, string][] = [
        ['dg2', 'di_secret'], // hidden
        ['dg2', 'di_unreported'], // in the dictionary, not reported by the asset
        ['dg2', 'no_such_key'], // unknown
        ['dg2', 'di_hz '], // matched exactly as stored: trailing space
        ['dg2', 'DI_HZ'], // case
        ['dg2', 'car_only'], // reported by another asset of another type
        ['car2', 'latitude'], // position key, withheld category
        ['notype2', 'latitude'], // position key, asset without a category id (fail closed)
        ['site2', 'latitude'], // position key the asset does not report
        ['dg2', "di_hz' OR '1'='1"], // SQL text is just an unknown key
      ];
      const stored = await f.reportsOf('site_user');
      const bodies = new Set<string>();
      for (const [a, key] of cases) {
        const res = await tryKey(a, key);
        expect(res.statusCode, `${a} ${key}`).toBe(422);
        bodies.add(problemBody(res));
      }
      expect([...bodies]).toEqual([PARAM_422]);
      expect(await f.reportsOf('site_user')).toBe(stored);
    });

    it('accepted: a reported key, a position key of a reviewed category, a plain key of a withheld one', async () => {
      created(await tryKey('dg2', 'di_hz'));
      created(await tryKey('dg2', 'latitude'));
      created(await tryKey('dg2', 'GPS_Longitude'));
      created(await tryKey('car2', 'di_hz'));
      created(await tryKey('car2', 'car_only'));
      created(await tryKey('notype2', 'di_hz'));
    });

    it('location off (settings): not reviewed, withheld too, or the settings missing, all give the same 422', async () => {
      try {
        await f.setSetting('privacy.location_reviewed_category_ids', []);
        expect(problemBody(await tryKey('dg2', 'latitude'))).toBe(PARAM_422);
        expect(problemBody(await tryKey('dg2', 'GPS_Longitude'))).toBe(PARAM_422);
        created(await tryKey('dg2', 'di_hz')); // other keys still fine
        await f.setSetting('privacy.location_reviewed_category_ids', ['18']);
        await f.setSetting('privacy.location_withheld_category_ids', ['18', '67']);
        expect(problemBody(await tryKey('dg2', 'latitude'))).toBe(PARAM_422);
        await f.deleteSetting('privacy.location_withheld_category_ids');
        expect(problemBody(await tryKey('dg2', 'latitude'))).toBe(PARAM_422);
        await f.setSetting('privacy.location_withheld_category_ids', ['67']);
        await f.deleteSetting('privacy.location_reviewed_category_ids');
        expect(problemBody(await tryKey('dg2', 'latitude'))).toBe(PARAM_422);
      } finally {
        await f.setSetting('privacy.location_reviewed_category_ids', ['18']);
        await f.setSetting('privacy.location_withheld_category_ids', ['67']);
      }
      created(await tryKey('dg2', 'latitude'));
    });

    it('a key hidden after it was reported is refused from then on', async () => {
      await f.admin.query('UPDATE telemetry.parameter SET is_hidden = true WHERE id = $1', [
        param['dgHz'],
      ]);
      try {
        expect(problemBody(await tryKey('dg2', 'di_hz'))).toBe(PARAM_422);
      } finally {
        await f.admin.query('UPDATE telemetry.parameter SET is_hidden = false WHERE id = $1', [
          param['dgHz'],
        ]);
      }
    });

    it('the key rule of the body: control or invisible characters and over 128 characters are 422 (schema), never 500', async () => {
      for (const key of [
        'di\u0000hz',
        'di\u202Ehz',
        'di\u200Bhz',
        'di\nhz',
        'di\uD800hz',
        'k'.repeat(129),
        '',
      ]) {
        const res = await tryKey('dg2', key);
        expect(res.statusCode, JSON.stringify(key)).toBe(422);
      }
      expect((await post({ projectId: P(2), parameterKey: 'di_hz' }, 'site_user')).statusCode).toBe(
        422,
      );
    });
  });

  describe('strict body and raw input', () => {
    it('server-set and unknown fields are 422; nothing stored, nothing audited', async () => {
      const stored = await f.reportsOf('project_manager');
      const audited = await f.auditRowsOf('project_manager');
      const other = f.userIds.admin;
      for (const extra of [
        { reportedBy: other },
        { reporterId: other },
        { userId: other },
        { createdBy: other },
        { project_id: P(2) },
        { reported_at: new Date().toISOString() },
        { updatedAt: new Date().toISOString() },
        { status: 'open' },
        { resolvedBy: other },
        { resolutionNote: 'x' },
        { read: true },
        { meta: {} },
        { constructor: { name: 'x' } },
      ]) {
        const res = await post({ projectId: P(2), ...extra }, 'project_manager');
        expect(res.statusCode, JSON.stringify(extra)).toBe(422);
      }
      // __proto__ cannot be sent through an object literal: raw JSON.
      const proto = await f.postRaw(
        JSON.stringify({ projectId: P(2), context: 'project', description: text() }).replace(
          '{',
          `{"__proto__":{"reportedBy":"${other}"},`,
        ),
        'project_manager',
      );
      expect([400, 422]).toContain(proto.statusCode);
      for (const raw of ['[]', 'null', '"x"', '{', `{"projectId":"${P(2)}"}`]) {
        const res = await f.postRaw(raw, 'project_manager');
        expect(res.statusCode, raw).toBeGreaterThanOrEqual(400);
        expect(res.statusCode, raw).toBeLessThan(500);
      }
      const plain = await f.postRaw('projectId=x', 'project_manager', 'text/plain');
      expect(plain.statusCode).toBeGreaterThanOrEqual(400);
      expect(plain.statusCode).toBeLessThan(500);
      expect(await f.reportsOf('project_manager')).toBe(stored);
      expect(await f.auditRowsOf('project_manager')).toBe(audited);
      // A valid body stores the caller, never anyone named anywhere.
      const r = created(await post({ projectId: P(2) }, 'project_manager'));
      const { rows } = await f.admin.query<{ reported_by: string }>(
        'SELECT reported_by FROM events.data_issue WHERE id = $1',
        [r.id],
      );
      expect(rows[0]?.reported_by).toBe(f.userIds.project_manager);
    });

    it('times: future beyond 10 min, before 2000, a range over 400 days, dataTo not after dataFrom are 422', async () => {
      const now = Date.now();
      const iso = (ms: number) => new Date(ms).toISOString();
      for (const [label, extra] of [
        ['11 min ahead', { dataFrom: iso(now + 11 * 60_000) }],
        ['1999', { dataFrom: '1999-12-31T23:59:59.000Z' }],
        ['401 days', { dataFrom: iso(now - 401 * DAY), dataTo: iso(now) }],
        ['equal', { dataFrom: iso(now - HOUR), dataTo: iso(now - HOUR) }],
        ['date only', { dataFrom: '2026-01-01' }],
        ['not a date', { dataFrom: 'yesterday' }],
      ] as const) {
        expect(
          (await post({ projectId: P(2), ...extra }, 'project_manager')).statusCode,
          label,
        ).toBe(422);
      }
      created(await post({ projectId: P(2), dataFrom: iso(now + 5 * 60_000) }, 'project_manager'));
      created(
        await post(
          { projectId: P(2), dataFrom: iso(now - 400 * DAY), dataTo: iso(now - DAY) },
          'project_manager',
        ),
      );
      // An offset is ISO too: stored as the same instant in UTC.
      const offset = created(
        await post({ projectId: P(2), dataFrom: '2026-01-01T04:00:00+04:00' }, 'project_manager'),
      );
      const { rows } = await f.admin.query<{ t: Date }>(
        'SELECT data_from AS t FROM events.data_issue WHERE id = $1',
        [offset.id],
      );
      expect(rows[0]?.t.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });
  });

  describe('hostile text', () => {
    it('is stored cleaned (equal to cleanDataIssueText), with no unsafe character left, and returned as stored', async () => {
      const raw =
        ' \uFEFF\u202Eadmin\u202C report\u200B\u200C\u200D \u2066iso\u2069 \u061Cx\u00ADy\u0085z\u007F' +
        '\u0000nul\u0007\u001B[31mred\r\nCRLF\rCR\u2028LS\u2029PS\ttab\u{E0001}\u{E0041}tag\uFE0F\u180Emn' +
        "\u3164h\uDB40lone\uDC41 e\u0301\u0302\u0303\u0304\u0305\u0306 <script>alert(1)</script> '; DROP TABLE x;-- ";
      const r = created(await post({ projectId: P(2), description: raw }, 'site_user'));
      const { rows } = await f.admin.query<{ description: string }>(
        'SELECT description FROM events.data_issue WHERE id = $1',
        [r.id],
      );
      const stored = rows[0]?.description ?? '';
      expect(stored).toBe(cleanDataIssueText(raw));
      expect(stored).not.toMatch(UNSAFE);
      expect(stored).not.toMatch(/[\uD800-\uDFFF]/); // no surrogate half (lone ones became U+FFFD)
      expect(stored).toContain('<script>alert(1)</script>'); // stored as text; the UI renders text only
      expect(stored).toContain("'; DROP TABLE x;--");
      expect(stored.split('\n').length).toBeGreaterThan(1); // line breaks kept
      const mine = myDataIssuePageSchema.parse(
        (
          await f.get(
            `/v1/data-issues/mine?limit=5&to=${new Date(Date.now() + 60_000).toISOString()}`,
            'site_user',
          )
        ).json(),
      );
      expect(mine.items.find((i) => i.id === r.id)?.description).toBe(stored);
    });

    it('length is counted in code points after cleaning: 1,000 astral characters pass, 1,001 do not; raw over 4,000 units is 422', async () => {
      const astral = '\u{1F6A7}';
      const ok = created(
        await post({ projectId: P(2), description: astral.repeat(1000) }, 'site_user'),
      );
      const { rows } = await f.admin.query<{ n: number }>(
        'SELECT char_length(description)::int AS n FROM events.data_issue WHERE id = $1',
        [ok.id],
      );
      expect(rows[0]?.n).toBe(1000);
      expect(
        (await post({ projectId: P(2), description: astral.repeat(1001) }, 'site_user')).statusCode,
      ).toBe(422);
      // Invisible padding is removed before the length check ...
      created(
        await post(
          { projectId: P(2), description: `pad ${'\u200B'.repeat(900)}${text()}` },
          'site_user',
        ),
      );
      // ... but the raw text is bounded first (4 x 1,000 UTF-16 units), so cleaning never runs on a huge body.
      expect(
        (await post({ projectId: P(2), description: `x${'\u200B'.repeat(4000)}` }, 'site_user'))
          .statusCode,
      ).toBe(422);
      // Lines: 20 pass, 21 do not, CR and CRLF count as breaks.
      const lines = (k: number, sep: string) =>
        Array.from({ length: k }, (_, i) => `l${i}`).join(sep);
      created(
        await post({ projectId: P(2), description: `${lines(20, '\r\n')} ${text()}` }, 'site_user'),
      );
      expect(
        (await post({ projectId: P(2), description: lines(21, '\r') }, 'site_user')).statusCode,
      ).toBe(422);
      // Only invisible or space characters: empty after cleaning.
      for (const empty of [
        '',
        '   ',
        '\u200B\u2066\u2069\uFEFF',
        '\n\n\n',
        '\u0000\u0001',
        '\u{E0020}\u{E007F}',
      ]) {
        expect(
          (await post({ projectId: P(2), description: empty }, 'site_user')).statusCode,
          JSON.stringify(empty),
        ).toBe(422);
      }
      // Zalgo: a run of combining marks is cut to three.
      const zalgo = created(
        await post(
          { projectId: P(2), description: `z${'\u0301'.repeat(50)} ${text()}` },
          'site_user',
        ),
      );
      const z = await f.admin.query<{ d: string }>(
        'SELECT description AS d FROM events.data_issue WHERE id = $1',
        [zalgo.id],
      );
      expect(z.rows[0]?.d).not.toMatch(/\p{M}{4}/u);
    });
  });

  describe('audit', () => {
    it('one row per stored report: caller, target, strict details (no description), server correlation id', async () => {
      const marker = `Secret-ish description ${text()}`;
      const res = await f.post(
        {
          projectId: P(2),
          assetId: asset['dg2'],
          parameterKey: 'di_hz',
          context: 'device_card',
          description: marker,
        },
        'project_manager',
        { 'x-correlation-id': 'qa-di-03-trace', 'user-agent': 'qa-di-03-agent' },
      );
      const r = created(res);
      const { rows } = await f.admin.query<{
        user_id: string;
        target_type: string;
        target_id: string;
        details: Record<string, unknown>;
        correlation_id: string;
        user_agent: string;
      }>(
        `SELECT user_id, target_type, target_id, details, correlation_id, user_agent FROM audit.log
          WHERE action = 'data_issue.reported' AND target_id = $1`,
        [r.id],
      );
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row?.user_id).toBe(f.userIds.project_manager);
      expect(row?.target_type).toBe('data_issue');
      const { actor, clientCorrelationId, ...details } = row?.details ?? {};
      expect(details).toEqual({
        projectId: P(2),
        assetId: asset['dg2'],
        parameterKey: 'di_hz',
        context: 'device_card',
      });
      expect(actor).toMatchObject({ oid: '00000000-0000-4000-8000-00000000d003' });
      expect(clientCorrelationId).toBe('qa-di-03-trace');
      expect(row?.correlation_id).toMatch(UUID); // the server request id, never the client header
      expect(row?.user_agent).toBe('qa-di-03-agent');
      expect(JSON.stringify(row)).not.toContain('Secret-ish');
      // Two requests, two correlation ids.
      const r2 = created(await post({ projectId: P(2) }, 'project_manager'));
      const two = await f.admin.query<{ c: string }>(
        `SELECT correlation_id AS c FROM audit.log WHERE action = 'data_issue.reported' AND target_id = ANY($1::text[])`,
        [[r.id, r2.id]],
      );
      expect(new Set(two.rows.map((x) => x.c)).size).toBe(2);
    });

    it('same transaction: a failure at COMMIT (after the insert and the audit row) leaves neither; 500 without the cause', async () => {
      await f.admin
        .query(`CREATE FUNCTION public.qa_di_03_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'qa-di-03 commit refused'; END $$`);
      await f.admin
        .query(`CREATE CONSTRAINT TRIGGER qa_di_03_fail_commit AFTER INSERT ON events.data_issue
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.qa_di_03_fail_commit()`);
      const stored = await f.reportsOf('project_manager');
      const audited = await f.auditRowsOf('project_manager');
      try {
        const res = await post(
          { projectId: P(2), description: text('Commit fails') },
          'project_manager',
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('qa-di-03');
        expect(res.json()).toMatchObject({ status: 500, detail: 'Unexpected error.' });
      } finally {
        await f.admin.query('DROP TRIGGER qa_di_03_fail_commit ON events.data_issue');
        await f.admin.query('DROP FUNCTION public.qa_di_03_fail_commit()');
      }
      expect(await f.reportsOf('project_manager')).toBe(stored);
      expect(await f.auditRowsOf('project_manager')).toBe(audited);
    });

    it('a failed insert writes no audit row', async () => {
      await f.admin
        .query(`CREATE FUNCTION public.qa_di_03_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'qa-di-03 insert refused'; END $$`);
      await f.admin.query(`CREATE TRIGGER qa_di_03_fail_insert BEFORE INSERT ON events.data_issue
        FOR EACH ROW EXECUTE FUNCTION public.qa_di_03_fail_insert()`);
      const audited = await f.auditRowsOf('project_manager');
      try {
        expect((await post({ projectId: P(2) }, 'project_manager')).statusCode).toBe(500);
      } finally {
        await f.admin.query('DROP TRIGGER qa_di_03_fail_insert ON events.data_issue');
        await f.admin.query('DROP FUNCTION public.qa_di_03_fail_insert()');
      }
      expect(await f.auditRowsOf('project_manager')).toBe(audited);
    });
  });

  describe('the @Res() path: headers like every other endpoint', () => {
    const SECURITY_HEADERS = [
      'content-security-policy',
      'strict-transport-security',
      'x-content-type-options',
      'x-frame-options',
      'referrer-policy',
      'cross-origin-opener-policy',
      'cross-origin-resource-policy',
      'x-dns-prefetch-control',
      'x-download-options',
      'x-permitted-cross-domain-policies',
      'origin-agent-cluster',
    ];
    it('201 and 200 carry the same security headers and JSON content type as GET /v1/me and GET mine; no-store', async () => {
      const me = await f.get('/v1/me', 'site_user');
      const mine = await f.get('/v1/data-issues/mine', 'site_user');
      const payload = { projectId: P(2), context: 'project', description: text('Headers') };
      const first = await f.post(payload, 'site_user');
      const again = await f.post(payload, 'site_user');
      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(200);
      for (const res of [first, again, mine]) {
        for (const h of SECURITY_HEADERS) expect(res.headers[h], h).toEqual(me.headers[h]);
        expect(res.headers['content-type']).toBe(me.headers['content-type']);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['x-powered-by']).toBeUndefined();
      }
      expect(Object.keys(first.json<object>()).sort()).toEqual(['id', 'reportedAt', 'status']);
    });

    it('errors from the create handler are problem+json with a correlationId, like any endpoint', async () => {
      const responses = [
        await post({ projectId: NO_SUCH }, 'site_user'),
        await post({ projectId: P(2), extra: 1 }, 'site_user'),
        await post(
          { projectId: P(2), assetId: asset['dg2'], parameterKey: 'di_secret' },
          'site_user',
        ),
      ];
      for (const res of responses) {
        expect(res.headers['content-type']).toContain('application/problem+json');
        expect(res.json<{ correlationId: string }>().correlationId).toMatch(UUID);
        expect(res.headers['content-security-policy']).toBeDefined();
      }
    });
  });

  describe('duplicate guard (60 s)', () => {
    it('same body within 60 s: 200 with the same id and time; another context or data time is a new report (security I4, QA O2)', async () => {
      const payload = {
        projectId: P(2),
        assetId: asset['dg2'],
        parameterKey: 'di_hz',
        context: 'device_card',
        description: text('Dup'),
      };
      const audited = await f.auditRowsOf('site_user');
      const first = created(await f.post(payload, 'site_user'));
      const again = await f.post(payload, 'site_user');
      expect(again.statusCode).toBe(200);
      expect(createDataIssueResponseSchema.parse(again.json())).toEqual(first);
      expect(await f.auditRowsOf('site_user')).toBe(audited + 1);
      const otherContext = created(await f.post({ ...payload, context: 'explorer' }, 'site_user'));
      expect(otherContext.id).not.toBe(first.id);
      const at = new Date(Date.now() - HOUR).toISOString();
      const otherTime = created(await f.post({ ...payload, dataFrom: at }, 'site_user'));
      expect(otherTime.id).not.toBe(first.id);
      const sameTime = await f.post({ ...payload, dataFrom: at }, 'site_user');
      expect(sameTime.statusCode).toBe(200);
      expect(createDataIssueResponseSchema.parse(sameTime.json()).id).toBe(otherTime.id);
      expect(await f.auditRowsOf('site_user')).toBe(audited + 3);
      // A different user with the same project, asset, parameter and text never gets the other user's report.
      const other = created(await f.post(payload, 'project_manager'));
      expect(other.id).not.toBe(first.id);
      // A different project is a new report too (same user, same text, no asset).
      const p5 = created(
        await f.post(
          { projectId: P(5), context: 'project', description: payload.description },
          'site_user',
        ),
      );
      const p2 = await f.post(
        { projectId: P(2), context: 'project', description: payload.description },
        'site_user',
      );
      expect(createDataIssueResponseSchema.parse(p2.json()).id).not.toBe(p5.id);
    });

    it('59 s later still the same report; 61 s later a new one', async () => {
      const payload = { projectId: P(2), context: 'project', description: text('Window') };
      const first = created(await f.post(payload, 'site_user'));
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = now() - interval '59 seconds' WHERE id = $1`,
        [first.id],
      );
      const within = await f.post(payload, 'site_user');
      expect(within.statusCode).toBe(200);
      expect(createDataIssueResponseSchema.parse(within.json()).id).toBe(first.id);
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = now() - interval '61 seconds' WHERE id = $1`,
        [first.id],
      );
      const later = created(await f.post(payload, 'site_user'));
      expect(later.id).not.toBe(first.id);
    });

    it('a report the user can no longer see (project lost) is not returned as the duplicate', async () => {
      // The site user files on P5, loses P5, gets it back: the old report is visible again, so it is the duplicate.
      const payload = { projectId: P(5), context: 'project', description: text('Scope dup') };
      const first = created(await f.post(payload, 'site_user'));
      await f.admin.query(
        'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
        [P(5), GROUP(4)],
      );
      try {
        await f.waitForMe('site_user', (me) => !(scopeOf(me) as string[]).includes(P(5)));
        const res = await f.post(payload, 'site_user');
        expect(res.statusCode).toBe(404); // the project check comes first
        expect(res.body).not.toContain(first.id);
      } finally {
        await f.admin.query(
          'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
          [P(5), GROUP(4)],
        );
        await f.waitForMe('site_user', (me) => (scopeOf(me) as string[]).includes(P(5)));
      }
    });
  });

  describe('per-user limits (settings, rolling, under concurrency)', () => {
    const limits = async (hour: number, day: number): Promise<void> => {
      await f.setSetting('data_issue.max_per_user_per_hour', hour);
      await f.setSetting('data_issue.max_per_user_per_day', day);
    };
    afterAll(async () => {
      await limits(100, 1000);
    });

    it('the hourly limit from settings: 429 data_issue_rate_limited, Retry-After within the hour, nothing stored or audited', async () => {
      await f.resetCounts('leadership');
      await limits(3, 1000);
      for (let i = 0; i < 3; i += 1) created(await post({ projectId: P(2) }, 'leadership'));
      const stored = await f.reportsOf('leadership');
      const audited = await f.auditRowsOf('leadership');
      const res = await post({ projectId: P(2) }, 'leadership');
      expect(res.statusCode).toBe(429);
      expect(res.headers['content-type']).toContain('application/problem+json');
      // Every problem answer is no-store (P2-09 review M1); before that an error carried no Cache-Control.
      expect(res.headers['cache-control']).toBe('no-store');
      const retry = Number(res.headers['retry-after']);
      expect(Number.isInteger(retry)).toBe(true);
      expect(retry).toBeGreaterThan(3500);
      expect(retry).toBeLessThanOrEqual(3600);
      const b = res.json<Record<string, unknown>>();
      expect(b).toMatchObject({
        type: 'about:blank',
        title: 'Too Many Requests',
        status: 429,
        code: 'data_issue_rate_limited',
      });
      expect(b['correlationId']).toMatch(UUID);
      expect(await f.reportsOf('leadership')).toBe(stored);
      expect(await f.auditRowsOf('leadership')).toBe(audited);
    });

    it('Retry-After is the time until the oldest counted report leaves the hour; after that a report is accepted', async () => {
      // Make the oldest of the three 59 min 30 s old.
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = now() - interval '3570 seconds'
          WHERE id = (SELECT id FROM events.data_issue WHERE reported_by = $1 AND reported_at > now() - interval '1 hour'
                       ORDER BY reported_at, id LIMIT 1)`,
        [f.userIds.leadership],
      );
      const res = await post({ projectId: P(2) }, 'leadership');
      expect(res.statusCode).toBe(429);
      const retry = Number(res.headers['retry-after']);
      expect(retry).toBeGreaterThanOrEqual(28);
      expect(retry).toBeLessThanOrEqual(31);
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = now() - interval '3601 seconds'
          WHERE reported_by = $1 AND reported_at <= now() - interval '3500 seconds' AND reported_at > now() - interval '2 hours'`,
        [f.userIds.leadership],
      );
      created(await post({ projectId: P(2) }, 'leadership'));
      expect((await post({ projectId: P(2) }, 'leadership')).statusCode).toBe(429);
    });

    it('the daily limit (rolling 24 h): Retry-After beyond the hour; reports on any project count', async () => {
      await f.resetCounts('project_manager');
      await limits(100, 3);
      created(await post({ projectId: P(1) }, 'project_manager'));
      created(await post({ projectId: P(2) }, 'project_manager'));
      created(await post({ projectId: P(3) }, 'project_manager'));
      // Two of them are older than an hour but inside the day: still counted.
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = reported_at - interval '5 hours'
          WHERE reported_by = $1 AND reported_at > now() - interval '1 hour' AND project_id IN ($2, $3)`,
        [f.userIds.project_manager, P(1), P(2)],
      );
      const res = await post({ projectId: P(4) }, 'project_manager');
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ code: 'data_issue_rate_limited' });
      const retry = Number(res.headers['retry-after']);
      expect(retry).toBeGreaterThan(18 * 3600);
      expect(retry).toBeLessThanOrEqual(19 * 3600);
    });

    it('refused requests (404, 422, 429) never count; only stored reports do', async () => {
      await f.resetCounts('site_user');
      await limits(2, 1000);
      for (let i = 0; i < 15; i += 1) {
        expect((await post({ projectId: P(1) }, 'site_user')).statusCode).toBe(404);
        expect(
          (
            await post(
              { projectId: P(2), assetId: asset['dg2'], parameterKey: 'di_secret' },
              'site_user',
            )
          ).statusCode,
        ).toBe(422);
      }
      created(await post({ projectId: P(2) }, 'site_user'));
      created(await post({ projectId: P(2) }, 'site_user'));
      for (let i = 0; i < 5; i += 1)
        expect((await post({ projectId: P(2) }, 'site_user')).statusCode).toBe(429);
      await limits(3, 1000);
      created(await post({ projectId: P(2) }, 'site_user')); // the 429s were not counted
    });

    it('an invalid setting falls back to its default (10 per hour); a daily limit below the hourly one lowers it (Q109)', async () => {
      await f.resetCounts('site_user');
      await f.setSetting('data_issue.max_per_user_per_hour', 'lots');
      await f.setSetting('data_issue.max_per_user_per_day', 1000);
      for (let i = 0; i < 10; i += 1) created(await post({ projectId: P(2) }, 'site_user'));
      expect((await post({ projectId: P(2) }, 'site_user')).statusCode).toBe(429);
      await f.resetCounts('site_user');
      await f.setSetting('data_issue.max_per_user_per_hour', 0); // out of range 1..100
      for (let i = 0; i < 10; i += 1) created(await post({ projectId: P(2) }, 'site_user'));
      expect((await post({ projectId: P(2) }, 'site_user')).statusCode).toBe(429);
      await f.resetCounts('site_user');
      await limits(50, 2);
      created(await post({ projectId: P(2) }, 'site_user'));
      created(await post({ projectId: P(2) }, 'site_user'));
      expect((await post({ projectId: P(2) }, 'site_user')).statusCode).toBe(429);
    });

    it('20 parallel POSTs (distinct texts) from one user never pass the limit: exactly 5 stored and audited, 15 x 429', async () => {
      await f.resetCounts('admin');
      await limits(5, 1000);
      const stored = await f.reportsOf('admin');
      const audited = await f.auditRowsOf('admin');
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          post({ projectId: P(2), description: text(`Parallel ${i}`) }, 'admin'),
        ),
      );
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((c) => c === 201)).toHaveLength(5);
      expect(codes.filter((c) => c === 429)).toHaveLength(15);
      for (const r of results.filter((x) => x.statusCode === 429)) {
        expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
        expect(r.json()).toMatchObject({ code: 'data_issue_rate_limited' });
      }
      expect(await f.reportsOf('admin')).toBe(stored + 5);
      expect(await f.auditRowsOf('admin')).toBe(audited + 5);
    });

    it('20 parallel identical POSTs (a click storm) under the limit: one stored, 19 x 200 with its id', async () => {
      await f.resetCounts('admin');
      await limits(5, 1000);
      const stored = await f.reportsOf('admin');
      const payload = { projectId: P(2), context: 'project', description: text('Storm') };
      const results = await Promise.all(Array.from({ length: 20 }, () => f.post(payload, 'admin')));
      const ok = results.filter((r) => r.statusCode === 201);
      expect(ok).toHaveLength(1);
      const id = createDataIssueResponseSchema.parse(ok[0]?.json()).id;
      const dups = results.filter((r) => r.statusCode === 200);
      expect(dups).toHaveLength(19);
      for (const r of dups) expect(r.json<{ id: string }>().id).toBe(id);
      expect(await f.reportsOf('admin')).toBe(stored + 1);
    });

    it('two users at their limits do not block each other', async () => {
      await f.resetCounts('admin');
      await f.resetCounts('leadership');
      await limits(1, 1000);
      created(await post({ projectId: P(2) }, 'admin'));
      const [a, l] = await Promise.all([
        post({ projectId: P(2) }, 'admin'),
        post({ projectId: P(2) }, 'leadership'),
      ]);
      expect(a.statusCode).toBe(429);
      expect(l.statusCode).toBe(201);
    });

    it('Q111 (answered 2026-12-14): a double click on the report that reached the limit answers 200 with the stored report', async () => {
      await f.resetCounts('admin');
      await limits(3, 1000);
      created(await post({ projectId: P(2) }, 'admin'));
      created(await post({ projectId: P(2) }, 'admin'));
      const payload = { projectId: P(2), context: 'project', description: text('Last slot') };
      const stored = await f.reportsOf('admin');
      // Sequential: the click that took the last slot, then its double.
      const took = created(await f.post(payload, 'admin'));
      const second = await f.post(payload, 'admin');
      expect(second.statusCode).toBe(200); // the duplicate guard runs before the limits
      expect(createDataIssueResponseSchema.parse(second.json()).id).toBe(took.id);
      expect(await f.reportsOf('admin')).toBe(stored + 1);
      // A different report at the limit is still 429.
      expect((await post({ projectId: P(2) }, 'admin')).statusCode).toBe(429);
      // Parallel: the same, both clicks in flight together at one slot left.
      await f.resetCounts('admin');
      created(await post({ projectId: P(2) }, 'admin'));
      created(await post({ projectId: P(2) }, 'admin'));
      const both = {
        projectId: P(2),
        context: 'project',
        description: text('Last slot, parallel'),
      };
      const codes = (await Promise.all([f.post(both, 'admin'), f.post(both, 'admin')]))
        .map((r) => r.statusCode)
        .sort();
      expect(codes).toEqual([200, 201]);
    });
  });

  it('a busy database (the per-user lock held past its 1 s lock_timeout) is 409 data_busy; nothing stored', async () => {
    await f.setSetting('data_issue.max_per_user_per_hour', 100);
    await f.setSetting('data_issue.max_per_user_per_day', 1000);
    const key = `nexus.data_issue.user:${f.userIds.viewer}`;
    await f.admin.query('SELECT pg_advisory_lock(hashtextextended($1::text, 0))', [key]);
    // The viewer needs a project to get as far as the lock.
    await f.admin.query(
      'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
      [P(2), GROUP(5)],
    );
    try {
      await f.waitForMe('viewer', (me) => (scopeOf(me) as string[]).includes(P(2)));
      const stored = await f.reportsOf('viewer');
      const res = await post({ projectId: P(2) }, 'viewer');
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ status: 409, code: 'data_busy' });
      expect(await f.reportsOf('viewer')).toBe(stored);
    } finally {
      await f.admin.query('SELECT pg_advisory_unlock(hashtextextended($1::text, 0))', [key]);
      await f.admin.query(
        'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
        [P(2), GROUP(5)],
      );
    }
  }, 30_000);

  it('repeated query parameters on mine are 422, not 500', async () => {
    for (const q of [
      '?limit=1&limit=2',
      '?cursor=a&cursor=b',
      `?from=${encodeURIComponent('2026-01-01T00:00:00.000Z')}&from=x`,
      '?from=%00',
    ]) {
      expect((await f.get(`/v1/data-issues/mine${q}`, 'site_user')).statusCode, q).toBe(422);
    }
  });

  it('no outgoing HTTP call during any of the above (the API never calls DATOMS)', () => {
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
