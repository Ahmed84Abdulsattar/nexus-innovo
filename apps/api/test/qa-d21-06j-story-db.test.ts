import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assetOf, complete, createRig, HOUR, type Rig } from './qa-d21-06j-fixture.js';

/**
 * QA of D21-06j, the acceptance check end to end: the real route and the real catalogue sync on one database. The runs lie
 * in the last hours, because the route refuses a site whose newest counted list is over 24 hours old.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06j: the whole story, API and worker',
  { timeout: 120_000 },
  () => {
    let rig: Rig;
    let clock = 0;

    /** One run, an hour after the last. */
    const sync = (
      sites: Parameters<Rig['sync']>[0],
      options: Partial<Parameters<Rig['sync']>[1]> = {},
    ) => rig.sync(sites, { at: new Date((clock += HOUR)), create: true, ...options });
    const state = async (externalId: string) =>
      (
        await rig.q<{ site: boolean; link: boolean | null; project: boolean }>(
          `SELECT s.retired_at IS NOT NULL AS site, l.retired_at IS NOT NULL AS link,
                  p.retired_at IS NOT NULL AS project
             FROM core.source_site s
             LEFT JOIN core.project_source l ON l.external_id = s.external_id AND l.unlinked_at IS NULL
             LEFT JOIN core.project p ON p.id = l.project_id
            WHERE s.external_id = $1`,
          externalId,
        )
      )[0]!;
    const projectOf = async (externalId: string) =>
      (
        await rig.q<{ id: string }>(
          `SELECT project_id AS id FROM core.project_source WHERE external_id = $1 ORDER BY linked_at LIMIT 1`,
          externalId,
        )
      )[0]!.id;
    const todo = async (externalId: string) =>
      (
        await rig.q<{ status: string; reason: string; gone: boolean }>(
          `SELECT status, payload->>'reason' AS reason, coalesce(payload->>'recordRetired', '') = 'true' AS gone
             FROM integration.link_todo WHERE entity_type = 'site' AND external_id = $1`,
          externalId,
        )
      )[0];
    const age = (externalId: string, hours: number) =>
      rig.q(
        `UPDATE core.source_site SET retired_at = now() - make_interval(hours => $2::int)
          WHERE external_id = $1 AND retired_at IS NOT NULL`,
        externalId,
        hours,
      );
    const retireByAdmin = async (externalId: string) => {
      const res = await rig.retire(await rig.siteId(externalId), { reason: 'Replaced in DATOMS' });
      expect(res.statusCode, res.body).toBe(200);
    };
    const portfolio = async () => {
      const res = await rig.call('GET', '/projects?limit=100');
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ items: { id: string }[] }>().items.map((p) => p.id);
    };

    beforeAll(async () => {
      rig = await createRig();
    }, 180_000);
    afterAll(() => rig?.close(), 180_000);
    beforeEach(async () => {
      await rig.reset();
      clock = Date.now() - 20 * HOUR;
    });

    it('a replaced id blocks the runs; the admin retires it; the next run is ok and retires the other site', async () => {
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      expect(await state('OLD')).toEqual({ site: false, link: false, project: false });

      // DATOMS replaces the id. One miss: nothing is due, and the admin may not either.
      expect(await sync(complete('NEW', 'X'))).toMatchObject({ blocked: [], status: 'ok' });
      const old = await rig.siteId('OLD');
      expect((await rig.retire(old)).json()).toMatchObject({ code: 'source_site_not_missing' });
      expect(await sync(complete('NEW', 'X'))).toMatchObject({
        blocked: ['no_overlap'],
        status: 'partial',
      });
      // X goes as well: OLD keeps X from retiring.
      expect((await sync(complete('NEW'))).blocked).toEqual(['no_overlap']);
      expect(await sync(complete('NEW'))).toMatchObject({
        blocked: ['over_cap'],
        status: 'partial',
      });
      expect((await state('X')).site).toBe(false);
      const health = await rig.call('GET', '/admin/integrations/runs?job=catalogue_sync&limit=1');
      expect(health.body).toContain('site_retire_blocked');

      await retireByAdmin('OLD');
      expect(await state('OLD')).toEqual({ site: true, link: true, project: false });
      expect((await state('X')).site).toBe(false);

      expect(await sync(complete('NEW'))).toMatchObject({ blocked: [], status: 'ok' });
      expect((await state('X')).site).toBe(true);
      expect((await state('NEW')).site).toBe(false);
      expect(await sync(complete('NEW'))).toMatchObject({ blocked: [], status: 'ok' });
      const items = await rig.list('&status=all');
      expect(
        items
          .filter((i) => i.retiredAt !== null)
          .map((i) => i.externalId)
          .sort(),
      ).toEqual(['OLD', 'X']);
      expect(items.every((i) => i.retirable === false)).toBe(true);
    });

    it('the project follows 24 hours after the admin retired the site, not before', async () => {
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      const project = await projectOf('OLD');
      await sync(complete('NEW'));
      await sync(complete('NEW'));
      await retireByAdmin('OLD');
      await sync(complete('NEW'));
      expect(await portfolio()).toContain(project);
      await age('OLD', 23);
      await sync(complete('NEW'));
      expect(await portfolio()).toContain(project);
      await age('OLD', 25);
      await sync(complete('NEW'));
      expect(await portfolio()).not.toContain(project);
      expect((await rig.call('GET', `/projects/${project}`)).statusCode).toBe(404);
      expect(await state('OLD')).toEqual({ site: true, link: true, project: true });
    });

    it('listed again within 24 hours: the record and the link come back and the project was never gone', async () => {
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      const project = await projectOf('OLD');
      await sync(complete('NEW'));
      await sync(complete('NEW'));
      await retireByAdmin('OLD');
      await sync(complete('NEW'));
      const back = await sync(complete('NEW', 'OLD'));
      expect(back).toMatchObject({ blocked: [], status: 'ok' });
      expect(await state('OLD')).toEqual({ site: false, link: false, project: false });
      expect(await portfolio()).toContain(project);
      const [item] = await rig.list('&q=OLD');
      expect(item).toMatchObject({ retiredAt: null, retirable: false, link: { retiredAt: null } });
      // It counts from zero again: two more misses, not one.
      await sync(complete('NEW'));
      expect((await rig.list('&q=OLD'))[0]!.retirable).toBe(false);
      expect((await rig.retire(await rig.siteId('OLD'))).statusCode).toBe(409);
    });

    it('listed again after the project retired: the project stays away until unlink, restore, link again', async () => {
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      const project = await projectOf('OLD');
      await sync(complete('NEW'));
      await sync(complete('NEW'));
      await retireByAdmin('OLD');
      await age('OLD', 25);
      await sync(complete('NEW'));
      expect((await state('OLD')).project).toBe(true);

      await sync(complete('NEW', 'OLD'));
      // The record comes back. The link does not: behind a retired project it stays retired (D21-06f), so the way back
      // starts with the unlink.
      expect(await state('OLD')).toEqual({ site: false, link: true, project: true });
      expect(await portfolio()).not.toContain(project);
      expect(await todo('OLD')).toMatchObject({ status: 'open', reason: 'project_retired' });

      // Restoring first is refused; the documented order works.
      const tooSoon = await rig.call('PATCH', `/admin/projects/${project}`, { retired: false });
      expect(tooSoon.statusCode).toBe(409);
      expect(tooSoon.json()).toMatchObject({ code: 'project_has_created_link' });
      const links = (await rig.call('GET', `/admin/projects/${project}/sources`)).json<{
        items: { id: string; active: boolean }[];
      }>().items;
      const link = links.find((l) => l.active)!;
      const unlink = await rig.call(
        'POST',
        `/admin/projects/${project}/sources/${link.id}/unlink`,
        {},
      );
      expect(unlink.statusCode, unlink.body).toBe(200);
      const restore = await rig.call('PATCH', `/admin/projects/${project}`, { retired: false });
      expect(restore.statusCode, restore.body).toBe(200);
      const relink = await rig.call('POST', `/admin/projects/${project}/sources`, {
        sourceSystem: 'datoms',
        externalId: 'OLD',
        feedsFields: true,
      });
      expect(relink.statusCode, relink.body).toBe(201);
      expect(await portfolio()).toContain(project);
      expect(await todo('OLD')).toMatchObject({ status: 'linked' });

      // And it stays: the next runs change nothing of it.
      expect(await sync(complete('NEW', 'OLD'))).toMatchObject({ blocked: [], status: 'ok' });
      expect(await state('OLD')).toEqual({ site: false, link: false, project: false });
      expect(await portfolio()).toContain(project);
      const detail = await rig.call('GET', `/projects/${project}`);
      expect(detail.json<{ sourceSites: { name: string }[] }>().sourceSites).toMatchObject([
        { name: 'Site OLD' },
      ]);
    });

    it('the equipment moves to the new id: the project stays on the map and the admin links the new id to it', async () => {
      const on = (siteId: string) => [assetOf('dg-1', siteId)];
      await sync(complete('OLD'), { assets: on('OLD') });
      await sync(complete('OLD'), { assets: on('OLD') });
      await sync(complete('OLD'), { assets: on('OLD') });
      const project = await projectOf('OLD');
      const equipment = async () =>
        (await rig.call('GET', `/projects/${project}/assets`)).body.includes('Asset dg-1');
      expect(await equipment()).toBe(true);

      // No project is made for NEW here: the admin decides where it belongs.
      const later = { assets: on('NEW'), create: false };
      await sync(complete('NEW'), later);
      await sync(complete('NEW'), later);
      await retireByAdmin('OLD');
      await age('OLD', 25);
      await sync(complete('NEW'), later);
      expect(await state('OLD')).toEqual({ site: true, link: true, project: false });
      expect(await todo('OLD')).toMatchObject({ status: 'open', reason: 'project_has_equipment' });
      expect(await equipment()).toBe(true);

      const link = await rig.call('POST', `/admin/projects/${project}/sources`, {
        sourceSystem: 'datoms',
        externalId: 'NEW',
        feedsFields: false,
      });
      expect(link.statusCode, link.body).toBe(201);
      expect(await sync(complete('NEW'), later)).toMatchObject({ blocked: [], status: 'ok' });
      expect(await portfolio()).toContain(project);
      expect(await equipment()).toBe(true);
      expect(await todo('OLD')).toMatchObject({ status: 'linked' });
    });

    it('a dismissed to-do stays dismissed, and a project an admin made never retires', async () => {
      const made = await rig.call('POST', '/admin/projects', { name: 'QA Admin Yard' });
      expect(made.statusCode, made.body).toBe(201);
      const project = made.json<{ id: string }>().id;
      await rig.call('POST', `/admin/projects/${project}/sources`, {
        sourceSystem: 'datoms',
        externalId: 'OLD',
        feedsFields: false,
      });
      await sync(complete('OLD', 'GONE'), { create: false });
      const items = (await rig.call('GET', '/admin/link-todo')).json<{
        items: { id: string; externalId: string }[];
      }>().items;
      const gone = items.find((i) => i.externalId === 'GONE')!;
      const dismiss = await rig.call('POST', `/admin/link-todo/${gone.id}/dismiss`, {});
      expect(dismiss.statusCode, dismiss.body).toBe(200);
      await sync(complete('NEW'), { create: false });
      expect((await sync(complete('NEW'), { create: false })).blocked).toEqual(['over_cap']);
      await retireByAdmin('GONE');
      await retireByAdmin('OLD');
      await age('OLD', 100);
      await age('GONE', 100);
      expect(await sync(complete('NEW'), { create: false })).toMatchObject({
        blocked: [],
        status: 'ok',
      });
      expect(await todo('GONE')).toMatchObject({ status: 'ignored' });
      expect(await portfolio()).toContain(project);
    });
  },
);
