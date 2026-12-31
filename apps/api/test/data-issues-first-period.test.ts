import { deviceCardSchema } from '@nexus/shared';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFixture,
  DAY,
  type Fixture,
  GROUP,
  HOUR,
  P,
  problemBody,
  scopeOf,
  type UserKey,
} from './qa-di-03-fixture.js';

/**
 * Q143 (answered 2026-12-15, option b): `POST /v1/data-issues` takes a time from before the asset's first project
 * period, only for the asset's first project and only while the asset has never left it: the rule by which the screens
 * show those values (`openPeriodOwnsSql`). Everything Q110 decided stays: a moved asset is reportable by the new
 * project only from the move on, a retired or unassigned asset never. Every refusal is the one 404.
 *
 * A = P1 (project manager), B = P5 (site user). The admin and leadership see both. The viewer sees nothing unless a
 * test grants it a project, and has no telemetry.history.
 */
const A = P(1);
const B = P(5);
const NO_SUCH = '99999999-0000-4000-8000-0000000000aa';
const T0 = Math.floor(Date.now() / 1000) * 1000;
/** Epoch ms of `days` before the test started. */
const ago = (days: number): number => T0 - days * DAY;
const iso = (ms: number): string => new Date(ms).toISOString();

type Period = [project: string, from: number, to: number | null];

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q143: a data issue about a time before the first project period',
  () => {
    let f: Fixture;
    let n = 0;
    let notFound = '';

    /** An asset with exactly these periods (days ago), in the project of the open one (none: unassigned). */
    async function assetWith(name: string, periods: Period[]): Promise<string> {
      const open = periods.find(([, , to]) => to === null);
      const id = await f.addAsset({ project: open?.[0] ?? null, name });
      await f.admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
      for (const [project, from, to] of periods) {
        await f.admin.query(
          `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
           VALUES ($1, $2, $3, $4)`,
          [id, project, iso(ago(from)), to === null ? null : iso(ago(to))],
        );
      }
      return id;
    }

    const report = (projectId: string, assetId: string, user: UserKey, from: number, to?: number) =>
      f.post(
        {
          projectId,
          assetId,
          context: 'device_card',
          description: `First period #${++n}`,
          dataFrom: iso(from),
          ...(to === undefined ? {} : { dataTo: iso(to) }),
        },
        user,
      );

    /** 201, or a 404 whose body is byte-equal to the 404 of an unknown asset. */
    async function expectReport(
      ok: boolean,
      projectId: string,
      assetId: string,
      user: UserKey,
      from: number,
      to?: number,
    ): Promise<void> {
      const res = await report(projectId, assetId, user, from, to);
      const label = `${user} ${iso(from)}${to === undefined ? '' : ` to ${iso(to)}`}`;
      expect(res.statusCode, `${label}: ${res.body}`).toBe(ok ? 201 : 404);
      if (!ok) expect(problemBody(res), label).toBe(notFound);
    }

    const withViewerIn = async (projectId: string, run: () => Promise<void>): Promise<void> => {
      await f.admin.query(
        'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
        [projectId, GROUP(5)],
      );
      try {
        await f.waitForMe('viewer', (me) => {
          const s = scopeOf(me);
          return s !== 'all' && s.includes(projectId);
        });
        const me = (await f.get('/v1/me', 'viewer')).json<{ permissions: string[] }>();
        expect(me.permissions).not.toContain('telemetry.history');
        await run();
      } finally {
        await f.admin.query(
          'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
          [projectId, GROUP(5)],
        );
        await f.waitForMe('viewer', (me) => scopeOf(me).length === 0);
      }
    };

    beforeAll(async () => {
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      await f.setSetting('data_issue.max_per_user_per_hour', 100);
      await f.setSetting('data_issue.max_per_user_per_day', 1000);
      const res = await report(A, NO_SUCH, 'project_manager', ago(1));
      expect(res.statusCode).toBe(404);
      notFound = problemBody(res);
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });

    it('first project: any time up to now, to the millisecond around the start, and a chart range across it', async () => {
      const id = await assetWith('First', [[A, 10, null]]);
      const start = ago(10);
      for (const user of ['project_manager', 'admin', 'leadership'] as const) {
        for (const at of [start - 20 * DAY, start - 1, start, start + 1, ago(1)]) {
          await expectReport(true, A, id, user, at);
        }
        await expectReport(true, A, id, user, start - 5 * DAY, start - 4 * DAY);
        await expectReport(true, A, id, user, start - 5 * DAY, start);
        await expectReport(true, A, id, user, start - 5 * DAY, start + DAY);
        // Never for another project, which nobody's first project is.
        await expectReport(false, B, id, user, start - DAY);
      }
      // A user of B only: neither project.
      await expectReport(false, A, id, 'site_user', start - DAY);
      await expectReport(false, B, id, 'site_user', start - DAY);
    });

    it('first project without telemetry.history: the same, because the device card shows those values', async () => {
      const first = await assetWith('Viewer first', [[A, 10, null]]);
      const moved = await assetWith('Viewer moved', [
        [A, 30, 10],
        [B, 10, null],
      ]);
      const back = await assetWith('Viewer back', [
        [A, 30, 20],
        [B, 20, 10],
        [A, 10, null],
      ]);
      await withViewerIn(A, async () => {
        await expectReport(true, A, first, 'viewer', ago(40));
        await expectReport(true, A, first, 'viewer', ago(1));
        for (const at of [ago(40), ago(15), ago(1)]) {
          await expectReport(false, A, moved, 'viewer', at);
        }
        for (const at of [ago(40), ago(25), ago(15), ago(10) - 1]) {
          await expectReport(false, A, back, 'viewer', at);
        }
        await expectReport(true, A, back, 'viewer', ago(10));
      });
    });

    it('a moved asset: the new project from the move on only, the old project its own period only', async () => {
      const id = await assetWith('Moved', [
        [A, 30, 10],
        [B, 10, null],
      ]);
      const move = ago(10);
      for (const user of ['site_user', 'admin'] as const) {
        // B: never before the move, so never before the asset's first period either.
        for (const at of [ago(40), ago(30), ago(20), move - 1]) {
          await expectReport(false, B, id, user, at);
        }
        for (const at of [move, move + 1, ago(1)]) await expectReport(true, B, id, user, at);
        await expectReport(false, B, id, user, move - 1, move + HOUR);
        await expectReport(false, B, id, user, ago(40), ago(1));
        await expectReport(true, B, id, user, move, ago(1));
      }
      for (const user of ['project_manager', 'admin'] as const) {
        // A: its period as before (Q110); the time before it no longer, as no screen shows it.
        for (const at of [ago(40), ago(30) - 1]) await expectReport(false, A, id, user, at);
        for (const at of [ago(30), ago(20), move - 1]) await expectReport(true, A, id, user, at);
        for (const at of [move, ago(1)]) await expectReport(false, A, id, user, at);
        await expectReport(false, A, id, user, ago(40), ago(20));
        await expectReport(true, A, id, user, ago(30), move);
      }
      // Each user on the other project.
      await expectReport(false, A, id, 'site_user', ago(40));
      await expectReport(false, B, id, 'project_manager', ago(40));
    });

    it('a gap between two periods: the gap and the time before the first one are never reportable', async () => {
      const same = await assetWith('Gap, same project', [
        [A, 30, 20],
        [A, 10, null],
      ]);
      const other = await assetWith('Gap, other project', [
        [A, 30, 20],
        [B, 10, null],
      ]);
      for (const at of [ago(40), ago(30) - 1, ago(20), ago(15), ago(10) - 1]) {
        await expectReport(false, A, same, 'project_manager', at);
        await expectReport(false, A, other, 'project_manager', at);
        await expectReport(false, B, other, 'site_user', at);
        await expectReport(false, B, other, 'admin', at);
      }
      for (const at of [ago(30), ago(20) - 1, ago(10)]) {
        await expectReport(true, A, same, 'project_manager', at);
      }
      await expectReport(true, B, other, 'site_user', ago(10));
    });

    it('an asset moved back to its first project: no time before its first period, nor of the other project', async () => {
      const id = await assetWith('Back', [
        [A, 30, 20],
        [B, 20, 10],
        [A, 10, null],
      ]);
      for (const user of ['project_manager', 'admin'] as const) {
        for (const at of [ago(40), ago(30) - 1, ago(20), ago(15), ago(10) - 1]) {
          await expectReport(false, A, id, user, at);
        }
        for (const at of [ago(30), ago(20) - 1, ago(10), ago(1)]) {
          await expectReport(true, A, id, user, at);
        }
      }
      await expectReport(false, B, id, 'site_user', ago(40));
      await expectReport(true, B, id, 'site_user', ago(15));
      await expectReport(false, A, id, 'site_user', ago(40));
    });

    it('retired and unassigned assets stay 404 for every time, the admin included; a retired project is the admin only', async () => {
      const retired = await assetWith('Retired', [[A, 10, null]]);
      await f.admin.query('UPDATE core.asset SET retired_at = now() WHERE id = $1', [retired]);
      const never = await assetWith('Never assigned', []);
      const left = await assetWith('Taken out', [[A, 30, 10]]);
      for (const user of ['project_manager', 'admin', 'leadership'] as const) {
        for (const at of [ago(40), ago(20), ago(1)]) {
          for (const id of [retired, never, left]) await expectReport(false, A, id, user, at);
        }
      }
      const inRetired = await assetWith('In a retired project', [[P(4), 10, null]]);
      await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [P(4)]);
      try {
        await expectReport(true, P(4), inRetired, 'admin', ago(40));
        await expectReport(false, P(4), inRetired, 'project_manager', ago(40));
        await expectReport(false, P(4), inRetired, 'leadership', ago(40));
      } finally {
        await f.admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [P(4)]);
      }
    });

    it('the periods the database trigger writes: first assigned after it last reported, then moved', async () => {
      // Seen 60 days ago with no project, assigned to A now: A's period starts when the asset was first seen.
      const id = await f.addAsset({ project: null, name: 'Assigned late' });
      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [id, A]);
      await expectReport(true, A, id, 'project_manager', ago(30));
      await expectReport(true, A, id, 'project_manager', ago(90));
      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [id, B]);
      await expectReport(false, B, id, 'site_user', ago(90));
      await expectReport(false, A, id, 'project_manager', ago(90));
      await expectReport(true, A, id, 'project_manager', ago(30));
    });

    it('one rule with the screens: the card shows the last values exactly when their time can be reported', async () => {
      const scenarios: [string, Period[], string, UserKey][] = [
        ['first', [[A, 10, null]], A, 'project_manager'],
        ['moved', [[A, 30, 10], [B, 10, null]], B, 'site_user'], // prettier-ignore
        ['gap', [[A, 30, 20], [A, 10, null]], A, 'project_manager'], // prettier-ignore
        ['back', [[A, 30, 20], [B, 20, 10], [A, 10, null]], A, 'project_manager'], // prettier-ignore
      ];
      const shownAt: Record<string, number[]> = {};
      for (const [name, periods, project, user] of scenarios) {
        const id = await assetWith(`Screens ${name}`, periods);
        for (const [days, at] of [
          [40, ago(40)],
          [15, ago(15)],
          [10.1, ago(10) - 1],
          [10, ago(10)],
          [1, ago(1)],
        ] as const) {
          await f.admin.query(
            `INSERT INTO telemetry.latest_packet (asset_id, ts, received_at, values, values_ts)
             VALUES ($1, now(), now(), '{"di_hz": 50}', $2)
             ON CONFLICT (asset_id) DO UPDATE SET values_ts = EXCLUDED.values_ts`,
            [id, iso(at)],
          );
          const res = await f.get(`/v1/assets/${id}`, user);
          expect(res.statusCode).toBe(200);
          const { valuesTs } = deviceCardSchema.parse(res.json()).latest;
          if (valuesTs !== null) {
            expect(valuesTs).toBe(iso(at));
            (shownAt[name] ??= []).push(days);
          }
          await expectReport(valuesTs !== null, project, id, user, at);
        }
      }
      expect(shownAt).toEqual({
        first: [40, 15, 10.1, 10, 1],
        moved: [10, 1],
        gap: [10, 1],
        back: [10, 1],
      });
    });

    it('a parameter is checked as before: the one 422 when the asset never reported it', async () => {
      const id = await assetWith('Parameter', [[A, 10, null]]);
      await f.reports(id, [await f.addParameter('DG Set', 'di_first')]);
      const send = (parameterKey: string) =>
        f.post(
          {
            projectId: A,
            assetId: id,
            parameterKey,
            context: 'device_card',
            description: `First period #${++n}`,
            dataFrom: iso(ago(40)),
          },
          'project_manager',
        );
      expect((await send('di_first')).statusCode).toBe(201);
      const refused = await send('di_never');
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toMatchObject({
        errors: [{ path: 'parameterKey', message: 'Parameter not available for this asset.' }],
      });
    });
  },
);
