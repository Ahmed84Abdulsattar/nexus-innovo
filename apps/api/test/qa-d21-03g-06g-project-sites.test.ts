import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminLinkTodoConfirmResultSchema,
  adminProjectSchema,
  adminProjectSourceSchema,
  adminProjectSourcesSchema,
  projectDetailSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * QA of D21-06g: a site that moves between projects through the real admin routes (link, unlink, link elsewhere, link
 * back). At each step: what each role sees in `sourceSites`, and what the admin link rows carry. Seeded scope:
 * project_manager sees samples 1 to 4, site_user 2 and 5, viewer none; admin and leadership all.
 */
const SAMPLE = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
/** Sample 1 is in project_manager's scope only, sample 5 in site_user's only. */
const FROM = SAMPLE(1);
const TO = SAMPLE(5);
const SITE = 'qa-ext-777001';

describe.skipIf(testDatabaseAdminUrl === undefined)('QA D21-06g: a site that moves', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let api: DbApp;
  let siteRecordId = '';
  const linkIds: string[] = [];

  const post = (url: string, payload: object) =>
    api.app.inject({
      method: 'POST',
      url: `/v1${url}`,
      headers: { authorization: `Bearer ${api.tokens['admin']}` },
      payload,
    });
  const linkTo = async (projectId: string) => {
    const res = await post(`/admin/projects/${projectId}/sources`, {
      sourceSystem: 'datoms',
      externalId: SITE,
    });
    expect(res.statusCode, res.body).toBe(201);
    const link = adminProjectSourceSchema.parse(res.json());
    linkIds.push(link.id);
    return link;
  };
  const unlink = async (projectId: string, linkId: string) => {
    const res = await post(`/admin/projects/${projectId}/sources/${linkId}/unlink`, {});
    expect(res.statusCode, res.body).toBe(200);
    return res;
  };
  const sourcesOf = async (projectId: string) => {
    const res = await api.get(`/v1/admin/projects/${projectId}/sources`);
    expect(res.statusCode, res.body).toBe(200);
    return adminProjectSourcesSchema
      .parse(res.json())
      .items.filter((s) => s.sourceSystem === 'datoms');
  };
  /** The site names each role sees on the project page (its seeded `sample` link left out), or the status. */
  const seenBy = async (projectId: string) => {
    const out: Record<string, number | string[]> = {};
    for (const user of ['admin', 'leadership', 'project_manager', 'site_user', 'viewer']) {
      const res = await api.get(`/v1/projects/${projectId}`, user);
      if (res.statusCode !== 200) {
        expect(res.body, user).not.toContain('Moving site');
        out[user] = res.statusCode;
        continue;
      }
      const sites = projectDetailSchema.parse(res.json()).sourceSites!;
      // Three keys only (the source's name since Q180), and none of the ids, positions or link facts anywhere in the body.
      for (const s of (res.json() as { sourceSites: object[] }).sourceSites) {
        expect(Object.keys(s).sort()).toEqual(['name', 'siteTypeName', 'sourceName']);
      }
      for (const leak of [SITE, siteRecordId, ...linkIds, '24.111111', '54.222222']) {
        expect(res.body, user).not.toContain(leak);
      }
      out[user] = sites.map((s) => s.name!).filter((n) => !n.startsWith('Sample project'));
    }
    return out;
  };

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
    await usePerProjectAccess(testDb.adminUrl);
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    api = await createDbApp(testDb.adminUrl, {
      RATE_LIMIT_USER_PER_MINUTE: '100000',
      RATE_LIMIT_IP_PER_MINUTE: '1000000',
    });
    siteRecordId = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.source_site (source_system, external_id, name, site_type_name, latitude, longitude,
                                       first_seen_at, last_seen_at)
         VALUES ('datoms', $1, 'Moving site', 'Depot', 24.111111, 54.222222, now(), now()) RETURNING id`,
        [SITE],
      )
    ).rows[0]!.id;
  }, 120_000);
  afterAll(async () => {
    await api?.app.close();
    await admin?.end();
    await testDb?.drop();
  });

  it('link, unlink, link elsewhere, link back: only the link in force shows the site, to its own project', async () => {
    const OUT = { site_user: 404, viewer: 404 };
    const nobodyOnFrom = { admin: [], leadership: [], project_manager: [], ...OUT };
    expect(await seenBy(FROM)).toEqual(nobodyOnFrom);

    // Linked to sample 1.
    const first = await linkTo(FROM);
    expect(first.sourceSite).toEqual({
      name: 'Moving site',
      siteTypeName: 'Depot',
      latitude: 24.111111,
      longitude: 54.222222,
      retiredAt: null,
    });
    const one = ['Moving site'];
    expect(await seenBy(FROM)).toEqual({
      admin: one,
      leadership: one,
      project_manager: one,
      ...OUT,
    });
    expect((await seenBy(TO))['site_user']).toEqual([]);

    // Unlinked: the answer of the unlink itself has no record either.
    const un = await unlink(FROM, first.id);
    expect(adminProjectSourceSchema.parse(un.json())).toMatchObject({
      active: false,
      sourceSite: null,
    });
    expect(un.body).not.toContain('Moving site');
    expect(await seenBy(FROM)).toEqual(nobodyOnFrom);

    // Linked to sample 5, then renamed and moved by the source.
    const second = await linkTo(TO);
    await admin.query(
      `UPDATE core.source_site SET name = 'Moving site renamed', latitude = 24.333333 WHERE id = $1`,
      [siteRecordId],
    );
    const renamed = ['Moving site renamed'];
    expect(await seenBy(TO)).toEqual({
      admin: renamed,
      leadership: renamed,
      project_manager: 404,
      site_user: renamed,
      viewer: 404,
    });
    expect(await seenBy(FROM)).toEqual(nobodyOnFrom);
    for (const url of [`/v1/admin/projects/${FROM}/sources`, `/v1/admin/projects/${FROM}`]) {
      const res = await api.get(url);
      expect(res.statusCode).toBe(200);
      for (const leak of ['Moving site', 'Depot', '24.111111', '24.333333', '54.222222']) {
        expect(res.body, url).not.toContain(leak);
      }
    }
    expect((await sourcesOf(TO))[0]!.sourceSite).toMatchObject({
      name: 'Moving site renamed',
      latitude: 24.333333,
    });

    // Back to sample 1: its old row stays without a record beside the new one.
    await unlink(TO, second.id);
    const third = await linkTo(FROM);
    const detail = adminProjectSchema.parse((await api.get(`/v1/admin/projects/${FROM}`)).json());
    for (const rows of [
      await sourcesOf(FROM),
      detail.sources.filter((s) => s.sourceSystem === 'datoms'),
    ]) {
      expect(rows.map((r) => [r.id, r.active, r.sourceSite?.name ?? null])).toEqual([
        [third.id, true, 'Moving site renamed'],
        [first.id, false, null],
      ]);
    }
    expect((await seenBy(FROM))['project_manager']).toEqual(renamed);
    expect((await seenBy(TO))['site_user']).toEqual([]);

    // The source stops listing it: neither the record nor the reported name is on the project page.
    await admin.query(
      `UPDATE core.project_source SET source_name = 'Moving site by asset list' WHERE id = $1`,
      [third.id],
    );
    await admin.query(`UPDATE core.source_site SET retired_at = now() WHERE id = $1`, [
      siteRecordId,
    ]);
    expect(await seenBy(FROM)).toEqual(nobodyOnFrom);
    expect((await sourcesOf(FROM))[0]!.sourceSite?.retiredAt).toMatch(/Z$/);
  });

  it('no record: the reported name of each link stays with its own project after a move; no name gives no entry', async () => {
    const rows: [string, string, string | null, boolean][] = [
      [FROM, 'qa-fb-1', 'Reported before the move', true],
      [TO, 'qa-fb-1', 'Reported after the move', false],
      [TO, 'qa-fb-2', null, false],
    ];
    for (const [project, externalId, name, unlinked] of rows) {
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, source_name, unlinked_at)
         VALUES ($1, 'datoms', $2, 'auto_name', $3, CASE WHEN $4 THEN now() END)`,
        [project, externalId, name, unlinked],
      );
    }
    expect(await seenBy(TO)).toMatchObject({
      leadership: ['Reported after the move'],
      site_user: ['Reported after the move'],
      project_manager: 404,
    });
    const from = await api.get(`/v1/projects/${FROM}`, 'project_manager');
    expect(from.statusCode).toBe(200);
    expect(from.body).not.toContain('Reported');
    expect(from.body).not.toContain('qa-fb');
  });

  it('the project list never carries sourceSites (only the project page does)', async () => {
    const res = await api.get('/v1/projects?limit=500', 'leadership');
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('sourceSites');
    expect(res.body).not.toContain('Reported after the move');
  });

  it('a confirmed linking suggestion answers with the site record of the link it made', async () => {
    await admin.query(
      `INSERT INTO core.source_site (source_system, external_id, name, site_type_name, first_seen_at, last_seen_at)
       VALUES ('datoms', 'qa-todo-1', 'Sample project 03', 'Tower', now(), now())`,
    );
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO integration.link_todo (source_system, entity_type, external_id, suggested_project_id, payload)
       VALUES ('datoms', 'site', 'qa-todo-1', $1, $2::jsonb) RETURNING id`,
      [SAMPLE(3), JSON.stringify({ reason: 'name_match', name: 'Sample project 03' })],
    );
    const res = await post(`/admin/link-todo/${rows[0]!.id}/confirm`, {});
    expect(res.statusCode, res.body).toBe(201);
    const body = adminLinkTodoConfirmResultSchema.parse(res.json());
    expect(body.link.sourceSite).toEqual({
      name: 'Sample project 03',
      siteTypeName: 'Tower',
      latitude: null,
      longitude: null,
      retiredAt: null,
    });
    // The to-do shows what its own payload reported (nothing here), never the record of the site.
    expect(body.item).toMatchObject({ status: 'linked', siteTypeName: null, latitude: null });
  });
});
