import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { adminSourceSitePageSchema, type AdminSourceSite } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * QA of D21-06g `GET /v1/admin/source-sites`: cursor paging with equal names and nameless sites, every filter together,
 * `q` with the LIKE special characters, each pair of site state and link state, and `assetCount` while assets move.
 */
const SAMPLE = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;

describe.skipIf(testDatabaseAdminUrl === undefined)('QA D21-06g: GET /admin/source-sites', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let api: DbApp;

  const site = async (
    externalId: string,
    name: string | null = null,
    o: { retired?: boolean; sourceSystem?: string } = {},
  ): Promise<string> =>
    (
      await admin.query<{ id: string }>(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at, retired_at)
         VALUES ($1, $2, $3, now(), now(), CASE WHEN $4 THEN now() END) RETURNING id`,
        [o.sourceSystem ?? 'datoms', externalId, name, o.retired === true],
      )
    ).rows[0]!.id;
  const link = (
    externalId: string,
    projectId: string,
    o: { retired?: boolean; unlinked?: boolean } = {},
  ) =>
    admin.query(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, retired_at, unlinked_at)
       VALUES ($1, 'datoms', $2, 'auto_name', CASE WHEN $3 THEN now() END, CASE WHEN $4 THEN now() END)`,
      [projectId, externalId, o.retired === true, o.unlinked === true],
    );
  const list = async (params: Record<string, string> = {}) => {
    const res = await api.get(`/v1/admin/source-sites?${new URLSearchParams(params).toString()}`);
    expect(res.statusCode, res.body).toBe(200);
    return adminSourceSitePageSchema.parse(res.json());
  };
  const walk = async (params: Record<string, string>, limit: number) => {
    const items: AdminSourceSite[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Awaited<ReturnType<typeof list>> = await list({
        ...params,
        limit: String(limit),
        ...(cursor ? { cursor } : {}),
      });
      expect(page.items.length).toBeGreaterThan(0);
      items.push(...page.items);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 100);
    return { items, pages };
  };
  const ext = (items: AdminSourceSite[]) => items.map((i) => i.externalId);

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    api = await createDbApp(testDb.adminUrl, {
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '1000000',
    });
  }, 120_000);
  afterAll(async () => {
    await api?.app.close();
    await admin?.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM core.source_site');
    await admin.query(`DELETE FROM core.project_source WHERE source_system = 'datoms'`);
  });

  it('no site record yet: an empty page, not an error', async () => {
    expect(await list({ status: 'all' })).toEqual({ items: [], nextCursor: null });
  });

  describe('cursor paging', () => {
    it('equal names and nameless sites: every page size gives each site once, in one order', async () => {
      for (let i = 0; i < 5; i += 1) await site(`same-${i}`, 'Same name');
      for (let i = 0; i < 5; i += 1) await site(`none-${i}`);
      await site('c-1', 'same name');
      await site('c-2', 'Same name (2)');
      await site('c-3', 'O\'Brien "quoted" \\ 100%');
      await site('c-4', 'موقع العين');
      const all = (await list({ limit: '500' })).items;
      expect(all).toHaveLength(14);
      // Nameless last; inside equal names (and inside the nameless) by id.
      expect(all.slice(9).every((i) => i.name === null)).toBe(true);
      for (const group of [all.filter((i) => i.name === 'Same name'), all.slice(9)]) {
        expect(group).toHaveLength(5);
        expect(group.map((i) => i.id)).toEqual(group.map((i) => i.id).sort());
      }
      for (const limit of [1, 2, 3, 4, 7, 13, 14]) {
        const { items, pages } = await walk({}, limit);
        expect(ext(items), `limit ${limit}`).toEqual(ext(all));
        // A full last page has no cursor to an empty one.
        expect(pages, `limit ${limit}`).toBe(Math.ceil(14 / limit));
      }
    });

    it('filters hold on every page', async () => {
      for (let i = 0; i < 4; i += 1) {
        await site(`y-${i}`, 'Yard');
        await site(`r-${i}`, 'Yard', { retired: true });
        await site(`yard-none-${i}`);
        await site(`l-${i}`, 'Yard');
        await link(`l-${i}`, SAMPLE(1));
      }
      await site('other', 'Depot');
      const params = { status: 'active', linked: 'false', q: 'YARD' };
      const { items } = await walk(params, 3);
      expect(ext(items).sort()).toEqual(
        [0, 1, 2, 3].flatMap((i) => [`y-${i}`, `yard-none-${i}`]).sort(),
      );
    });

    const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const ID = '00000000-0000-4000-8000-000000000001';
    it.each([
      ['not base64 JSON', '%%%'],
      ['no id', cursorOf({ v: 'A' })],
      ['an id that is no uuid', cursorOf({ v: 'A', i: "1' OR '1'='1" })],
      ['a number as the name', cursorOf({ v: 5, i: ID })],
      ['a NUL character in the name', cursorOf({ v: 'A\u0000B', i: ID })],
    ])('a made-up cursor is 422, never a server error: %s', async (_name, cursor) => {
      await site('a', 'A');
      const res = await api.get(
        `/v1/admin/source-sites?${new URLSearchParams({ cursor }).toString()}`,
      );
      expect(res.statusCode, res.body).toBe(422);
    });

    it('pages on from a site whose name has the longest text the worker stores (500 characters)', async () => {
      // SITE_NAME_MAX_CHARS = 500 in packages/datoms-client; 3 bytes a character in UTF-8 here.
      await site('long', 'अ'.repeat(500));
      await site('nameless');
      const first = await list({ limit: '1' });
      expect(ext(first.items)).toEqual(['long']);
      const params = new URLSearchParams({ limit: '1', cursor: first.nextCursor! });
      const second = await api.get(`/v1/admin/source-sites?${params.toString()}`);
      expect(second.statusCode, second.body).toBe(200);
    });
  });

  it('q takes % _ and backslash literally, in the name and in the site id, alone and together', async () => {
    await site('pct', '50% done');
    await site('und_id', 'plain one');
    await site('bs', 'A\\B');
    await site('mix', '10\\%_x');
    await site('plain', 'AxB 50 done');
    const find = async (q: string) => ext((await list({ q })).items).sort();
    expect(await find('%')).toEqual(['mix', 'pct']);
    expect(await find('_')).toEqual(['mix', 'und_id']);
    expect(await find('\\')).toEqual(['bs', 'mix']);
    expect(await find('\\%')).toEqual(['mix']);
    expect(await find('\\%_X')).toEqual(['mix']);
    expect(await find('0%')).toEqual(['pct']);
    expect(await find('a\\b')).toEqual(['bs']);
    expect(await find('a_b')).toEqual([]);
    expect(await find('%%')).toEqual([]);
    expect(await find('\\\\')).toEqual([]);
  });

  describe('site state and link state', () => {
    // Every pair: the site active or retired; its link in force, in force but retired, unlinked, or none.
    beforeEach(async () => {
      for (const s of ['act', 'ret']) {
        for (const l of ['link', 'retlink', 'unlinked', 'none']) {
          await site(`${s}-${l}`, `${s} ${l}`, { retired: s === 'ret' });
          if (l === 'none') continue;
          await link(`${s}-${l}`, SAMPLE(1), {
            retired: l === 'retlink',
            unlinked: l === 'unlinked',
          });
        }
      }
    });

    it.each<[Record<string, string>, string[]]>([
      [{}, ['act-link', 'act-none', 'act-retlink', 'act-unlinked']],
      [{ linked: 'true' }, ['act-link', 'act-retlink']],
      [{ linked: 'false' }, ['act-none', 'act-unlinked']],
      [{ status: 'retired', linked: 'true' }, ['ret-link', 'ret-retlink']],
      [{ status: 'retired', linked: 'false' }, ['ret-none', 'ret-unlinked']],
      [{ status: 'all', linked: 'true' }, ['act-link', 'act-retlink', 'ret-link', 'ret-retlink']],
      [{ status: 'all', linked: 'true', q: 'RET-' }, ['ret-link', 'ret-retlink']],
    ])('%j gives %j', async (params, expected) => {
      expect(ext((await list(params)).items).sort()).toEqual(expected);
    });

    it('the site and its link carry their own retired time', async () => {
      const byId = new Map((await list({ status: 'all' })).items.map((i) => [i.externalId, i]));
      const at: unknown = expect.stringMatching(/Z$/);
      expect(byId.get('act-retlink')).toMatchObject({ retiredAt: null, link: { retiredAt: at } });
      expect(byId.get('ret-link')).toMatchObject({ retiredAt: at, link: { retiredAt: null } });
      expect(byId.get('ret-retlink')).toMatchObject({ retiredAt: at, link: { retiredAt: at } });
      expect(byId.get('ret-unlinked')).toMatchObject({ retiredAt: at, link: null });
    });

    it('a site with unlinked history and a new link is one row, with the new project', async () => {
      await site('moved', 'Moved');
      await link('moved', SAMPLE(1), { unlinked: true });
      await link('moved', SAMPLE(2), { unlinked: true });
      await link('moved', SAMPLE(3));
      const rows = (await list({ q: 'moved' })).items;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.link).toMatchObject({
        projectId: SAMPLE(3),
        projectName: 'Sample project 03',
      });
    });
  });

  it('assetCount follows the site the source reports: moved, retired, restored, site metrics, other sources', async () => {
    await site('from', 'From');
    await site('to', 'To');
    await site('from', 'Same id, other source', { sourceSystem: 'sample' });
    await link('from', SAMPLE(1));
    const asset = async (o: { kind?: string; projectId?: string; sourceSystem?: string } = {}) =>
      (
        await admin.query<{ id: string }>(
          `INSERT INTO core.asset (kind, name, project_id, source_system, external_id, source_site_id)
           VALUES ($1, 'qa asset', $2, $3, 'qa-' || gen_random_uuid(), 'from') RETURNING id`,
          [o.kind ?? 'physical', o.projectId ?? null, o.sourceSystem ?? 'datoms'],
        )
      ).rows[0]!.id;
    const counts = async () =>
      Object.fromEntries(
        (await list({ status: 'all' })).items.map((i) => [
          `${i.sourceSystem}:${i.externalId}`,
          i.assetCount,
        ]),
      );
    const a = await asset({ projectId: SAMPLE(1) });
    const b = await asset({ projectId: SAMPLE(1) });
    await asset();
    await asset({ kind: 'site_metric', projectId: SAMPLE(1) });
    await asset({ sourceSystem: 'sample' });
    const start = { 'datoms:from': 3, 'datoms:to': 0, 'sample:from': 1 };
    expect(await counts()).toEqual(start);
    // An admin moves an asset to another project: the source still reports it on the same site.
    await admin.query(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, [a, SAMPLE(2)]);
    expect(await counts()).toEqual(start);
    // The source reports it on another site.
    await admin.query(`UPDATE core.asset SET source_site_id = 'to' WHERE id = $1`, [a]);
    expect(await counts()).toEqual({ ...start, 'datoms:from': 2, 'datoms:to': 1 });
    await admin.query(`UPDATE core.asset SET retired_at = now() WHERE id = $1`, [b]);
    expect(await counts()).toEqual({ ...start, 'datoms:from': 1, 'datoms:to': 1 });
    await admin.query(`UPDATE core.asset SET retired_at = NULL WHERE id = $1`, [b]);
    await admin.query(`UPDATE core.asset SET source_site_id = NULL WHERE id = $1`, [a]);
    expect(await counts()).toEqual({ ...start, 'datoms:from': 2 });
  });
});
