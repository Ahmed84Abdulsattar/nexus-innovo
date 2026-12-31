import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  EQUIPMENT_SORTS,
  equipmentPageSchema,
  type EquipmentItem,
  type EquipmentPage,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { setAccessMode } from './helpers/per-project-access.js';

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const P1 = sample(1); // project manager: yes; site user: no; viewer: no
const P2 = sample(2); // project manager: yes; site user: yes
const NO_SUCH = '99999999-0000-4000-8000-000000000001';

interface NewAsset {
  project: string | null;
  type?: string | null;
  kind?: 'physical' | 'site_metric';
  name: string;
  status?: string;
  /** Age of the newest packet in seconds; undefined = no packet at all. */
  ageSeconds?: number;
  make?: string;
  model?: string;
  serialNo?: string;
  ratedKva?: number;
  capacity?: string;
  ownership?: 'owned' | 'hired';
  info?: Record<string, unknown>;
  sourceTypeName?: string;
  lifecycle?: string;
  createdAt?: string;
  retired?: boolean;
  /** The asset's own DATOMS site (core.asset.source_site_id / source_site_name, Q67). */
  site?: { id: string | null; name: string | null };
}

describe.skipIf(testDatabaseAdminUrl === undefined)('S6-01 equipment API on PostgreSQL', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let api: DbApp;
  let counter = 0;
  const get = (url: string, user = 'admin') => api.get(url, user);

  async function addAsset(a: NewAsset): Promise<string> {
    const n = ++counter;
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                               source_type_name, make, model, serial_no, rated_kva, capacity, ownership,
                               asset_info, source_lifecycle_status, source_created_at, retired_at,
                               source_site_id, source_site_name)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, $4, 'sample', $5,
               $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15, CASE WHEN $16::boolean THEN now() END,
               $17, $18)
       RETURNING id`,
      [
        a.project,
        a.type ?? null,
        a.kind ?? 'physical',
        a.name,
        `ext-${n}`,
        a.sourceTypeName ?? null,
        a.make ?? null,
        a.model ?? null,
        a.serialNo ?? null,
        a.ratedKva ?? null,
        a.capacity ?? null,
        a.ownership ?? null,
        JSON.stringify(a.info ?? {}),
        a.lifecycle ?? null,
        a.createdAt ?? null,
        a.retired ?? false,
        a.site?.id ?? null,
        a.site?.name ?? null,
      ],
    );
    const id = (rows[0] as { id: string }).id;
    if (a.status !== undefined) {
      await admin.query(
        `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
         VALUES ($1, $2, now() - make_interval(mins => $3::int), now() - interval '1 hour')`,
        [id, a.status, n],
      );
    }
    if (a.ageSeconds !== undefined) {
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - make_interval(secs => $2::double precision), '{}'::jsonb)`,
        [id, a.ageSeconds],
      );
    }
    return id;
  }

  const list = async (url: string, user = 'admin'): Promise<EquipmentPage> => {
    const res = await get(url, user);
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
    return equipmentPageSchema.parse(res.json());
  };

  /** Every item, following the cursor with the given page size. */
  async function all(query: string, limit: number, user = 'admin'): Promise<EquipmentItem[]> {
    const items: EquipmentItem[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const page: EquipmentPage = await list(
        `/v1/projects/${P1}/equipment?${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`,
        user,
      );
      items.push(...page.items);
      if (!page.nextCursor) return items;
      cursor = page.nextCursor;
    }
    throw new Error('paging did not end');
  }

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await admin.query(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES
       ('sample', 'Running', 'running'), ('sample', 'Idle', 'idle'), ('sample', 'Off', 'off')`,
    );

    await addAsset({
      project: P1,
      type: 'tower_crane',
      name: 'Crane A',
      status: 'Running',
      ageSeconds: 10,
      make: 'Liebherr',
      model: '280 EC',
      serialNo: 'SN-1',
      ratedKva: 12.5,
      capacity: '12 t',
      ownership: 'owned',
      sourceTypeName: 'Tower Crane',
      lifecycle: 'active',
      createdAt: '2026-01-02T03:04:05Z',
      info: { kva: null, capacity: '12 t', phase: '3', nested: { a: [1, 2] }, make: 'Liebherr' },
      site: { id: '1270', name: 'GHAFWOODS' },
    });
    await addAsset({
      project: P1,
      type: 'tower_crane',
      name: 'Crane B',
      status: 'Idle',
      ageSeconds: 400,
      sourceTypeName: 'Tower Crane',
    });
    await addAsset({
      project: P1,
      type: 'tower_crane',
      name: 'Crane C',
      status: 'Running',
      ageSeconds: 30,
      sourceTypeName: 'Tower Crane',
    });
    await addAsset({
      project: P1,
      type: 'hoist',
      name: 'Hoist 100% test',
      status: 'Running',
      ageSeconds: 5,
    });
    await addAsset({ project: P1, type: 'forklift', name: 'Forklift nodata' });
    await addAsset({ project: P1, type: null, name: 'Untyped', status: 'Off', ageSeconds: 86_500 });
    await addAsset({
      project: P1,
      type: 'hoist',
      name: 'Hoist retired',
      status: 'Running',
      ageSeconds: 5,
      retired: true,
    });
    await addAsset({
      project: P1,
      kind: 'site_metric',
      name: 'Site record',
      sourceTypeName: 'SITE',
      ageSeconds: 5,
    });
    await addAsset({ project: P2, type: 'tower_crane', name: 'Other project crane' });
    await addAsset({ project: null, type: 'tower_crane', name: 'Unassigned crane' });
    await admin.query('ANALYZE');
    api = await createDbApp(testDb.adminUrl);
  }, 120_000);
  afterAll(async () => {
    await api?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  describe('content', () => {
    it('lists the physical, non-retired assets of the project and nothing else', async () => {
      const page = await list(`/v1/projects/${P1}/equipment`);
      expect(page.items.map((i) => i.name)).toEqual([
        'Crane A',
        'Crane B',
        'Crane C',
        'Forklift nodata',
        'Hoist 100% test',
        'Untyped',
      ]);
      expect(page.nextCursor).toBeNull();
    });

    it('carries the icon of the asset type as stored in core.asset_type (null without a type)', async () => {
      await admin.query(
        `UPDATE core.asset_type SET icon = 'crane-test-icon' WHERE code = 'tower_crane'`,
      );
      const crane = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`)).items[0];
      expect(crane).toMatchObject({ assetType: 'tower_crane', icon: 'crane-test-icon' });
      const all = (await list(`/v1/projects/${P1}/equipment?limit=500`)).items;
      for (const i of all.filter((a) => a.assetType === null)) expect(i.icon, i.name).toBeNull();
    });

    it('passes the nameplate, category name, lifecycle status and created time through as reported', async () => {
      const crane = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`)).items[0];
      expect(crane).toMatchObject({
        name: 'Crane A',
        assetType: 'tower_crane',
        categoryName: 'Tower Crane',
        lifecycleStatus: 'active',
        createdAt: '2026-01-02T03:04:05.000Z',
        // The asset's own DATOMS site as the catalogue sync stored it (Q67), not the project name.
        siteName: 'GHAFWOODS',
        nameplate: {
          make: 'Liebherr',
          model: '280 EC',
          serialNo: 'SN-1',
          ratedKva: 12.5,
          capacity: '12 t',
          // every asset_info key as stored: nulls, nested values and the keys that repeat the columns
          info: {
            kva: null,
            capacity: '12 t',
            phase: '3',
            nested: { a: [1, 2] },
            make: 'Liebherr',
          },
        },
      });
    });

    it('D21-07 (Q80): a deactivated asset stays in the table, with the lifecycle status as DATOMS reports it', async () => {
      await admin.query(
        `UPDATE core.asset SET source_lifecycle_status = 'inactive' WHERE name = 'Crane A'`,
      );
      try {
        const all = (await list(`/v1/projects/${P1}/equipment?limit=500`)).items;
        expect(all.find((i) => i.name === 'Crane A')).toMatchObject({
          lifecycleStatus: 'inactive',
        });
      } finally {
        await admin.query(
          `UPDATE core.asset SET source_lifecycle_status = 'active' WHERE name = 'Crane A'`,
        );
      }
    });

    it('a rated kVA the response cannot carry is null, never a failed page (the value stays in info)', async () => {
      await admin.query(`UPDATE core.asset SET rated_kva = 1e15 WHERE name = 'Crane A'`);
      try {
        const crane = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`)).items[0];
        expect(crane?.nameplate.ratedKva).toBeNull();
      } finally {
        await admin.query(`UPDATE core.asset SET rated_kva = 12.5 WHERE name = 'Crane A'`);
      }
    });

    it('returns nulls, not zeros or guesses, for what DATOMS did not send', async () => {
      const fork = (await list(`/v1/projects/${P1}/equipment?q=Forklift`)).items[0];
      expect(fork).toMatchObject({
        categoryName: null,
        siteName: null,
        lifecycleStatus: null,
        createdAt: null,
        statusSourceValue: null,
        statusDisplay: 'unknown',
        statusSince: null,
        lastPacketAt: null,
        stale: false,
        offline: false,
        nameplate: {
          make: null,
          model: null,
          serialNo: null,
          ratedKva: null,
          capacity: null,
          info: {},
        },
      });
    });

    it('returns the DATOMS status as stored plus its display bucket, and the freshness labels', async () => {
      const items = (await list(`/v1/projects/${P1}/equipment`)).items;
      const by = (name: string) => items.find((i) => i.name === name) as EquipmentItem;
      expect(by('Crane A')).toMatchObject({
        statusSourceValue: 'Running',
        statusDisplay: 'running',
        stale: false,
        offline: false,
      });
      expect(by('Crane A').statusSince).not.toBeNull();
      expect(by('Crane A').lastPacketAt).not.toBeNull();
      expect(by('Crane B')).toMatchObject({
        statusSourceValue: 'Idle',
        stale: true,
        offline: false,
      });
      expect(by('Untyped')).toMatchObject({ statusSourceValue: 'Off', stale: true, offline: true });
    });

    it('has no owned/hired field and no position or latest values', async () => {
      const res = await get(`/v1/projects/${P1}/equipment`);
      expect(res.body).not.toMatch(/ownership|owned|hired|latitude|longitude|"values"/i);
    });

    it('answers with Cache-Control: no-store', async () => {
      expect((await get(`/v1/projects/${P1}/equipment`)).headers['cache-control']).toBe('no-store');
    });
  });

  describe('filters', () => {
    const names = async (q: string): Promise<string[]> =>
      (await list(`/v1/projects/${P1}/equipment?${q}`)).items.map((i) => i.name);

    it('filters by type, category, status and name', async () => {
      expect(await names('type=tower_crane')).toEqual(['Crane A', 'Crane B', 'Crane C']);
      expect(await names('category=equipment&type=hoist')).toEqual(['Hoist 100% test']);
      expect(await names('status=Running')).toEqual(['Crane A', 'Crane C', 'Hoist 100% test']);
      expect(await names('q=crane')).toEqual(['Crane A', 'Crane B', 'Crane C']);
      expect(await names('type=tower_crane&status=Idle')).toEqual(['Crane B']);
    });

    it('takes % and _ in q literally', async () => {
      expect(await names('q=100%25')).toEqual(['Hoist 100% test']);
      expect(await names('q=%25')).toEqual(['Hoist 100% test']);
      expect(await names('q=Crane_A')).toEqual([]);
    });

    it('rejects a bad sort, limit and control characters with 422', async () => {
      for (const q of ['sort=owner', 'limit=0', 'limit=501', 'q=a%00b']) {
        expect((await get(`/v1/projects/${P1}/equipment?${q}`)).statusCode, q).toBe(422);
      }
    });
  });

  describe('sorting and keyset paging', () => {
    it('sorts by name, ascending and descending', async () => {
      const asc = (await all('sort=name', 500)).map((i) => i.id);
      const desc = (await all('sort=-name', 500)).map((i) => i.id);
      expect(desc).toEqual([...asc].reverse());
    });

    it('sorts by status and by last packet with unknown values last, in both directions', async () => {
      const byStatus = (await all('sort=status', 500)).map((i) => i.statusSourceValue);
      expect(byStatus).toEqual(['Idle', 'Off', 'Running', 'Running', 'Running', null]);
      const byStatusDesc = (await all('sort=-status', 500)).map((i) => i.statusSourceValue);
      expect(byStatusDesc).toEqual(['Running', 'Running', 'Running', 'Off', 'Idle', null]);
      const byPacket = (await all('sort=-lastPacket', 500)).map((i) => i.name);
      expect(byPacket[byPacket.length - 1]).toBe('Forklift nodata');
      expect(byPacket[0]).toBe('Hoist 100% test'); // newest packet
      const byPacketAsc = (await all('sort=lastPacket', 500)).map((i) => i.name);
      expect(byPacketAsc[0]).toBe('Untyped'); // oldest packet
      expect(byPacketAsc[byPacketAsc.length - 1]).toBe('Forklift nodata');
      const byType = (await all('sort=type', 500)).map((i) => i.assetType);
      expect(byType[byType.length - 1]).toBeNull();
    });

    it.each([...EQUIPMENT_SORTS])(
      'pages through every asset exactly once with sort=%s (cursor holds only an id)',
      async (sort) => {
        const whole = (await all(`sort=${sort}`, 500)).map((i) => i.id);
        expect(whole).toHaveLength(6);
        for (const size of [1, 2, 4]) {
          expect(
            (await all(`sort=${sort}`, size)).map((i) => i.id),
            `limit ${size}`,
          ).toEqual(whole);
        }
      },
    );

    it('the cursor holds only the id of the last item', async () => {
      const page = await list(`/v1/projects/${P1}/equipment?limit=2`);
      const decoded = JSON.parse(Buffer.from(page.nextCursor as string, 'base64url').toString());
      expect(decoded).toEqual({ i: page.items[1]?.id });
    });

    it('rejects a malformed cursor with 422', async () => {
      for (const cursor of ['x', Buffer.from('{"i":"nope"}').toString('base64url')]) {
        expect((await get(`/v1/projects/${P1}/equipment?cursor=${cursor}`)).statusCode).toBe(422);
      }
    });

    it('a cursor from another project returns an empty page, never that project data', async () => {
      const first = await list(`/v1/projects/${P1}/equipment?limit=1`);
      const res = await list(`/v1/projects/${P2}/equipment?limit=5&cursor=${first.nextCursor}`);
      expect(res.items).toEqual([]);
      expect(res.nextCursor).toBeNull();
    });
  });

  describe('scope, authentication and permission', () => {
    it('401 without a token', async () => {
      const res = await api.app.inject({ method: 'GET', url: `/v1/projects/${P1}/equipment` });
      expect(res.statusCode).toBe(401);
    });

    it('200 for a user who was never granted the project: every signed-in user sees it (ADR 0024)', async () => {
      const asAdmin = await list(`/v1/projects/${P1}/equipment`, 'admin');
      for (const user of ['site_user', 'viewer']) {
        expect((await get(`/v1/projects/${P1}/equipment`, user)).statusCode, user).toBe(200);
        const page = await list(`/v1/projects/${P1}/equipment`, user);
        expect(
          page.items.map((i) => i.id),
          user,
        ).toEqual(asAdmin.items.map((i) => i.id));
      }
    });

    it('404 for an unknown project and for an id that is not a UUID', async () => {
      expect((await get(`/v1/projects/${NO_SUCH}/equipment`)).statusCode).toBe(404);
      expect((await get('/v1/projects/not-a-uuid/equipment')).statusCode).toBe(404);
    });

    it('200 for every role, and a project lists only its own equipment', async () => {
      for (const user of ['admin', 'leadership', 'project_manager']) {
        expect((await get(`/v1/projects/${P1}/equipment`, user)).statusCode, user).toBe(200);
      }
      const p2 = await list(`/v1/projects/${P2}/equipment`, 'site_user');
      expect(p2.items.map((i) => i.name)).toEqual(['Other project crane']);
    });

    // L1: null for a user limited to the asset's project. Since ADR 0024 every role sees all projects, so all get it.
    it('siteName of a moved asset (its site is linked to another project): the name, for every role (all projects)', async () => {
      // Crane A is in P1 and reports site 1270, which is linked to P2: an admin moved it.
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'sample', '1270', 'auto_name')`,
        [P2],
      );
      try {
        const manager = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`, 'project_manager'))
          .items[0];
        expect(manager?.siteName).toBe('GHAFWOODS');
        const all = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`, 'admin')).items[0];
        expect(all?.siteName).toBe('GHAFWOODS');
      } finally {
        await admin.query(
          `DELETE FROM core.project_source WHERE source_system = 'sample' AND external_id = '1270'`,
        );
      }
    });

    it('siteName of an asset whose site is linked to its own project: shown, and still shown after the unlink (all projects)', async () => {
      await admin.query(
        `UPDATE core.asset SET source_site_id = 'p2-site', source_site_name = 'P2 SITE'
          WHERE name = 'Other project crane'`,
      );
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'sample', 'p2-site', 'auto_name')`,
        [P2],
      );
      try {
        const linked = (await list(`/v1/projects/${P2}/equipment`, 'site_user')).items[0];
        expect(linked?.siteName).toBe('P2 SITE');
        await admin.query(
          `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = 'p2-site'`,
        );
        // A user limited to P2 would get null here (L1); with all projects the name stays (ADR 0024).
        const unlinked = (await list(`/v1/projects/${P2}/equipment`, 'site_user')).items[0];
        expect(unlinked?.siteName).toBe('P2 SITE');
      } finally {
        await admin.query(`DELETE FROM core.project_source WHERE external_id = 'p2-site'`);
        await admin.query(
          `UPDATE core.asset SET source_site_id = NULL, source_site_name = NULL
            WHERE name = 'Other project crane'`,
        );
      }
    });

    it('a retired project is 404 for everyone', async () => {
      await admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [sample(4)]);
      try {
        expect((await get(`/v1/projects/${sample(4)}/equipment`)).statusCode).toBe(404);
      } finally {
        await admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [sample(4)]);
      }
    });
  });

  // The scope rules on PostgreSQL, with the roles limited to their projects again by data (ADR 0024).
  describe('per-project access (the way back, ADR 0024)', () => {
    const LIMITED = ['project_manager', 'site_user', 'viewer'];
    const getAs = (url: string, user: string) => api.get(url, user);
    beforeAll(() => setAccessMode(admin, 'per-project', getAs, LIMITED), 60_000);
    afterAll(() => setAccessMode(admin, 'open', getAs, LIMITED), 60_000);

    it('404 for a user whose scope excludes the project, and never an equipment name', async () => {
      for (const user of ['site_user', 'viewer']) {
        const res = await get(`/v1/projects/${P1}/equipment`, user);
        expect(res.statusCode, user).toBe(404);
        expect(res.body, user).not.toContain('Crane A');
      }
    });

    it('siteName of a moved asset (its site is linked to another project): null for a scoped user, the name for all projects (L1)', async () => {
      // Crane A is in P1 and reports site 1270, which is linked to P2: an admin moved it.
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'sample', '1270', 'auto_name')`,
        [P2],
      );
      try {
        const scoped = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`, 'project_manager'))
          .items[0];
        expect(scoped?.name).toBe('Crane A');
        expect(scoped?.siteName).toBeNull();
        const all = (await list(`/v1/projects/${P1}/equipment?q=Crane%20A`, 'admin')).items[0];
        expect(all?.siteName).toBe('GHAFWOODS');
      } finally {
        await admin.query(
          `DELETE FROM core.project_source WHERE source_system = 'sample' AND external_id = '1270'`,
        );
      }
    });

    it('siteName of an asset whose site is linked to its own project: shown to a scoped user, until unlinked (L1)', async () => {
      await admin.query(
        `UPDATE core.asset SET source_site_id = 'p2-site', source_site_name = 'P2 SITE'
          WHERE name = 'Other project crane'`,
      );
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'sample', 'p2-site', 'auto_name')`,
        [P2],
      );
      try {
        const linked = (await list(`/v1/projects/${P2}/equipment`, 'site_user')).items[0];
        expect(linked?.siteName).toBe('P2 SITE');
        await admin.query(
          `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = 'p2-site'`,
        );
        const unlinked = (await list(`/v1/projects/${P2}/equipment`, 'site_user')).items[0];
        expect(unlinked?.siteName).toBeNull();
      } finally {
        await admin.query(`DELETE FROM core.project_source WHERE external_id = 'p2-site'`);
        await admin.query(
          `UPDATE core.asset SET source_site_id = NULL, source_site_name = NULL
            WHERE name = 'Other project crane'`,
        );
      }
    });
  });
});
