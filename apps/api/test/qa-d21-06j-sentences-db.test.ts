import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { adminSourceSitePageSchema, type AdminSourceSite } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assetOf, complete, createRig, HOUR, type Rig } from './qa-d21-06j-fixture.js';

/**
 * QA of the web part of D21-06j: what the confirm of "Retire this site" says (apps/web/src/features/admin/linking/
 * RetireSite.tsx), checked against the real route and the real catalogue sync on one database. The test names quote the
 * sentence. The wording itself is tested in apps/web/test/retire-site.test.tsx and qa-d21-06j-web.test.tsx.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06j web: every sentence of the confirm',
  { timeout: 120_000 },
  () => {
    let rig: Rig;
    let clock = 0;

    const sync = (
      sites: Parameters<Rig['sync']>[0],
      options: Partial<Parameters<Rig['sync']>[1]> = {},
    ) => rig.sync(sites, { at: new Date((clock += HOUR)), create: true, ...options });
    /** Any number of runs with the same list. */
    const syncs = async (count: number, ...args: Parameters<typeof sync>) => {
      for (let n = 0; n < count; n += 1) await sync(...args);
    };
    const item = async (externalId: string): Promise<AdminSourceSite> => {
      const found = (await rig.list('&status=all')).find((s) => s.externalId === externalId);
      if (!found) throw new Error(`no site ${externalId}`);
      return found;
    };
    const projectOf = async (externalId: string) => {
      const link = (await item(externalId)).link;
      if (!link) throw new Error(`no link ${externalId}`);
      return link.projectId;
    };
    const active = async (projectId: string) =>
      (
        await rig.q<{ active: boolean }>(
          `SELECT retired_at IS NULL AS active FROM core.project WHERE id = $1`,
          projectId,
        )
      )[0]!.active;
    /** The site was retired this long ago, by the database's clock. */
    const age = (externalId: string, hours: number) =>
      rig.q(
        `UPDATE core.source_site SET retired_at = now() - make_interval(hours => $2::int)
          WHERE external_id = $1 AND retired_at IS NOT NULL`,
        externalId,
        hours,
      );
    const retire = async (externalId: string, reason?: string) => {
      const res = await rig.retire(await rig.siteId(externalId), reason ? { reason } : {});
      expect(res.statusCode, res.body).toBe(200);
      return res.json<AdminSourceSite>();
    };
    const ok = async (status: number, ...args: Parameters<Rig['call']>) => {
      const res = await rig.call(...args);
      expect(res.statusCode, res.body).toBe(status);
      return res;
    };
    const linkByAdmin = (projectId: string, externalId: string) =>
      ok(201, 'POST', `/admin/projects/${projectId}/sources`, {
        sourceSystem: 'datoms',
        externalId,
        feedsFields: false,
      });
    const newProject = async (name: string) =>
      (await ok(201, 'POST', '/admin/projects', { name })).json<{ id: string }>().id;
    const assign = async (projectId: string, assetName: string) => {
      const [row] = await rig.q<{ id: string }>(
        `SELECT id FROM core.asset WHERE external_id = $1`,
        assetName,
      );
      await rig.q(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, row!.id, projectId);
    };
    const unlinkRestoreLink = async (projectId: string, externalId: string) => {
      const links = (await ok(200, 'GET', `/admin/projects/${projectId}/sources`)).json<{
        items: { id: string; active: boolean }[];
      }>().items;
      const id = links.find((l) => l.active)!.id;
      await ok(200, 'POST', `/admin/projects/${projectId}/sources/${id}/unlink`, {});
      await ok(200, 'PATCH', `/admin/projects/${projectId}`, { retired: false });
      await linkByAdmin(projectId, externalId);
    };

    beforeAll(async () => {
      rig = await createRig();
    }, 180_000);
    afterAll(() => rig?.close(), 180_000);
    beforeEach(async () => {
      await rig.reset();
      clock = Date.now() - 23 * HOUR;
    });

    describe('a project Nexus created from the site', () => {
      it('"Nexus does not retire it while another site still keeps it" and, for that other site, "Nexus can retire it later only if it created it from another site that DATOMS no longer lists either"', async () => {
        await syncs(2, complete('OLD', 'HERE'));
        const project = await projectOf('OLD');
        await sync(complete('OLD', 'KEEP', 'HERE'), { create: false });
        await linkByAdmin(project, 'KEEP');
        // One site is gone, others are listed: the worker retires it by itself.
        await syncs(2, complete('KEEP', 'HERE'), { create: false });
        expect((await item('OLD')).retiredAt).not.toBeNull();
        await age('OLD', 50);
        await sync(complete('KEEP', 'HERE'), { create: false });
        expect(await active(project)).toBe(true);

        // Now KEEP, whose link an admin made, goes as well.
        await syncs(2, complete('HERE'), { create: false });
        expect((await item('KEEP')).link).toMatchObject({
          projectId: project,
          linkMethod: 'admin',
        });
        await sync(complete('HERE'), { create: false });
        expect(await active(project)).toBe(true);
        await age('KEEP', 25);
        await sync(complete('HERE'), { create: false });
        expect(await active(project)).toBe(false);
      });

      it('"or equipment that is not from this site, still keeps it": equipment of this site does not keep it, other equipment does', async () => {
        const assets = [assetOf('own', 'OLD'), assetOf('other', 'HERE')];
        await syncs(3, complete('OLD', 'HERE'), { assets });
        const project = await projectOf('OLD');
        await syncs(2, complete('NEW'), { assets });
        expect((await item('OLD')).retirable).toBe(true);
        await retire('OLD');
        // HERE goes by hand too, so nothing blocks the runs; then its equipment counts until its own 24 hours are over.
        await retire('HERE');
        await assign(project, 'other');
        await age('OLD', 25);
        await sync(complete('NEW'), { assets });
        expect(await active(project)).toBe(true);
        await assign(await projectOf('HERE'), 'other');
        await sync(complete('NEW'), { assets });
        expect(await active(project)).toBe(false);
      });

      it('"At a catalogue run at least 24 hours later": not by a run that is still blocked', async () => {
        await syncs(2, complete('OLD', 'A', 'B', 'HERE'));
        const project = await projectOf('OLD');
        await syncs(2, complete('HERE'));
        await retire('OLD');
        await age('OLD', 25);
        // A and B are still too many for one run: "the next catalogue run MAY retire them".
        expect((await sync(complete('HERE'))).blocked).toEqual(['over_cap']);
        expect(await active(project)).toBe(true);
        await retire('A');
        expect((await sync(complete('HERE'))).blocked).toEqual([]);
        expect(await active(project)).toBe(false);
        expect((await item('B')).retiredAt).not.toBeNull();
      });
    });

    describe('a link that was retired before the site', () => {
      /** The site came back in a run that failed after the site step, so its link stayed retired; then it went again. */
      const linkRetiredFirst = async () => {
        await syncs(2, complete('OLD', 'HERE'));
        await syncs(2, complete('HERE', 'X'));
        if ((await item('OLD')).retiredAt === null) await retire('OLD');
        await expect(
          sync(complete('OLD', 'HERE', 'X'), { assets: new Error('asset list') }),
        ).rejects.toThrow();
        const back = await item('OLD');
        expect(back).toMatchObject({ retiredAt: null });
        expect(back.link?.retiredAt).not.toBeNull();
        await sync(complete('HERE'));
        await sync(complete('HERE'));
        return back.link!;
      };

      it('"was already retired": the time of the link stays; "retires it on its own if it is still active"', async () => {
        const link = await linkRetiredFirst();
        const missing = (await rig.list('&status=missing')).map((s) => s.externalId);
        expect(missing).toEqual(['OLD', 'X']);
        const after = await retire('OLD');
        expect(after.link).toEqual(link);
        expect(await active(link.projectId)).toBe(true);
        await sync(complete('HERE'));
        expect(await active(link.projectId)).toBe(true);
        await age('OLD', 25);
        await sync(complete('HERE'));
        expect(await active(link.projectId)).toBe(false);
      });

      it('"Its link comes back too"', async () => {
        const link = await linkRetiredFirst();
        await retire('OLD');
        await sync(complete('OLD', 'HERE'));
        expect(await item('OLD')).toMatchObject({
          retiredAt: null,
          link: { projectId: link.projectId, retiredAt: null },
        });
      });

      it('the project is retired too: the site can be retired again, and "unlink, restore, link again" works', async () => {
        await syncs(2, complete('OLD', 'HERE'));
        const project = await projectOf('OLD');
        await syncs(2, complete('HERE'));
        expect((await item('OLD')).retiredAt).not.toBeNull();
        await age('OLD', 25);
        await sync(complete('HERE'));
        expect(await active(project)).toBe(false);
        await sync(complete('OLD', 'HERE', 'X'));
        await syncs(2, complete('HERE'));
        const gone = await item('OLD');
        expect(gone).toMatchObject({ retirable: true, link: { projectId: project } });
        expect(gone.link!.retiredAt).not.toBeNull();
        await retire('OLD');
        expect(await active(project)).toBe(false);
        await sync(complete('OLD', 'HERE'));
        expect((await item('OLD')).retiredAt).toBeNull();
        expect((await item('OLD')).link!.retiredAt).not.toBeNull();
        await unlinkRestoreLink(project, 'OLD');
        await sync(complete('OLD', 'HERE'));
        expect(await active(project)).toBe(true);
        expect((await item('OLD')).link).toMatchObject({ linkMethod: 'admin', retiredAt: null });
      });
    });

    describe('a link an admin made', () => {
      // So the confirm says "Nexus does not retire it because of this site: an administrator or a name match linked them."
      it('after the way back the confirm itself describes, the link is `admin` although Nexus created the project from this very site; the project stays', async () => {
        await syncs(2, complete('OLD', 'HERE'));
        const project = await projectOf('OLD');
        await syncs(2, complete('HERE'));
        await age('OLD', 25);
        await sync(complete('HERE'));
        expect(await active(project)).toBe(false);
        await sync(complete('OLD', 'HERE'));
        await unlinkRestoreLink(project, 'OLD');
        await sync(complete('OLD', 'HERE', 'X'));
        await syncs(2, complete('HERE'));
        const site = await item('OLD');
        expect(site).toMatchObject({ retirable: true, link: { linkMethod: 'admin' } });
        const history = await rig.q<{ external_id: string }>(
          `SELECT external_id FROM core.project_source WHERE project_id = $1 AND link_method = 'created'`,
          project,
        );
        expect(history).toEqual([{ external_id: 'OLD' }]);
        await retire('OLD');
        await age('OLD', 200);
        await sync(complete('HERE'));
        expect(await active(project)).toBe(true);
      });

      // The list does not say so, and the confirm says only what Nexus will not do, never that the project stays.
      it('the project may be retired already (by an admin) while the link is in force', async () => {
        const project = await newProject('QA Sentence Yard');
        await sync(complete('OLD', 'HERE', 'X'), { create: false });
        await linkByAdmin(project, 'OLD');
        await sync(complete('OLD', 'HERE', 'X'), { create: false });
        await ok(200, 'PATCH', `/admin/projects/${project}`, { retired: true });
        await syncs(2, complete('HERE'), { create: false });
        expect(await item('OLD')).toMatchObject({
          retirable: true,
          link: { projectId: project, linkMethod: 'admin', retiredAt: null },
        });
        expect(await active(project)).toBe(false);
        expect((await retire('OLD')).link!.retiredAt).not.toBeNull();
        // "Its link comes back too, but only while the project has not retired."
        await sync(complete('OLD', 'HERE'), { create: false });
        expect((await item('OLD')).link!.retiredAt).not.toBeNull();
      });
    });

    describe('a site without a link', () => {
      // "It is not linked to a project, so no project changes now."
      it('its equipment can be what keeps the project of another gone site: 24 hours later that project retires', async () => {
        const assets = [assetOf('dg', 'LOOSE')];
        const none = { assets, create: false };
        await syncs(2, complete('OLD', 'HERE'));
        const project = await projectOf('OLD');
        await sync(complete('OLD', 'LOOSE', 'HERE', 'X'), none);
        await assign(project, 'dg');
        await syncs(2, complete('LOOSE', 'HERE', 'X'), none);
        expect((await item('OLD')).retiredAt).not.toBeNull();
        await age('OLD', 100);
        await sync(complete('LOOSE', 'HERE', 'X'), none);
        expect(await active(project)).toBe(true);

        await syncs(2, complete('HERE'), none);
        expect(await item('LOOSE')).toMatchObject({ retirable: true, link: null, assetCount: 1 });
        await retire('LOOSE');
        await retire('X');
        await sync(complete('HERE'), none);
        expect(await active(project)).toBe(true);
        await age('LOOSE', 25);
        await sync(complete('HERE'), none);
        expect(await active(project)).toBe(false);
      });

      it('"If DATOMS lists the site again, the next catalogue run brings the site back."', async () => {
        await sync(complete('OLD', 'HERE', 'X'), { create: false });
        await syncs(2, complete('HERE'), { create: false });
        await retire('OLD');
        await sync(complete('OLD', 'HERE'), { create: false });
        expect(await item('OLD')).toMatchObject({ retiredAt: null, retirable: false, link: null });
      });
    });

    describe('a confirm that is older than the data', () => {
      it('a site that an admin linked after the list was read: 409 and nothing changes (Q330); read again, it retires', async () => {
        const project = await newProject('QA Late Link');
        await sync(complete('OLD', 'HERE', 'X'), { create: false });
        await syncs(2, complete('HERE'), { create: false });
        const shown = await item('OLD');
        expect(shown).toMatchObject({ retirable: true, link: null });
        await linkByAdmin(project, 'OLD');
        const send = async (expectedProjectId: string | null) =>
          rig.retire(await rig.siteId('OLD'), { expectedProjectId });
        const refused = await send(null);
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json()).toMatchObject({ code: 'source_site_project_changed' });
        const now = await item('OLD');
        expect(now).toMatchObject({
          retiredAt: null,
          link: { projectId: project, retiredAt: null },
        });
        expect((await send(now.link!.projectId)).statusCode).toBe(200);
        expect((await item('OLD')).link!.retiredAt).not.toBeNull();
      });

      // "If the site is already retired by then, nothing changes and the reason is not kept."
      it('a second tab retires the same site with a reason: 200, and that reason is not in the audit log', async () => {
        await sync(complete('OLD', 'HERE', 'X'));
        await syncs(2, complete('HERE'));
        await retire('OLD', 'first tab');
        await retire('OLD', 'second tab');
        const rows = await rig.q<{ reason: string }>(
          `SELECT details->'after'->>'reason' AS reason FROM audit.log
            WHERE action = 'admin.catalogue_changed' AND target_id = $1`,
          await rig.siteId('OLD'),
        );
        expect(rows).toEqual([{ reason: 'first tab' }]);
      });
    });

    describe('the link "See the missing sites"', () => {
      it('shows as many sites as the warning counts, for each reason but the empty list', async () => {
        const missing = async () => (await rig.list('&status=missing')).length;
        const would = (run: Awaited<ReturnType<typeof sync>>) =>
          run.warnings.flatMap((w) =>
            w.code === 'site_retire_blocked' ? [[w.reason, w.wouldRetire]] : [],
          );
        await syncs(2, complete('A', 'B', 'HERE'));
        expect(would(await sync(complete('HERE')))).toEqual([]);
        expect(await missing()).toBe(0);
        expect(would(await sync(complete('HERE')))).toEqual([['over_cap', 2]]);
        expect(await missing()).toBe(2);

        // `last_site` is a belt-and-braces stop: `no_overlap` always comes first.
        await rig.reset();
        await syncs(2, complete('A'));
        await sync(complete('NEW'));
        expect(would(await sync(complete('NEW')))).toEqual([['no_overlap', 1]]);
        expect((await rig.list('&status=missing')).map((s) => s.externalId)).toEqual(['A']);

        await rig.reset();
        await syncs(2, complete('A', 'B'));
        const empty = would(await sync(complete()));
        expect(empty.map(([reason]) => reason)).toEqual(['empty_walk']);
        await sync(complete());
        expect(await missing()).toBe(0);
      });
    });

    describe('status=missing while the list changes', () => {
      const page = async (cursor: string | null, query = '') => {
        const res = await ok(
          200,
          'GET',
          `/admin/source-sites?status=missing&limit=2${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        return adminSourceSitePageSchema.parse(res.json());
      };
      const ids = (p: { items: AdminSourceSite[] }) => p.items.map((s) => s.externalId);

      it('a site retired, listed again or added between two pages: nothing else is left out or shown twice', async () => {
        const all = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
        await syncs(2, complete(...all, 'HERE'), { create: false });
        await syncs(2, complete('HERE'), { create: false });
        const first = await page(null);
        expect(ids(first)).toEqual(['A', 'B']);
        // The row the cursor stands on leaves, one behind it leaves, and one further on is listed again.
        await retire('B');
        await retire('A');
        await rig.q(`UPDATE core.source_site SET last_seen_at = now() WHERE external_id = 'D'`);
        const second = await page(first.nextCursor);
        expect(ids(second)).toEqual(['C', 'E']);
        const third = await page(second.nextCursor);
        expect(ids(third)).toEqual(['F', 'G']);
        expect(third.nextCursor).toBeNull();
      });

      it('no complete list any more between two pages: the next page is empty, not an error', async () => {
        await syncs(2, complete('A', 'B', 'C', 'HERE'), { create: false });
        await syncs(2, complete('HERE'), { create: false });
        const first = await page(null);
        expect(first.nextCursor).not.toBeNull();
        await rig.q(
          `UPDATE core.setting SET value = '"x"' WHERE key = 'catalogue.retire_after_misses'`,
        );
        expect(await page(first.nextCursor)).toEqual({ items: [], nextCursor: null });
      });

      it('two source systems with the same ids: each by its own lists, with q and linked', async () => {
        const other = { sourceSystem: 'sample', create: false };
        await syncs(2, complete('A', 'B', 'HERE'));
        await syncs(2, complete('A', 'B', 'HERE'), other);
        await syncs(2, complete('HERE'));
        // `sample` still lists them.
        await syncs(1, complete('A', 'B', 'HERE'), other);
        const all = async (query: string) =>
          (await rig.list(query)).map((s) => `${s.sourceSystem}:${s.externalId}`).sort();
        expect(await all('&status=missing')).toEqual(['datoms:A', 'datoms:B']);
        await syncs(2, complete('HERE', 'B'), other);
        expect(await all('&status=missing')).toEqual(['datoms:A', 'datoms:B']);
        expect((await item('HERE')).retirable).toBe(false);
        // `sample` retires its A by itself (one site, and others are still listed), so make two due there.
        await syncs(1, complete('A', 'B', 'HERE'), other);
        await syncs(2, complete('HERE'), other);
        expect(await all('&status=missing')).toEqual([
          'datoms:A',
          'datoms:B',
          'sample:A',
          'sample:B',
        ]);
        expect(await all('&status=missing&linked=true')).toEqual(['datoms:A', 'datoms:B']);
        expect(await all('&status=missing&linked=false&q=site%20a')).toEqual(['sample:A']);
      });

      it('the moment itself is not missing; one millisecond before it is, for the field, the filter and the POST', async () => {
        await syncs(2, complete('A', 'B', 'HERE'), { create: false });
        await syncs(2, complete('HERE'), { create: false });
        const [run] = await rig.q<{ at: string }>(
          `SELECT started_at::text AS at FROM integration.sync_run ORDER BY started_at DESC OFFSET 1 LIMIT 1`,
        );
        for (const [offset, missing] of [
          ['1 millisecond', false],
          ['0', false],
          ['-1 microsecond', true],
          ['-1 millisecond', true],
        ] as const) {
          await rig.q(
            `UPDATE core.source_site SET last_seen_at = $1::timestamptz + $2::interval WHERE external_id = 'A'`,
            run!.at,
            offset,
          );
          expect((await item('A')).retirable, offset).toBe(missing);
          expect((await rig.list('&status=missing&q=A')).length, offset).toBe(missing ? 1 : 0);
          if (!missing) {
            expect((await rig.retire(await rig.siteId('A'))).statusCode, offset).toBe(409);
          }
        }
        await retire('A');
      });
    });
  },
);
