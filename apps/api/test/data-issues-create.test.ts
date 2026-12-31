import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  cleanDataIssueText,
  createDataIssueResponseSchema,
  myDataIssuePageSchema,
  type CreateDataIssueResponse,
  type MyDataIssuePage,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * DI-03 (plan docs/sprints/Q64-data-issue.md section 3; ADR 0016): POST /v1/data-issues and GET /v1/data-issues/mine
 * against a real database, signed in as the five demo users:
 *   admin (all projects, admin.projects.manage), leadership (all projects), project_manager (P1..P4),
 *   site_user (P2, P5), viewer (no project).
 * A = P1 (project manager only), B = P5 (site user only), C = P2 (both), R = P3 (project manager; retired here).
 * The tests run in order: the limit tests count the reports of the tests before them.
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const A = sample(1);
const B = sample(5);
const C = sample(2);
const R = sample(3);
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const HOUR = 3_600_000;
const DAY = 86_400_000;

type Injected = Awaited<ReturnType<NestFastifyApplication['inject']>>;

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'data issues: create and mine (PostgreSQL)',
  () => {
    let db: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    let tokens: Record<string, string>;
    let now: Date;
    const asset: Record<string, string> = {};
    const userIds: Record<string, string> = {};
    let moveAt: Date;
    let counter = 0;

    const auth = (user: string | null) =>
      user === null ? {} : { authorization: `Bearer ${tokens[user]}` };
    const post = (payload: unknown, user: string | null = 'project_manager'): Promise<Injected> =>
      app.inject({
        method: 'POST',
        url: '/v1/data-issues',
        headers: auth(user),
        payload: payload as never,
      });
    const get = (url: string, user: string | null = 'project_manager'): Promise<Injected> =>
      app.inject({ method: 'GET', url, headers: auth(user) });
    /** A distinct description each time, so the duplicate guard never joins two tests' reports. */
    const text = (label = 'Value looks wrong'): string => `${label} #${++counter}`;
    /** The problem body without its per-request correlationId: what must be byte-equal between cases. */
    const body = (res: Injected): string => {
      const b = res.json<Record<string, unknown>>();
      delete b['correlationId'];
      return JSON.stringify(b);
    };
    const created = (res: Injected): CreateDataIssueResponse => {
      expect(res.statusCode, res.body).toBe(201);
      return createDataIssueResponseSchema.parse(res.json());
    };
    const mine = async (user: string, query = ''): Promise<MyDataIssuePage> => {
      const res = await get(`/v1/data-issues/mine${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return myDataIssuePageSchema.parse(res.json());
    };
    const setSetting = async (key: string, value: unknown): Promise<void> => {
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(value)],
      );
    };
    const reportsOf = async (user: string): Promise<number> => {
      const { rows } = await admin.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM events.data_issue WHERE reported_by = $1',
        [userIds[user]],
      );
      return rows[0]?.n ?? -1;
    };
    /** Waits until /v1/me shows the change (the access cache is cleared by NOTIFY nexus_access). */
    const waitForMe = async (user: string, done: (me: Record<string, unknown>) => boolean) => {
      for (let i = 0; i < 100; i += 1) {
        const res = await get('/v1/me', user);
        if (res.statusCode === 200 && done(res.json())) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`access change not seen for ${user}`);
    };

    beforeAll(async () => {
      db = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(db.adminUrl);
      admin = new pg.Client({ connectionString: db.adminUrl });
      await admin.connect();
      ({ app, tokens } = await createDbApp(db.adminUrl));
      const nowRow = await admin.query<{ t: Date }>(`SELECT date_trunc('second', now()) AS t`);
      now = new Date((nowRow.rows[0] as { t: Date }).t);
      // Generous limits for every test but the limit tests (which set the production values themselves).
      await setSetting('data_issue.max_per_user_per_hour', 100);
      await setSetting('data_issue.max_per_user_per_day', 1000);
      await setSetting('privacy.location_reviewed_category_ids', ['18']);
      await setSetting('privacy.location_withheld_category_ids', ['67']);

      let n = 0;
      const addAsset = async (a: {
        project: string | null;
        name: string;
        kind?: string;
        typeName?: string;
        typeId?: string;
        retired?: boolean;
      }): Promise<string> => {
        const created = new Date(now.getTime() - 60 * DAY).toISOString();
        const { rows } = await admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                                 created_at, first_seen_at, retired_at)
         VALUES ($1, $2, $3, 'datoms', $4, $5, $6, $7, $7, $8) RETURNING id`,
          [
            a.project,
            a.kind ?? 'physical',
            a.name,
            `di-asset-${++n}`,
            a.typeName ?? 'DG Set',
            a.typeId ?? '18',
            created,
            a.retired ? now.toISOString() : null,
          ],
        );
        return (rows[0] as { id: string }).id;
      };
      asset['A'] = await addAsset({ project: A, name: 'DG A' });
      asset['A_withheld'] = await addAsset({
        project: A,
        name: 'Car A',
        typeName: 'Car',
        typeId: '67',
      });
      asset['A_site'] = await addAsset({ project: A, name: 'Site meter A', kind: 'site_metric' });
      asset['A_retired'] = await addAsset({ project: A, name: 'Old DG A', retired: true });
      asset['B'] = await addAsset({ project: B, name: 'DG B' });
      asset['unassigned'] = await addAsset({ project: null, name: 'Loose DG' });
      asset['moved'] = await addAsset({ project: A, name: 'DG moved A to B' });

      // The move: A until moveAt, B from moveAt (history stays with A, docs/08 section 4).
      moveAt = new Date(now.getTime() - 10 * DAY);
      await admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [asset['moved'], B]);
      await admin.query(
        `UPDATE core.asset_project_period SET valid_to = $3 WHERE asset_id = $1 AND project_id = $2`,
        [asset['moved'], A, moveAt.toISOString()],
      );
      await admin.query(
        `UPDATE core.asset_project_period SET valid_from = $3
        WHERE asset_id = $1 AND project_id = $2 AND valid_to IS NULL`,
        [asset['moved'], B, moveAt.toISOString()],
      );
      // A's period starts 5 days before the move, so a key last seen 20 days before it was never seen in A.
      await admin.query(
        `UPDATE core.asset_project_period SET valid_from = $3 WHERE asset_id = $1 AND project_id = $2`,
        [asset['moved'], A, new Date(moveAt.getTime() - 5 * DAY).toISOString()],
      );

      // The dictionary (DG Set and Car) and what each asset reports (telemetry.asset_parameter).
      const param = async (typeName: string, key: string, hidden = false): Promise<number> => {
        const { rows } = await admin.query<{ id: number }>(
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, is_hidden)
         VALUES ('datoms', $1, $2, $3, $4) RETURNING id`,
          [typeName, key, `Name of ${key}`, hidden],
        );
        return (rows[0] as { id: number }).id;
      };
      const reports = async (assetId: string | undefined, ids: number[]): Promise<void> => {
        for (const id of ids) {
          await admin.query(
            `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at)
         VALUES ($1, $2, now() - interval '400 days')`,
            [assetId, id],
          );
        }
      };
      const dgHz = await param('DG Set', 'di_hz');
      const dgHidden = await param('DG Set', 'di_secret', true);
      const dgLat = await param('DG Set', 'latitude');
      const carHz = await param('Car', 'di_hz');
      const carLat = await param('Car', 'latitude');
      await param('DG Set', 'di_not_reported');
      await reports(asset['A'], [dgHz, dgHidden, dgLat]);
      await reports(asset['A_withheld'], [carHz, carLat]);
      await reports(asset['A_site'], [dgHz]);
      await reports(asset['moved'], [dgHz]);
      // First seen before A's period and last seen after it: A's own history shows that it was reported there (Q70).
      await admin.query(
        `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
         VALUES ($1, date_trunc('day', $2::timestamptz AT TIME ZONE 'Asia/Dubai') AT TIME ZONE 'Asia/Dubai',
                 '{"di_hz": {"min": 50, "max": 50, "avg": 50, "last": 50, "n": 1}}', 1)`,
        [asset['moved'], new Date(moveAt.getTime() - 3 * DAY).toISOString()],
      );
      const dgOld = await param('DG Set', 'di_old');
      await admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, last_seen_at, first_seen_at)
         VALUES ($1, $2, $3, $3)`,
        [asset['moved'], dgOld, new Date(moveAt.getTime() - 20 * DAY).toISOString()],
      );

      for (const u of ['admin', 'leadership', 'project_manager', 'site_user', 'viewer']) {
        userIds[u] = (await get('/v1/me', u)).json<{ id: string }>().id;
      }

      // A report on R while it is active; then R is retired.
      created(
        await post({ projectId: R, context: 'project', description: text('Before retiring') }),
      );
      await admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await admin?.end();
      await db?.drop();
    });

    describe('POST /v1/data-issues', () => {
      it('stores a report for an in-scope asset and parameter: 201, no-store, reporter from the token', async () => {
        const res = await post({
          projectId: A,
          assetId: asset['A'],
          parameterKey: 'di_hz',
          dataFrom: new Date(now.getTime() - HOUR).toISOString(),
          context: 'device_card',
          description: 'Frequency reads 0 while the set runs',
        });
        const r = created(res);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(r.status).toBe('open');
        const { rows } = await admin.query(
          `SELECT project_id, asset_id, parameter_key, context, description, reported_by, status, data_from, data_to
           FROM events.data_issue WHERE id = $1`,
          [r.id],
        );
        expect(rows[0]).toMatchObject({
          project_id: A,
          asset_id: asset['A'],
          parameter_key: 'di_hz',
          context: 'device_card',
          description: 'Frequency reads 0 while the set runs',
          reported_by: userIds['project_manager'],
          status: 'open',
          data_to: null,
        });
        expect(new Date(r.reportedAt).getTime()).toBeGreaterThan(now.getTime() - 60_000);
      });

      it('writes one audit row in the same transaction, with the strict details and never the description', async () => {
        const description = text('Audit me');
        const r = created(
          await post({ projectId: A, assetId: asset['A'], context: 'equipment', description }),
        );
        const { rows } = await admin.query<{
          user_id: string;
          target_type: string;
          target_id: string;
          details: Record<string, unknown>;
        }>(
          `SELECT user_id, target_type, target_id, details FROM audit.log
          WHERE action = 'data_issue.reported' AND target_id = $1`,
          [r.id],
        );
        expect(rows).toHaveLength(1);
        const row = rows[0];
        expect(row?.user_id).toBe(userIds['project_manager']);
        expect(row?.target_type).toBe('data_issue');
        const { actor, ...details } = row?.details ?? {};
        expect(details).toEqual({
          projectId: A,
          assetId: asset['A'],
          parameterKey: null,
          context: 'equipment',
        });
        expect(actor).toBeDefined();
        expect(JSON.stringify(row?.details)).not.toContain('Audit me');
      });

      it('a failed audit write stores nothing (500, the report rolls back)', async () => {
        await admin.query(`CREATE FUNCTION pg_temp_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action = 'data_issue.reported' THEN RAISE EXCEPTION 'audit down'; END IF; RETURN NEW; END $$`);
        await admin.query(`CREATE TRIGGER di_fail_audit BEFORE INSERT ON audit.log
        FOR EACH ROW EXECUTE FUNCTION pg_temp_fail_audit()`);
        try {
          const before = await reportsOf('project_manager');
          const res = await post({ projectId: A, context: 'project', description: text('Lost') });
          expect(res.statusCode).toBe(500);
          expect(await reportsOf('project_manager')).toBe(before);
        } finally {
          await admin.query('DROP TRIGGER di_fail_audit ON audit.log');
          await admin.query('DROP FUNCTION pg_temp_fail_audit()');
        }
      });

      it('every 404 has one body: unknown, out-of-scope and retired project; invisible, unknown, unassigned and retired asset', async () => {
        const cases: [string, unknown, string][] = [
          ['unknown project', { projectId: NO_SUCH }, 'project_manager'],
          ['out-of-scope project', { projectId: B }, 'project_manager'],
          ['retired project', { projectId: R }, 'project_manager'],
          ['retired project, leadership', { projectId: R }, 'leadership'],
          ['viewer has no project', { projectId: A }, 'viewer'],
          ['asset of another project', { projectId: A, assetId: asset['B'] }, 'project_manager'],
          ['asset of another project, admin', { projectId: A, assetId: asset['B'] }, 'admin'],
          ['unknown asset', { projectId: A, assetId: NO_SUCH }, 'project_manager'],
          ['unassigned asset', { projectId: A, assetId: asset['unassigned'] }, 'admin'],
          ['retired asset', { projectId: A, assetId: asset['A_retired'] }, 'project_manager'],
          ['moved asset, no time', { projectId: A, assetId: asset['moved'] }, 'project_manager'],
        ];
        const bodies = new Set<string>();
        for (const [label, extra, user] of cases) {
          const res = await post(
            { ...(extra as object), context: 'device_card', description: text(label) },
            user,
          );
          expect(res.statusCode, label).toBe(404);
          bodies.add(body(res));
        }
        expect([...bodies]).toEqual([
          JSON.stringify({
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            detail: 'Not found.',
          }),
        ]);
      });

      it('an all-projects admin may report on a retired project; leadership may not (the /trend rule)', async () => {
        created(
          await post({ projectId: R, context: 'project', description: text('Retired') }, 'admin'),
        );
        expect(
          (await post({ projectId: R, context: 'project', description: text() }, 'leadership'))
            .statusCode,
        ).toBe(404);
      });

      it('accepts a site_metric asset (ADR 0009: this is not an equipment list)', async () => {
        created(
          await post({
            projectId: A,
            assetId: asset['A_site'],
            parameterKey: 'di_hz',
            context: 'energy',
            description: text('Box 3'),
          }),
        );
      });

      it('Box 2 and Box 3 reports are two reports, stored and listed with their own context (Q152); "project" still works', async () => {
        const description = text('Same words, another box');
        const contexts = ['equipment_box', 'energy_box', 'project'] as const;
        const ids = [];
        for (const context of contexts)
          ids.push(created(await post({ projectId: A, context, description }, 'leadership')).id);
        expect(new Set(ids).size).toBe(3);
        const { items } = await mine('leadership');
        expect(ids.map((id) => items.find((item) => item.id === id)?.context)).toEqual(contexts);
        expect((await post({ projectId: A, context: 'box_9', description })).statusCode).toBe(422);
      });

      it('a moved asset: A users report on A time, B users on B time (asset_project_period)', async () => {
        const before = new Date(moveAt.getTime() - DAY).toISOString();
        const after = new Date(moveAt.getTime() + DAY).toISOString();
        const send = (projectId: string, user: string, dataFrom?: string, dataTo?: string) =>
          post(
            {
              projectId,
              assetId: asset['moved'],
              ...(dataFrom !== undefined ? { dataFrom } : {}),
              ...(dataTo !== undefined ? { dataTo } : {}),
              context: 'explorer',
              description: text('Moved'),
            },
            user,
          );
        const justBefore = new Date(moveAt.getTime() - HOUR).toISOString();
        // A's user (project manager, holds telemetry.history): a time inside A's period works; after the move,
        // across it, or with no time (the asset is in B now) it does not (Q110, Ahmed 2026-12-14).
        created(await send(A, 'project_manager', before));
        created(await send(A, 'project_manager', before, justBefore)); // a chart range inside A's period
        expect((await send(A, 'project_manager', before, after)).statusCode).toBe(404); // across the move
        expect((await send(A, 'project_manager', after)).statusCode).toBe(404);
        expect((await send(A, 'project_manager')).statusCode).toBe(404);
        // B's user (site user): from the move on, and now; never before the move (Q110 (1)).
        created(await send(B, 'site_user', after));
        created(await send(B, 'site_user'));
        created(await send(B, 'site_user', after, new Date(Date.now()).toISOString()));
        expect((await send(B, 'site_user', before)).statusCode).toBe(404);
        expect((await send(B, 'site_user', before, after)).statusCode).toBe(404);
        // A retired asset is 404 under every rule, also with a time in its project's period (Q110 (2)).
        const retired = await post({
          projectId: A,
          assetId: asset['A_retired'],
          dataFrom: before,
          context: 'explorer',
          description: text('Retired asset history'),
        });
        expect(retired.statusCode).toBe(404);
        // Someone who sees neither project gets 404 for both.
        expect((await send(A, 'viewer', before)).statusCode).toBe(404);
      });

      it('a past period needs telemetry.history: without it, only the current project and its open period (QA O1)', async () => {
        await admin.query(
          'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
          [A, '00000000-0000-4000-8000-00000000a005'],
        );
        try {
          await waitForMe('viewer', (me) =>
            (me['projectScope'] as { projectIds: string[] }).projectIds.includes(A),
          );
          const me = (await get('/v1/me', 'viewer')).json<{ permissions: string[] }>();
          expect(me.permissions).not.toContain('telemetry.history');
          const send = (assetId: string | undefined, dataFrom?: string) =>
            post(
              {
                projectId: A,
                assetId,
                ...(dataFrom !== undefined ? { dataFrom } : {}),
                context: 'explorer',
                description: text('Viewer'),
              },
              'viewer',
            );
          // The moved asset's past period in A is not named for the viewer: 404, like an unknown asset.
          expect(
            (await send(asset['moved'], new Date(moveAt.getTime() - DAY).toISOString())).statusCode,
          ).toBe(404);
          // An asset in A now: without a time, and with a time in its current period.
          created(await send(asset['A']));
          created(await send(asset['A'], new Date(now.getTime() - HOUR).toISOString()));
          // A is the asset's first project, so it also owns the time before its period began (Q143;
          // data-issues-first-period.test.ts).
          created(await send(asset['A'], new Date(now.getTime() - 61 * DAY).toISOString()));
        } finally {
          await admin.query(
            'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
            [A, '00000000-0000-4000-8000-00000000a005'],
          );
          await waitForMe(
            'viewer',
            (me) => (me['projectScope'] as { projectIds: string[] }).projectIds.length === 0,
          );
        }
      });

      it('through a past period, a parameter must have been seen since that period began (security L2)', async () => {
        const send = (parameterKey: string) =>
          post({
            projectId: A,
            assetId: asset['moved'],
            parameterKey,
            dataFrom: new Date(moveAt.getTime() - DAY).toISOString(),
            context: 'explorer',
            description: text('Past key'),
          });
        created(await send('di_hz')); // in the daily rollups of A's period
        const old = await send('di_old'); // last seen 20 days before the move, before A's period began
        expect(old.statusCode).toBe(422);
        expect(old.json()).toMatchObject({
          errors: [{ path: 'parameterKey', message: 'Parameter not available for this asset.' }],
        });
      });

      it('every parameter refusal has one 422 body: not reported, unknown, hidden, position key of a withheld category', async () => {
        const cases: [string, string, string][] = [
          ['in the dictionary, not reported by the asset', asset['A'] ?? '', 'di_not_reported'],
          ['unknown key', asset['A'] ?? '', 'no_such_key'],
          ['hidden', asset['A'] ?? '', 'di_secret'],
          ['position key, withheld category', asset['A_withheld'] ?? '', 'latitude'],
        ];
        const bodies = new Set<string>();
        for (const [label, assetId, parameterKey] of cases) {
          const res = await post({
            projectId: A,
            assetId,
            parameterKey,
            context: 'device_card',
            description: text(label),
          });
          expect(res.statusCode, label).toBe(422);
          bodies.add(body(res));
        }
        expect([...bodies]).toEqual([
          JSON.stringify({
            type: 'about:blank',
            title: 'Unprocessable Entity',
            status: 422,
            detail: 'The request did not pass validation.',
            errors: [{ path: 'parameterKey', message: 'Parameter not available for this asset.' }],
          }),
        ]);
        // The same position key on a reviewed category is fine, and so is another key of the withheld one.
        created(
          await post({
            projectId: A,
            assetId: asset['A'],
            parameterKey: 'latitude',
            context: 'device_card',
            description: text('Position'),
          }),
        );
        created(
          await post({
            projectId: A,
            assetId: asset['A_withheld'],
            parameterKey: 'di_hz',
            context: 'device_card',
            description: text('Car value'),
          }),
        );
      });

      it('refuses with 422 any server-set or unknown field (strict body); identity never comes from the body', async () => {
        const base = { projectId: A, context: 'project', description: text('Strict') };
        for (const extra of [
          { reportedBy: userIds['admin'] },
          { reported_by: userIds['admin'] },
          { resolvedBy: userIds['admin'] },
          { resolved_by: userIds['admin'] },
          { status: 'resolved' },
          { resolvedAt: now.toISOString() },
          { resolutionNote: 'done' },
          { reportedAt: now.toISOString() },
          { id: NO_SUCH },
        ]) {
          const res = await post({ ...base, ...extra });
          expect(res.statusCode, JSON.stringify(extra)).toBe(422);
        }
        expect(await reportsOf('admin')).toBe(1); // only the retired-project report above
      });

      it('validates the rest of the body (422)', async () => {
        const bad: [string, unknown][] = [
          ['parameterKey without assetId', { projectId: A, parameterKey: 'di_hz' }],
          ['dataTo without dataFrom', { projectId: A, dataTo: now.toISOString() }],
          [
            'dataTo before dataFrom',
            {
              projectId: A,
              dataFrom: now.toISOString(),
              dataTo: new Date(now.getTime() - HOUR).toISOString(),
            },
          ],
          [
            'more than 400 days',
            {
              projectId: A,
              dataFrom: new Date(now.getTime() - 401 * DAY).toISOString(),
              dataTo: now.toISOString(),
            },
          ],
          ['in the future', { projectId: A, dataFrom: new Date(Date.now() + HOUR).toISOString() }],
          ['unknown context', { projectId: A, context: 'portfolio' }],
          ['not a uuid', { projectId: 'P1' }],
        ];
        for (const [label, payload] of bad) {
          const res = await post({
            context: 'project',
            description: text(label),
            ...(payload as object),
          });
          expect(res.statusCode, label).toBe(422);
        }
      });

      it('stores hostile text cleaned; refuses 1,001 characters, 21 lines and text that is empty after cleaning', async () => {
        const raw =
          '  \u202Eevil\u200B report\u0000\r\nline two\tend\u{E0041}\u2066!\u2069 \uFEFF  ';
        const r = created(await post({ projectId: A, context: 'project', description: raw }));
        const { rows } = await admin.query<{ description: string }>(
          'SELECT description FROM events.data_issue WHERE id = $1',
          [r.id],
        );
        expect(rows[0]?.description).toBe('evil report\nline two end!');
        expect(rows[0]?.description).toBe(cleanDataIssueText(raw));

        created(await post({ projectId: A, context: 'project', description: 'a'.repeat(1000) }));
        const tooLong = await post({
          projectId: A,
          context: 'project',
          description: 'b'.repeat(1001),
        });
        expect(tooLong.statusCode).toBe(422);
        const lines = Array.from({ length: 21 }, (_, i) => `line ${i}`).join('\n');
        expect(
          (await post({ projectId: A, context: 'project', description: lines })).statusCode,
        ).toBe(422);
        const invisible = '\u200B\u200C\u202E \u2066\n\uFEFF';
        expect(
          (await post({ projectId: A, context: 'project', description: invisible })).statusCode,
        ).toBe(422);
      });

      it('the same report again within 60 s returns the existing one (200), stores and audits nothing new', async () => {
        const payload = {
          projectId: A,
          assetId: asset['A'],
          parameterKey: 'di_hz',
          context: 'device_card',
          description: text('Twice'),
        };
        const first = created(await post(payload));
        const before = await reportsOf('project_manager');
        // A double click: the description differs only by what cleaning removes.
        const again = await post({
          ...payload,
          description: '\u200B' + payload.description + ' ',
        });
        expect(again.statusCode).toBe(200);
        expect(again.headers['cache-control']).toBe('no-store');
        expect(createDataIssueResponseSchema.parse(again.json())).toEqual(first);
        expect(await reportsOf('project_manager')).toBe(before);
        const { rows } = await admin.query(
          `SELECT 1 FROM audit.log WHERE action = 'data_issue.reported' AND target_id = $1`,
          [first.id],
        );
        expect(rows).toHaveLength(1);
        // Another user, parameter, text, context or data time is a new report (security I4, QA O2).
        created(await post({ ...payload, parameterKey: undefined }));
        created(await post({ ...payload, description: `${payload.description}!` }));
        created(await post({ ...payload, context: 'asset_panel' }));
        const at = new Date(now.getTime() - HOUR).toISOString();
        created(await post({ ...payload, dataFrom: at }));
        const sameTime = await post({ ...payload, dataFrom: at });
        expect(sameTime.statusCode).toBe(200);
        created(
          await post({ ...payload, dataFrom: at, dataTo: new Date(now.getTime()).toISOString() }),
        );
        created(
          await post(
            { ...payload, context: 'project', assetId: undefined, parameterKey: undefined },
            'leadership',
          ),
        );
      });

      it('the 11th report in an hour is 429 data_issue_rate_limited with Retry-After; nothing is stored', async () => {
        await setSetting('data_issue.max_per_user_per_hour', 10);
        await setSetting('data_issue.max_per_user_per_day', 30);
        try {
          const already = await reportsOf('site_user'); // the moved-asset test stored 3
          for (let i = already; i < 10; i += 1) {
            created(
              await post(
                { projectId: C, context: 'project', description: text('Burst') },
                'site_user',
              ),
            );
          }
          const res = await post(
            { projectId: C, context: 'project', description: text('Burst') },
            'site_user',
          );
          expect(res.statusCode).toBe(429);
          expect(res.headers['content-type']).toContain('application/problem+json');
          const retryAfter = Number(res.headers['retry-after']);
          expect(retryAfter).toBeGreaterThanOrEqual(3000);
          expect(retryAfter).toBeLessThanOrEqual(3600);
          expect(res.json()).toMatchObject({ status: 429, code: 'data_issue_rate_limited' });
          expect(await reportsOf('site_user')).toBe(10);
          // A double click on the report that took the last slot gets that report (200): the duplicate guard comes
          // before the limits (Q111, Ahmed 2026-12-14).
          const last = (await mine('site_user', '?limit=1')).items[0];
          const resend = await post(
            { projectId: C, context: 'project', description: last?.description },
            'site_user',
          );
          expect(resend.statusCode).toBe(200);
          expect(resend.json<{ id: string }>().id).toBe(last?.id);
          expect(await reportsOf('site_user')).toBe(10);
          // The daily limit: lower it under what the user sent today.
          await setSetting('data_issue.max_per_user_per_hour', 100);
          await setSetting('data_issue.max_per_user_per_day', 10);
          const day = await post(
            { projectId: C, context: 'project', description: text('Day') },
            'site_user',
          );
          expect(day.statusCode).toBe(429);
          expect(Number(day.headers['retry-after'])).toBeGreaterThan(3600);
          expect(Number(day.headers['retry-after'])).toBeLessThanOrEqual(86_400);
          expect(day.json()).toMatchObject({ code: 'data_issue_rate_limited' });
          expect(await reportsOf('site_user')).toBe(10);
        } finally {
          await setSetting('data_issue.max_per_user_per_hour', 100);
          await setSetting('data_issue.max_per_user_per_day', 1000);
        }
      });

      it('two concurrent requests at the limit: exactly one is stored (advisory lock)', async () => {
        const already = await reportsOf('leadership');
        await setSetting('data_issue.max_per_user_per_hour', already + 1);
        try {
          const results = await Promise.all(
            [1, 2, 3].map((i) =>
              post(
                { projectId: A, context: 'project', description: text(`Race ${i}`) },
                'leadership',
              ),
            ),
          );
          expect(results.map((r) => r.statusCode).sort()).toEqual([201, 429, 429]);
          expect(await reportsOf('leadership')).toBe(already + 1);
        } finally {
          await setSetting('data_issue.max_per_user_per_hour', 100);
        }
      });

      it("a burst of 20 POSTs from one user never holds the pool: another user's GET /v1/projects stays under 1 s (security L3)", async () => {
        const burst = Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            post(
              { projectId: A, context: 'project', description: text(`Burst ${i}`) },
              'leadership',
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 10));
        const started = Date.now();
        const projects = await get('/v1/projects', 'site_user');
        const took = Date.now() - started;
        expect(projects.statusCode).toBe(200);
        expect(took).toBeLessThan(1_000);
        const codes = (await burst).map((r) => r.statusCode);
        // Each is stored, limited, or (after waiting 1 s for the per-user lock) 409 data_busy; never a 500.
        expect(codes.every((c) => c === 201 || c === 429 || c === 409)).toBe(true);
        expect(codes).toContain(201);
      });

      it('the per-user lock waits at most 1 s (lock_timeout), then 409 data_busy; nothing stored', async () => {
        const key = `nexus.data_issue.user:${userIds['leadership']}`;
        await admin.query('SELECT pg_advisory_lock(hashtextextended($1::text, 0))', [key]);
        try {
          const stored = await reportsOf('leadership');
          const started = Date.now();
          const res = await post(
            { projectId: A, context: 'project', description: text('Held') },
            'leadership',
          );
          const took = Date.now() - started;
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ code: 'data_busy' });
          expect(took).toBeGreaterThanOrEqual(900);
          expect(took).toBeLessThan(4_000);
          expect(await reportsOf('leadership')).toBe(stored);
        } finally {
          await admin.query('SELECT pg_advisory_unlock(hashtextextended($1::text, 0))', [key]);
        }
      });

      it('the 1 s lock_timeout also covers the insert: a project row held FOR UPDATE gives 409 data_busy, nothing stored (security N3)', async () => {
        const holder = new pg.Client({ connectionString: db.adminUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM core.project WHERE id = $1 FOR UPDATE', [A]);
          const stored = await reportsOf('leadership');
          const started = Date.now();
          const res = await post(
            { projectId: A, context: 'project', description: text('Row held') },
            'leadership',
          );
          const took = Date.now() - started;
          expect(res.statusCode).toBe(409);
          expect(res.json()).toMatchObject({ code: 'data_busy' });
          expect(took).toBeGreaterThanOrEqual(900);
          expect(took).toBeLessThan(4_000);
          expect(await reportsOf('leadership')).toBe(stored);
        } finally {
          await holder.query('ROLLBACK');
          await holder.end();
        }
      });

      it('needs a token (401) and data_issue.report (403, default deny)', async () => {
        expect(
          (await post({ projectId: A, context: 'project', description: text() }, null)).statusCode,
        ).toBe(401);
        expect((await get('/v1/data-issues/mine', null)).statusCode).toBe(401);
        await admin.query(
          `DELETE FROM access.role_permission WHERE role_code = 'viewer' AND permission_key = 'data_issue.report'`,
        );
        try {
          await waitForMe(
            'viewer',
            (me) => !(me['permissions'] as string[]).includes('data_issue.report'),
          );
          expect(
            (await post({ projectId: A, context: 'project', description: text() }, 'viewer'))
              .statusCode,
          ).toBe(403);
          expect((await get('/v1/data-issues/mine', 'viewer')).statusCode).toBe(403);
        } finally {
          await admin.query(
            `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('viewer', 'data_issue.report')`,
          );
          await waitForMe('viewer', (me) =>
            (me['permissions'] as string[]).includes('data_issue.report'),
          );
        }
      });
    });

    describe('GET /v1/data-issues/mine', () => {
      it("lists only the caller's own reports, newest first, as stored; never the resolver", async () => {
        const page = await mine('project_manager', '?limit=100');
        const { rows } = await admin.query<{ id: string }>(
          `SELECT d.id FROM events.data_issue d JOIN core.project p ON p.id = d.project_id
          WHERE d.reported_by = $1 AND p.retired_at IS NULL ORDER BY d.reported_at DESC, d.id DESC`,
          [userIds['project_manager']],
        );
        expect(page.items.map((i) => i.id)).toEqual(rows.map((r) => r.id));
        expect(page.nextCursor).toBeNull();
        const first = page.items.find(
          (i) => i.description === 'Frequency reads 0 while the set runs',
        );
        expect(first).toMatchObject({
          project: { id: A, name: 'Sample project 01' },
          asset: { id: asset['A'], name: 'DG A' },
          parameter: { key: 'di_hz', displayName: 'Name of di_hz' },
          context: 'device_card',
          status: 'open',
          resolvedAt: null,
          resolutionNote: null,
          dataTo: null,
        });
        for (const item of page.items) {
          expect(Object.keys(item)).not.toContain('resolvedBy');
          expect(Object.keys(item)).not.toContain('reporter');
        }
        // Another user's reports are never in the list.
        const site = await mine('site_user', '?limit=100');
        expect(site.items.length).toBe(10);
        expect(site.items.every((i) => !page.items.some((p) => p.id === i.id))).toBe(true);
        expect((await mine('viewer')).items).toEqual([]);
      });

      it('shows a resolved report with its time and note, but not who resolved it', async () => {
        const page = await mine('project_manager', '?limit=1');
        const id = page.items[0]?.id;
        await admin.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'Sensor replaced'
          WHERE id = $1`,
          [id, userIds['admin']],
        );
        const item = (await mine('project_manager', '?limit=1')).items[0];
        expect(item?.status).toBe('resolved');
        expect(item?.resolutionNote).toBe('Sensor replaced');
        expect(item?.resolvedAt).not.toBeNull();
        expect(JSON.stringify(item)).not.toContain(userIds['admin'] ?? 'x');
      });

      it('pages with a keyset cursor bound to the window', async () => {
        const all = (await mine('project_manager', '?limit=100')).items.map((i) => i.id);
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const page: MyDataIssuePage = await mine(
            'project_manager',
            `?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
          );
          seen.push(...page.items.map((i) => i.id));
          cursor = page.nextCursor;
        } while (cursor !== null);
        expect(seen).toEqual(all);
        const page = await mine('project_manager', '?limit=1');
        const other = await get(
          `/v1/data-issues/mine?limit=1&cursor=${page.nextCursor}&from=${new Date(now.getTime() - DAY).toISOString()}`,
        );
        expect(other.statusCode).toBe(422);
        expect((await get('/v1/data-issues/mine?cursor=garbage')).statusCode).toBe(422);
      });

      it("a hand-made cursor naming another user's report still returns only the caller's reports (security I1)", async () => {
        const first = await mine('project_manager', '?limit=1');
        expect(first.nextCursor).not.toBeNull();
        const decoded = JSON.parse(
          Buffer.from(first.nextCursor ?? '', 'base64url').toString(),
        ) as Record<string, string>;
        const { rows } = await admin.query<{ id: string; at: string }>(
          `SELECT id, to_char(reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
             FROM events.data_issue WHERE reported_by = $1 ORDER BY reported_at DESC LIMIT 1`,
          [userIds['site_user']],
        );
        const other = rows[0];
        const forged = Buffer.from(
          JSON.stringify({ ...decoded, a: other?.at, i: other?.id }),
        ).toString('base64url');
        const page = await mine('project_manager', `?limit=100&cursor=${forged}`);
        const own = await admin.query<{ id: string }>(
          'SELECT id FROM events.data_issue WHERE reported_by = $1',
          [userIds['project_manager']],
        );
        const ownIds = new Set(own.rows.map((r) => r.id));
        expect(page.items.length).toBeGreaterThan(0);
        expect(page.items.every((i) => ownIds.has(i.id))).toBe(true);
        expect(page.items.some((i) => i.id === other?.id)).toBe(false);
      });

      it('the default window ends at the database clock: a report sent a moment ago is listed (QA D1)', async () => {
        const r = created(
          await post({ projectId: A, context: 'project', description: text('Just now') }),
        );
        const page = await mine('project_manager', '?limit=1');
        expect(page.items[0]?.id).toBe(r.id);
        expect(Date.parse(page.window.to)).toBeGreaterThan(Date.parse(r.reportedAt));
      });

      it('takes a window on reportedAt: default 90 days, at most 400, from before to', async () => {
        const page = await mine('project_manager');
        expect(Date.parse(page.window.to) - Date.parse(page.window.from)).toBe(90 * DAY);
        const future = new Date(Date.now() + HOUR).toISOString();
        const later = await mine(
          'project_manager',
          `?from=${new Date(Date.now() + 60_000).toISOString()}&to=${future}`,
        );
        expect(later.items).toEqual([]);
        const tooLong = `?from=${new Date(now.getTime() - 401 * DAY).toISOString()}&to=${now.toISOString()}`;
        expect((await get(`/v1/data-issues/mine${tooLong}`)).statusCode).toBe(422);
        const reversed = `?from=${now.toISOString()}&to=${new Date(now.getTime() - DAY).toISOString()}`;
        expect((await get(`/v1/data-issues/mine${reversed}`)).statusCode).toBe(422);
        expect((await get('/v1/data-issues/mine?limit=101')).statusCode).toBe(422);
      });

      it('hides reports of retired projects (all-projects admin excepted) and of projects the reporter lost', async () => {
        // The project manager's report on R (retired in beforeAll) is stored but not listed.
        const { rows } = await admin.query(
          'SELECT 1 FROM events.data_issue WHERE reported_by = $1 AND project_id = $2',
          [userIds['project_manager'], R],
        );
        expect(rows).toHaveLength(1);
        expect(
          (await mine('project_manager', '?limit=100')).items.some((i) => i.project.id === R),
        ).toBe(false);
        expect((await mine('admin', '?limit=100')).items.map((i) => i.project.id)).toEqual([R]);

        // The project manager loses A: its reports disappear from "mine" (default deny), the rows stay.
        const stored = await reportsOf('project_manager');
        await admin.query(
          `DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2`,
          [A, '00000000-0000-4000-8000-00000000a003'],
        );
        await waitForMe('project_manager', (me) => {
          const scope = me['projectScope'] as { projectIds: string[] };
          return !scope.projectIds.includes(A);
        });
        const after = await mine('project_manager', '?limit=100');
        expect(after.items.some((i) => i.project.id === A)).toBe(false);
        expect(await reportsOf('project_manager')).toBe(stored);
        // And it can no longer report on A.
        expect(
          (await post({ projectId: A, context: 'project', description: text() })).statusCode,
        ).toBe(404);
      });
    });

    it('the module never imports DATOMS code and never touches the DATOMS events tables', () => {
      const dir = fileURLToPath(new URL('../src/modules/data-issues/', import.meta.url));
      for (const file of readdirSync(dir)) {
        const source = readFileSync(`${dir}${file}`, 'utf8');
        expect(source, file).not.toMatch(/@nexus\/(datoms-client|connectors)/);
        expect(source, file).not.toMatch(/events\.(event|event_read|read_marker)\b/);
      }
    });
  },
);
