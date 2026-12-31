import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { DEV_USERS, problemDetailsSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assetOf, complete, createRig, HOUR, type Rig } from './qa-d21-06j-fixture.js';

/**
 * QA of D21-06j: what every user sees before and after an admin retires a site and after its project has followed; who
 * may retire; the body, the reason and the audit row.
 */
const USERS = DEV_USERS.map((u) => u.key);
const PM_GROUP = DEV_USERS.find((u) => u.key === 'project_manager')!.groupId;

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06j: users, input, audit',
  { timeout: 180_000 },
  () => {
    let rig: Rig;
    let clock = 0;
    let site = '';
    let project = '';
    let asset = '';

    const sync = (sites: Parameters<Rig['sync']>[0]) =>
      rig.sync(sites, {
        at: new Date((clock += HOUR)),
        create: true,
        assets: [assetOf('dg-1', 'OLD')],
      });
    const audits = () =>
      rig.q<{
        action: string;
        details: { after: Record<string, unknown> } & Record<string, unknown>;
      }>(
        `SELECT action, details FROM audit.log WHERE target_type = 'source_site' AND target_id = $1`,
        site,
      );
    const retiredAt = async () =>
      (
        await rig.q<{ r: Date | null }>(
          `SELECT retired_at AS r FROM core.source_site WHERE id = $1`,
          site,
        )
      )[0]!.r;

    beforeAll(async () => {
      rig = await createRig({ apiOptions: '-c lock_timeout=300', perProjectAccess: true }); // scope rules (ADR 0024)
    }, 180_000);
    afterAll(() => rig?.close(), 180_000);
    /** OLD with its own project, one DG and one site_metric record, one event; due; the project manager is let in. */
    beforeEach(async () => {
      await rig.reset();
      await rig.q(`DELETE FROM events.event WHERE external_id = 'qa-06j-event'`);
      clock = Date.now() - 12 * HOUR;
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      const [row] = await rig.q<{ project: string; asset: string }>(
        `SELECT project_id AS project, id AS asset FROM core.asset WHERE external_id = 'dg-1'`,
      );
      project = row!.project;
      asset = row!.asset;
      await rig.q(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_site_id)
         VALUES ($1, 'site_metric', 'Site totals OLD', 'datoms', 'metric-1', 'OLD')`,
        project,
      );
      await rig.q(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, title, message, category)
         VALUES (now() - interval '2 hours', 'datoms', 'qa-06j-event', $1, 'QA rule', 'QA 06j event', 'Alert')`,
        asset,
      );
      const grant = await rig.call('POST', '/admin/project-access', {
        projectId: project,
        groupId: PM_GROUP,
      });
      expect(grant.statusCode, grant.body).toBe(201);
      await sync(complete('NEW'));
      await sync(complete('NEW'));
      site = await rig.siteId('OLD');
    });

    const near = (t: string, ago: number) =>
      Math.abs(Date.parse(t) - (Date.now() - ago)) < 5 * 60_000;
    /** Every read of the product about the portfolio and this project, per user; a moment of this test reads as "now". */
    async function screens(): Promise<Record<string, string>> {
      const urls = [
        '/projects?limit=100',
        '/projects/summary',
        `/projects/${project}`,
        `/projects/${project}/assets`,
        `/projects/${project}/equipment`,
        `/projects/${project}/equipment/summary`,
        `/projects/${project}/energy/summary`,
        `/projects/${project}/energy/assets`,
        `/assets/${asset}`,
        `/assets/${asset}/events`,
        `/assets/${asset}/parameters`,
        '/events',
        '/events/unread-count',
      ];
      const out: Record<string, string> = {};
      for (const user of USERS) {
        for (const url of urls) {
          const res = await rig.call('GET', url, undefined, user);
          const body = res.body
            .replace(/"correlationId":"[^"]+"/g, '"correlationId":""')
            .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (t) =>
              near(t, 0) ? 'now' : near(t, 7 * 24 * HOUR) ? 'now - 7 days' : t,
            );
          out[`${user} GET ${url}`] = `${res.statusCode} ${body}`;
        }
      }
      return out;
    }
    const changed = (a: Record<string, string>, b: Record<string, string>) =>
      Object.keys(a).filter((k) => a[k] !== b[k]);

    it('retiring the site changes one thing on the screens: the project page no longer names the site', async () => {
      const before = await screens();
      const page = `GET /projects/${project}`;
      for (const user of ['admin', 'leadership', 'project_manager']) {
        expect(before[`${user} ${page}`], user).toMatch(
          /^200 .*"sourceSites":\[\{"name":"Site OLD"/,
        );
        expect(before[`${user} GET /projects/${project}/assets`], user).toContain('Asset dg-1');
        expect(before[`${user} GET /assets/${asset}/events`], user).toContain('qa-06j-event');
      }
      expect((await rig.retire(site)).statusCode).toBe(200);
      const after = await screens();
      const readers = Object.keys(before).filter(
        (k) => k.endsWith(` ${page}`) && before[k]!.startsWith('200'),
      );
      expect(changed(before, after).sort()).toEqual(readers.sort());
      for (const key of readers) {
        expect(after[key], key).toBe(
          before[key]!.replace(/"sourceSites":\[[^\]]*\]/, '"sourceSites":[]'),
        );
      }
      // Users without the project got 404 before and get the same 404 now.
      for (const user of ['site_user', 'viewer']) {
        expect(before[`${user} ${page}`], user).toMatch(/^404 /);
        for (const [key, value] of Object.entries(after)) {
          if (!key.startsWith(`${user} `)) continue;
          expect(value, key).not.toMatch(/Site OLD|dg-1|qa-06j-event/);
        }
      }
    });

    it('after 24 hours the project is gone for everybody, nobody gains anything, and the history is kept', async () => {
      expect((await rig.retire(site)).statusCode).toBe(200);
      const before = await screens();
      await rig.q(
        `UPDATE core.source_site SET retired_at = now() - interval '25 hours' WHERE id = $1`,
        site,
      );
      await sync(complete('NEW'));
      const after = await screens();
      for (const user of USERS) {
        for (const path of [`/projects/${project}`, `/projects/${project}/assets`]) {
          expect(after[`${user} GET ${path}`], `${user} ${path}`).toMatch(/^404 /);
        }
        expect(after[`${user} GET /projects?limit=100`], user).not.toContain(project);
      }
      expect(after[`project_manager GET /assets/${asset}`]).toMatch(/^404 /);
      expect(after['project_manager GET /events']).not.toContain('qa-06j-event');
      for (const user of ['site_user', 'viewer']) {
        expect(changed(before, after).filter((k) => k.startsWith(`${user} `))).toEqual([]);
      }
      // Nothing is deleted (CLAUDE.md rule 8).
      expect(
        await rig.q(
          `SELECT (SELECT count(*)::int FROM core.asset WHERE project_id = $1) AS assets,
                  (SELECT count(*)::int FROM core.project_source WHERE project_id = $1) AS links,
                  (SELECT count(*)::int FROM access.project_access WHERE project_id = $1) AS access,
                  (SELECT count(*)::int FROM events.event WHERE external_id = 'qa-06j-event') AS events`,
          project,
        ),
      ).toEqual([{ assets: 2, links: 1, access: 1, events: 1 }]);
    });

    it('the list counts physical equipment only, before and after (ADR 0009)', async () => {
      expect((await rig.list('&q=OLD'))[0]).toMatchObject({ assetCount: 1, retirable: true });
      expect((await rig.retire(site)).json()).toMatchObject({ assetCount: 1, retirable: false });
    });

    it('only the admin: 403 for the others even with access to the project, 401 without a token', async () => {
      for (const user of USERS.filter((u) => u !== 'admin')) {
        const res = await rig.retire(site, {}, user);
        expect(res.statusCode, user).toBe(403);
        expect(res.body, user).not.toContain('OLD');
        expect((await rig.call('GET', '/admin/source-sites', undefined, user)).statusCode).toBe(
          403,
        );
      }
      const none = await rig.app.inject({
        method: 'POST',
        url: `/v1/admin/source-sites/${site}/retire`,
        payload: {},
      });
      expect(none.statusCode).toBe(401);
      expect(await retiredAt()).toBeNull();
      expect(await audits()).toEqual([]);
    });

    it.each([
      ['no body', undefined],
      ['null', { reason: null }],
      ['an empty reason', { reason: '' }],
      ['only spaces', { reason: ' \u00a0\u3000 ' }],
      ['a zero-width space', { reason: 'ok\u200bok' }],
      ['a bidi override', { reason: 'ok\u202eko' }],
      ['a line break', { reason: 'a\nb' }],
      ['a NUL', { reason: 'a\u0000b' }],
      ['501 characters', { reason: 'x'.repeat(501) }],
      ['an object', { reason: { a: 1 } }],
      ['a retired_at', { retiredAt: '2020-01-01T00:00:00Z' }],
    ])('refuses %s and changes nothing', async (_label, body) => {
      const res =
        body === undefined
          ? await rig.call('POST', `/admin/source-sites/${site}/retire`)
          : await rig.retire(site, body);
      expect([400, 422], res.body).toContain(res.statusCode);
      expect(problemDetailsSchema.parse(res.json()).status).toBe(res.statusCode);
      expect(await retiredAt()).toBeNull();
      expect(await audits()).toEqual([]);
    });

    it('keeps 500 characters, cleans spaces, and shows the row in the audit list', async () => {
      const reason = `${'\u0627'.repeat(250)}\u00a0${'x'.repeat(249)}`;
      const res = await rig.retire(site.toUpperCase(), { reason: `  ${reason}  ` });
      expect(res.statusCode, res.body).toBe(200);
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details.after['reason']).toBe(reason.replace('\u00a0', ' '));
      expect(rows[0]!.details).toMatchObject({ projectId: project, change: 'retired' });
      const list = await rig.call('GET', '/admin/audit?action=admin.catalogue_changed&limit=1');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.body).toContain(site);
      // Again: the same answer, no second row, the reason of the first call stays.
      const again = await rig.retire(site, { reason: 'another' });
      expect(again.json()).toEqual(res.json());
      expect(await audits()).toEqual(rows);
    });

    it('a secret pasted into the reason is not kept', async () => {
      const secret = `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`;
      expect((await rig.retire(site, { reason: `see Bearer ${secret}` })).statusCode).toBe(200);
      const stored = JSON.stringify(await audits());
      expect(stored).not.toContain(secret);
      expect(stored).toContain('[redacted]');
    });

    it('data_busy when the link is held: the record is not retired either, and a second try works', async () => {
      const holder = new pg.Client({ connectionString: rig.testDb.adminUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          `SELECT 1 FROM core.project_source WHERE external_id = 'OLD' FOR UPDATE`,
        );
        const res = await rig.retire(site);
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: 'data_busy' });
        expect(await retiredAt()).toBeNull();
        expect(await audits()).toEqual([]);
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
      expect((await rig.retire(site)).statusCode).toBe(200);
      expect(await audits()).toHaveLength(1);
    });
  },
);
