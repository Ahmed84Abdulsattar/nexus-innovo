import { Logger } from '@nestjs/common';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { buildingListSchema, type Building } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';
import {
  addBuilding,
  addLevel,
  addProject,
  KNOWN_DELIVERY,
  setSiteLayoutFlag,
} from './helpers/site-layout-fixture.js';

/**
 * P2-50b (Q616, Q673): how the buildings route reads the plan links and level guids the worker wrote, on a source
 * catalogue written here by hand, row by row (`bim.source_project`, `source_item`, `source_version`, `source_view`,
 * `floor_plan`), so each rule has its own edge:
 * - a link counts when its view's last-seen version is live and is the shown one or has a strictly greater number;
 *   the view's own `retired_at` is not a condition (review L1, N5);
 * - a version that is not read answers `not_read_yet`; a rollback (Q612) is not read until it is read again;
 * - a view the contract cannot carry as stored is left out (no kind, guid over 100, name over 255), and a
 *   `model_level_guid` over 100 is answered null;
 * - a retired file is not read at all (review N3);
 * - a caller out of scope gets 404.
 * Every name is made up.
 */
const SOURCE = 'autodesk_forma';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
const VIEWABLE_REF = { urn: 'dXJuOnRlc3Q', region: 'EMEA' };

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'plan links and level guids in the buildings answer (P2-50b, PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let A: string;
    let B: string;
    let sourceProject: string;
    let seq = 0;
    const tag = () => `${++seq}`;

    const one = async (text: string, values: unknown[]): Promise<string> =>
      (await admin.query<{ id: string }>(text, values)).rows[0]!.id;

    /** A tracked file of the source project, with its live versions; `read` sets `detail_read_at`. */
    const addFile = (): Promise<string> =>
      one(
        `INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, file_type, latest_version_no, tracked)
         VALUES ($1, $2, 'file', 'Tower.rvt', 'Tower.rvt', 'rvt', 1, true) RETURNING id`,
        [sourceProject, `urn:file-${tag()}`],
      );
    interface Version {
      id: string;
      externalId: string;
    }
    const addSourceVersion = async (
      file: string,
      no: number,
      opts: { read?: boolean; retired?: boolean } = {},
    ): Promise<Version> => {
      const externalId = `urn:version-${tag()}`;
      const id = await one(
        `INSERT INTO bim.source_version (source_item_id, external_id, version_no, detail_read_at, retired_at)
         VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END, CASE WHEN $5 THEN now() END) RETURNING id`,
        [file, externalId, no, opts.read ?? true, opts.retired ?? false],
      );
      return { id, externalId };
    };
    interface ViewInput {
      lastSeen: Version;
      guid?: string;
      name?: string;
      kind?: 'sheet' | 'view' | null;
    }
    const addView = (file: string, view: ViewInput): Promise<string> =>
      one(
        `INSERT INTO bim.source_view (source_item_id, external_id, name, kind, dimension, first_seen_version_id,
                                      last_seen_version_id)
         VALUES ($1, $2, $3, $4, '2d', $5, $5) RETURNING id`,
        [
          file,
          view.guid ?? `sheet-${tag()}`,
          view.name ?? 'A-100',
          view.kind === undefined ? 'sheet' : view.kind,
          view.lastSeen.id,
        ],
      );
    const link = async (projectId: string, level: string, file: string, view: string) => {
      await admin.query(
        `INSERT INTO bim.floor_plan (project_id, level_id, source_view_id, source_item_id) VALUES ($1, $2, $3, $4)`,
        [projectId, level, view, file],
      );
    };
    /** The model of a building, its file's model, and its current version showing `shown`. */
    const addModel = async (
      projectId: string,
      building: string,
      file: string,
      shown: Version,
      versionNo: number,
    ): Promise<{ modelId: string; versionId: string }> => {
      const fileExternalId = (
        await admin.query<{ external_id: string }>(
          `SELECT external_id FROM bim.source_item WHERE id = $1`,
          [file],
        )
      ).rows[0]!.external_id;
      const modelId = await one(
        `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
         VALUES ($1, $2, 'building', 'Tower', $3, $4) RETURNING id`,
        [projectId, building, SOURCE, fileExternalId],
      );
      const versionId = await one(
        `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                        status, ready_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'ready', now()) RETURNING id`,
        [
          modelId,
          projectId,
          versionNo,
          shown.externalId,
          KNOWN_DELIVERY,
          JSON.stringify(VIEWABLE_REF),
        ],
      );
      return { modelId, versionId };
    };
    const level = (building: string, name: string, sortOrder: number) =>
      addLevel(admin, building, { name, sortOrder, elevationM: sortOrder * 3 });

    const buildings = async (project: string, user = 'admin'): Promise<Building[]> => {
      const res = await t.get(`/v1/projects/${project}/buildings`, user);
      expect(res.statusCode, res.body).toBe(200);
      return buildingListSchema.parse(res.json()).items;
    };
    /** `[name, plan guid or null, planMissing]` per level of a building, in the answer's order. */
    const plansOf = async (buildingName: string) => {
      const b = (await buildings(A)).find((x) => x.name === buildingName);
      if (!b) throw new Error(`No building ${buildingName}`);
      return b.levels.map((l) => [l.name, l.plan?.viewableGuid ?? null, l.planMissing]);
    };
    const model = {} as Record<string, { modelId: string; versionId: string }>;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await setSiteLayoutFlag(admin, true);
      A = await addProject(admin, 'P2-50b plan project A');
      B = await addProject(admin, 'P2-50b plan project B');
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)`,
        [A, PM_GROUP],
      );
      sourceProject = await one(
        `INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name, project_id)
         VALUES ($1, 'urn:project-a', 'urn:hub', 'Source project A', $2) RETURNING id`,
        [SOURCE, A],
      );

      // "Rules": V1 and V2 live and read, V2 shown. One level per rule.
      {
        const b = await addBuilding(admin, A, 'Rules');
        const file = await addFile();
        const v1 = await addSourceVersion(file, 1);
        const v2 = await addSourceVersion(file, 2);
        model['rules'] = await addModel(A, b, file, v2, 2);
        const cases: [string, ViewInput][] = [
          ['Current', { lastSeen: v2, guid: 'sheet-current' }],
          ['Older only', { lastSeen: v1, guid: 'sheet-older' }],
          ['Three D', { lastSeen: v2, guid: 'view-3d' }],
          ['No kind', { lastSeen: v2, guid: 'sheet-no-kind', kind: null }],
          ['Long guid', { lastSeen: v2, guid: `g${'x'.repeat(100)}` }],
          ['Long name', { lastSeen: v2, guid: 'sheet-long-name', name: 'n'.repeat(256) }],
          ['Retired view', { lastSeen: v2, guid: 'sheet-retired-view' }],
          ['Edge sizes', { lastSeen: v2, guid: 'g'.repeat(100), name: 'n'.repeat(255) }],
        ];
        let order = 0;
        for (const [name, view] of cases) {
          const l = await level(b, name, ++order);
          await link(A, l, file, await addView(file, view));
        }
        await level(b, 'No link', ++order);
        // A 3D view: the link was made to it as a 2D view (the floor_plan guard allows no other), then the source
        // said 3D.
        await admin.query(
          `UPDATE bim.source_view SET dimension = '3d' WHERE source_item_id = $1 AND external_id = 'view-3d'`,
          [file],
        );
        await admin.query(
          `UPDATE bim.source_view SET retired_at = now()
            WHERE source_item_id = $1 AND external_id = 'sheet-retired-view'`,
          [file],
        );
        // The guids the level answer gives as stored, and one the contract cannot carry.
        await admin.query(
          `UPDATE core.level SET model_level_guid = CASE name WHEN 'Current' THEN 'lvl-current'
                                                              WHEN 'Older only' THEN $2 END
            WHERE building_id = $1 AND name IN ('Current', 'Older only')`,
          [b, `l${'x'.repeat(100)}`],
        );
      }

      // "Newer": V1 shown and read; V2 newer and live but not current (read in part: no detail_read_at), V3 newer,
      // read, and not current (its viewable failed, an unknown region): views last seen in either are plans of V1.
      {
        const b = await addBuilding(admin, A, 'Newer');
        const file = await addFile();
        const v1 = await addSourceVersion(file, 1);
        const v2 = await addSourceVersion(file, 2, { read: false });
        const v3 = await addSourceVersion(file, 3);
        model['newer'] = await addModel(A, b, file, v1, 1);
        await link(
          A,
          await level(b, 'Seen in V2', 1),
          file,
          await addView(file, { lastSeen: v2, guid: 'sheet-v2' }),
        );
        await link(
          A,
          await level(b, 'Seen in V3', 2),
          file,
          await addView(file, { lastSeen: v3, guid: 'sheet-v3' }),
        );
      }

      // "Same number": two live versions numbered 3 (Q615); the one shown is read. A view last seen in the other is
      // not in this one.
      {
        const b = await addBuilding(admin, A, 'Same number');
        const file = await addFile();
        const shown = await addSourceVersion(file, 3);
        const other = await addSourceVersion(file, 3);
        model['same'] = await addModel(A, b, file, shown, 3);
        await link(
          A,
          await level(b, 'Seen in the other 3', 1),
          file,
          await addView(file, { lastSeen: other, guid: 'sheet-other-3' }),
        );
      }

      // "Rollback" (Q612): V2 was taken away (retired), V1 is shown again and waits for its new read.
      {
        const b = await addBuilding(admin, A, 'Rollback');
        const file = await addFile();
        const v1 = await addSourceVersion(file, 1, { read: false });
        const v2 = await addSourceVersion(file, 2, { retired: true });
        model['rollback'] = await addModel(A, b, file, v1, 1);
        await link(
          A,
          await level(b, 'Seen in V2', 1),
          file,
          await addView(file, { lastSeen: v2, guid: 'sheet-v2-gone' }),
        );
        await level(b, 'No link', 2);
      }

      // "Not read": the shown version has no detail_read_at.
      {
        const b = await addBuilding(admin, A, 'Not read');
        const file = await addFile();
        const v1 = await addSourceVersion(file, 1, { read: false });
        model['notRead'] = await addModel(A, b, file, v1, 1);
        await level(b, 'L00', 1);
      }

      // "Retired file" (N3): the model's file was taken away at the source; its catalogue is not read.
      {
        const b = await addBuilding(admin, A, 'Retired file');
        const file = await addFile();
        const v1 = await addSourceVersion(file, 1);
        model['retiredFile'] = await addModel(A, b, file, v1, 1);
        await link(
          A,
          await level(b, 'L00', 1),
          file,
          await addView(file, { lastSeen: v1, guid: 'sheet-retired-file' }),
        );
        await admin.query(`UPDATE bim.source_item SET retired_at = now() WHERE id = $1`, [file]);
      }

      // Project B: a building with a level, granted to no limited role.
      await level(await addBuilding(admin, B, 'B building'), 'L00', 1);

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

    it('a link counts in the shown version; older, 3D and not carried views are left out, and say so once', async () => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const rules = (await buildings(A)).find((b) => b.name === 'Rules')!;
        expect(
          rules.levels.map((l) => [l.name, l.plan?.viewableGuid ?? null, l.planMissing]),
        ).toEqual([
          ['Current', 'sheet-current', null],
          ['Older only', null, 'no_2d_view_for_level'],
          ['Three D', null, 'no_2d_view_for_level'],
          ['No kind', null, 'no_2d_view_for_level'],
          ['Long guid', null, 'no_2d_view_for_level'],
          ['Long name', null, 'no_2d_view_for_level'],
          // The view's own retired_at is not a condition (L1): the live link, last seen in the shown version, is.
          ['Retired view', 'sheet-retired-view', null],
          // The longest guid and name the contract takes pass.
          ['Edge sizes', 'g'.repeat(100), null],
          ['No link', null, 'no_2d_view_for_level'],
        ]);
        expect(rules.levels[0]!.plan).toEqual({
          modelId: model['rules']!.modelId,
          versionId: model['rules']!.versionId,
          viewableGuid: 'sheet-current',
          name: 'A-100',
          role: '2d',
          kind: 'sheet',
        });
        // A guid over 100 characters is answered null, never cut.
        expect(rules.levels.map((l) => l.modelLevelGuid).slice(0, 3)).toEqual([
          'lvl-current',
          null,
          null,
        ]);
        // The three views the contract cannot carry are logged, by level id and field names, never a value.
        const lines = warn.mock.calls.map((c) => String(c[0]));
        const ids = (names: string[]) =>
          rules.levels.filter((l) => names.includes(l.name)).map((l) => l.id);
        for (const levelId of ids(['No kind', 'Long guid', 'Long name'])) {
          expect(lines.filter((l) => l.includes(levelId))).toHaveLength(1);
        }
        for (const levelId of ids(['Current', 'Older only', 'Three D', 'Edge sizes'])) {
          expect(lines.some((l) => l.includes(levelId))).toBe(false);
        }
        expect(lines.some((l) => l.includes('n'.repeat(20)) || l.includes('x'.repeat(20)))).toBe(
          false,
        );
        // Once an hour per level: a second read logs nothing new.
        const before = warn.mock.calls.length;
        await buildings(A);
        expect(warn.mock.calls.length).toBe(before);
      } finally {
        warn.mockRestore();
      }
    });

    it('a view last seen in a newer live version is a plan of the shown one, read or not, current or not', async () => {
      expect(await plansOf('Newer')).toEqual([
        ['Seen in V2', 'sheet-v2', null],
        ['Seen in V3', 'sheet-v3', null],
      ]);
      const plan = (await buildings(A)).find((b) => b.name === 'Newer')!.levels[0]!.plan;
      expect(plan).toMatchObject({
        modelId: model['newer']!.modelId,
        versionId: model['newer']!.versionId,
      });
    });

    it('a view last seen in another version with the same number is not a plan (Q615)', async () => {
      expect(await plansOf('Same number')).toEqual([
        ['Seen in the other 3', null, 'no_2d_view_for_level'],
      ]);
    });

    it('after a rollback the shown version is not read yet, and no guid of the version taken away is answered', async () => {
      expect(await plansOf('Rollback')).toEqual([
        ['Seen in V2', null, 'not_read_yet'],
        ['No link', null, 'not_read_yet'],
      ]);
    });

    it('a version that is not read answers not_read_yet', async () => {
      expect(await plansOf('Not read')).toEqual([['L00', null, 'not_read_yet']]);
    });

    it('a retired file is not read: its links and its read mark are not used (N3)', async () => {
      expect(await plansOf('Retired file')).toEqual([['L00', null, 'not_read_yet']]);
    });

    it('a caller out of scope gets 404; in scope it gets the same plans as an admin', async () => {
      expect((await t.get(`/v1/projects/${B}/buildings`, 'project_manager')).statusCode).toBe(404);
      expect((await t.get(`/v1/projects/${A}/buildings`, 'viewer')).statusCode).toBe(404);
      const pm = await buildings(A, 'project_manager');
      expect(pm).toEqual(await buildings(A));
      // An all-projects caller reads project B, which has no model: its level says so.
      const b = (await buildings(B)).find((x) => x.name === 'B building')!;
      expect(b.levels.map((l) => [l.plan, l.planMissing])).toEqual([[null, 'no_model']]);
    });
  },
);
