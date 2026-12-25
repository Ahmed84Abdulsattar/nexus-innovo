import { testDatabaseAdminUrl } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  API_APP,
  assetOf,
  complete,
  createRig,
  HOUR,
  siteOf,
  WORKER_APP,
  type CatalogueRepository,
  type Rig,
} from './qa-d21-06j-fixture.js';

/**
 * QA of D21-06j: the retire route against a catalogue run and against every other admin change of a link, on real
 * connections. No sleeps decide an outcome: one side is stopped by a lock this test holds, the test waits until
 * PostgreSQL says the other side waits, and only then lets go.
 */
type Response = Awaited<ReturnType<Rig['retire']>>;

/** Every store step of a catalogue run, in the order of `runCatalogueSync`. */
const STEPS = [
  'loadSiteRecords',
  'upsertSites',
  'loadSiteRetireBaseline',
  'retireSites',
  'loadAssetTypes',
  'loadAssets',
  'retireLinksOfRetiredSites',
  'resolveSites',
  'feedProjectFields',
  'insertAssets',
  'placeAssets',
  'updateAssets',
  'markSeen',
  'retireProjects',
  'addLinkTodos',
  'writeSyncRun',
] as const satisfies readonly (keyof CatalogueRepository)[];

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-06j: races',
  { timeout: 300_000 },
  () => {
    let rig: Rig;
    let holder: pg.Client;
    let clock = 0;

    beforeAll(async () => {
      rig = await createRig();
      holder = new pg.Client({ connectionString: rig.testDb.adminUrl });
      await holder.connect();
      // Signed in and cached before any lock on the audit log, so no sign-in row waits for it.
      await rig.call('GET', '/me');
    }, 180_000);
    afterAll(async () => {
      await holder?.end();
      await rig?.close();
    }, 180_000);
    beforeEach(async () => {
      await rig.reset();
      clock = Date.now() - 20 * HOUR;
    });

    const sync = (
      sites: Parameters<Rig['sync']>[0],
      options: Partial<Parameters<Rig['sync']>[1]> = {},
    ) => rig.sync(sites, { at: new Date((clock += HOUR)), create: true, ...options });
    const state = async () =>
      (
        await rig.q<{ site: boolean; links: { retired: boolean; unlinked: boolean }[] | null }>(
          `SELECT s.retired_at IS NOT NULL AS site,
                  (SELECT json_agg(json_build_object('retired', l.retired_at IS NOT NULL,
                                                     'unlinked', l.unlinked_at IS NOT NULL) ORDER BY l.linked_at)
                     FROM core.project_source l WHERE l.external_id = s.external_id) AS links
             FROM core.source_site s WHERE s.external_id = 'OLD'`,
        )
      )[0]!;
    const RETIRED = { site: true, links: [{ retired: true, unlinked: false }] };
    const LIVE = { site: false, links: [{ retired: false, unlinked: false }] };
    const retireAudits = async () =>
      (
        await rig.q(
          `SELECT 1 FROM audit.log WHERE target_type = 'source_site' AND target_id = $1`,
          await rig.siteId('OLD'),
        )
      ).length;
    /** OLD has a project of its own and was missing from the last two lists (blocked: only NEW was listed). */
    const dueSite = async () => {
      await sync(complete('OLD'));
      await sync(complete('OLD'));
      await sync(complete('NEW'));
      expect((await sync(complete('NEW'))).blocked).toEqual(['no_overlap']);
    };
    /** Until `n` sessions of that application wait for a lock. Fails, never passes, when it does not happen. */
    const waiting = async (application: string, n: number) => {
      for (let i = 0; i < 400; i++) {
        const rows = await rig.q(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
          application,
        );
        if (rows.length >= n) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`${n} session(s) of ${application} never waited`);
    };
    /** Runs `work` while this test holds `lock`; `release` lets the others go on. */
    async function whileHeld<T>(lock: string, work: (release: () => Promise<void>) => Promise<T>) {
      await holder.query('BEGIN');
      let open = true;
      const release = async () => {
        if (open) await holder.query('ROLLBACK');
        open = false;
      };
      try {
        await holder.query(lock);
        return await work(release);
      } finally {
        await release();
      }
    }
    /** Every admin change stops at its audit row, the last thing it writes: all its changes and locks are in place. */
    const AUDIT_STOP = 'LOCK TABLE audit.log IN SHARE MODE';
    async function inOrder(
      first: () => PromiseLike<Response>,
      second: () => PromiseLike<Response>,
    ): Promise<[Response, Response]> {
      return whileHeld(AUDIT_STOP, async (release) => {
        const a = Promise.resolve(first());
        await waiting(API_APP, 1);
        const b = Promise.resolve(second());
        await waiting(API_APP, 2);
        await release();
        return Promise.all([a, b]);
      });
    }

    describe('a retire between two steps of a catalogue run', () => {
      it.each(STEPS)('before %s, the source still lists the new id only', async (step) => {
        await dueSite();
        const id = await rig.siteId('OLD');
        let res: Response | undefined;
        const during = await sync(complete('NEW'), {
          assets: [assetOf('a-1', 'OLD'), assetOf('a-2', 'NEW')],
          repo: before(rig.repo, step, async () => {
            res = await rig.retire(id);
          }),
        });
        // A step this run does not need (no row to write) is not called: then the retire comes after the run.
        res ??= await rig.retire(id);
        expect(res.statusCode, res.body).toBe(200);
        expect(['ok', 'partial']).toContain(during.status);
        expect(await state()).toEqual(RETIRED);
        expect(await retireAudits()).toBe(1);
        expect(await sync(complete('NEW'), { assets: [assetOf('a-2', 'NEW')] })).toMatchObject({
          blocked: [],
        });
        expect(await state()).toEqual(RETIRED);
      });

      it.each(STEPS)('before %s, the source lists the old id again', async (step) => {
        await dueSite();
        const id = await rig.siteId('OLD');
        let res: Response | undefined;
        const during = await sync(complete('NEW', 'OLD'), {
          assets: [assetOf('a-1', 'OLD')],
          repo: before(rig.repo, step, async () => {
            res = await rig.retire(id);
          }),
        });
        res ??= await rig.retire(id);
        // Once this run has written the site, it is not missing any more.
        const written = STEPS.indexOf(step) > STEPS.indexOf('upsertSites');
        expect(res.statusCode, res.body).toBe(written ? 409 : 200);
        expect(during.status).toBe('ok');
        expect(await state()).toEqual(LIVE);
        expect(await retireAudits()).toBe(written ? 0 : 1);
        await sync(complete('NEW', 'OLD'));
        expect(await state()).toEqual(LIVE);
      });
    });

    describe('a retire between two steps of a run that retires the same site by itself', () => {
      const reached = new Set<string>();
      it.each(STEPS)('before %s', async (step) => {
        const cap = (n: number) =>
          rig.q(
            `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_max_sites_per_run'`,
            String(n),
          );
        const dg = assetOf('a-1', 'OLD');
        await sync(complete('OLD', 'KEEP'));
        await sync(complete('OLD', 'KEEP'), { assets: [dg] });
        await cap(0);
        await sync(complete('KEEP'));
        expect((await sync(complete('KEEP'))).blocked).toEqual(['over_cap']);
        await cap(1);
        const id = await rig.siteId('OLD');
        let res: Response | undefined;
        // A changed name and new assets, so the steps that write assets have something to do.
        const during = await sync(complete('KEEP'), {
          assets: [{ ...dg, name: 'Renamed' }, assetOf('a-2', 'KEEP'), assetOf('a-3')],
          repo: before(rig.repo, step, async () => {
            reached.add(step);
            res = await rig.retire(id);
          }),
        });
        expect(res?.statusCode, res?.body).toBe(200);
        expect(during).toMatchObject({ status: 'ok', blocked: [] });
        expect(await state()).toEqual(RETIRED);
        // The admin was first, or the worker was and the admin gets the retired site.
        const adminFirst = STEPS.indexOf(step) <= STEPS.indexOf('retireSites');
        expect(await retireAudits()).toBe(adminFirst ? 1 : 0);
        await sync(complete('KEEP'), { assets: [dg] });
        expect(await state()).toEqual(RETIRED);
      });
      it('every step was really reached', () => {
        expect([...reached].sort()).toEqual([...STEPS].sort());
      });
    });

    describe('a retire that is not committed yet while a whole run goes on', () => {
      it.each([
        ['lists the old id again', ['NEW', 'OLD'], LIVE],
        ['does not list it, an asset names it', ['NEW'], RETIRED],
      ] as const)('the run %s', async (_label, listed, end) => {
        await dueSite();
        const id = await rig.siteId('OLD');
        const [res, run] = await whileHeld(AUDIT_STOP, async (release) => {
          const retiring = Promise.resolve(rig.retire(id));
          await waiting(API_APP, 1);
          const running = sync(complete(...listed), { assets: [assetOf('a-1', 'OLD')] });
          await waiting(WORKER_APP, 1);
          await release();
          return Promise.all([retiring, running]);
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(['ok', 'partial']).toContain(run.status);
        expect(await state()).toEqual(end);
        await sync(complete(...listed));
        expect(await state()).toEqual(end);
      });

      it('the worker is writing the site list: the retire waits, then is refused or undone, never half done', async () => {
        await dueSite();
        const id = await rig.siteId('OLD');
        const [res, run] = await whileHeld(
          `SELECT 1 FROM core.source_site WHERE external_id = 'NEW' FOR UPDATE`,
          async (release) => {
            const running = sync(complete('OLD', siteOf('NEW', { name: 'Renamed' })));
            await waiting(WORKER_APP, 1);
            const retiring = Promise.resolve(rig.retire(id));
            // Either it waits for the worker's row of OLD, or the worker has not come to OLD yet and it is done.
            await Promise.race([retiring, waiting(API_APP, 1)]);
            await release();
            return Promise.all([retiring, running]);
          },
        );
        expect([200, 409]).toContain(res.statusCode);
        expect(res.body).not.toContain('data_busy');
        expect(run.status).toBe('ok');
        expect(await state()).toEqual(LIVE);
      });

      it('the worker retires the same site at that moment: the admin gets the retired site, nothing is audited', async () => {
        await sync(complete('OLD', 'KEEP'));
        await sync(complete('OLD', 'KEEP'));
        await sync(complete('KEEP'));
        const id = await rig.siteId('OLD');
        const [res, run] = await whileHeld(
          `SELECT 1 FROM core.project_source WHERE external_id = 'OLD' FOR UPDATE`,
          async (release) => {
            const running = sync(complete('KEEP'));
            await waiting(WORKER_APP, 1); // its record is written, the link is not
            const retiring = Promise.resolve(rig.retire(id));
            await waiting(API_APP, 1);
            await release();
            return Promise.all([retiring, running]);
          },
        );
        expect(run).toMatchObject({ status: 'ok', blocked: [] });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json()).toMatchObject({ retirable: false, retiredAt: expect.any(String) });
        expect(await state()).toEqual(RETIRED);
        expect(await retireAudits()).toBe(0);
      });
    });

    describe('a retire and another admin change of the link, in both orders', () => {
      const linkOf = async () =>
        (
          await rig.q<{ id: string; project: string }>(
            `SELECT id, project_id AS project FROM core.project_source
              WHERE external_id = 'OLD' AND unlinked_at IS NULL`,
          )
        )[0]!;

      it('two admins: one change, one audit row, the same answer', async () => {
        await dueSite();
        const id = await rig.siteId('OLD');
        const [a, b] = await inOrder(
          () => rig.retire(id, { reason: 'one' }),
          () => rig.retire(id, { reason: 'two' }),
        );
        expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
        expect(a.json()).toEqual(b.json());
        expect(await retireAudits()).toBe(1);
        expect(await state()).toEqual(RETIRED);
      });

      it.each([true, false])('unlink (retire first: %s)', async (retireFirst) => {
        await dueSite();
        const id = await rig.siteId('OLD');
        const link = await linkOf();
        const retire = () => rig.retire(id);
        const unlink = () =>
          rig.call('POST', `/admin/projects/${link.project}/sources/${link.id}/unlink`, {});
        const both = await (retireFirst ? inOrder(retire, unlink) : inOrder(unlink, retire));
        expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
        expect(await state()).toEqual({
          site: true,
          links: [{ retired: retireFirst, unlinked: true }],
        });
        const [row] = await rig.q<{ link: string | null }>(
          `SELECT details->'after'->>'retiredLinkId' AS link FROM audit.log WHERE target_id = $1`,
          id,
        );
        expect(row!.link).toBe(retireFirst ? link.id : null);
      });

      it.each([true, false])('feedsFields (retire first: %s)', async (retireFirst) => {
        await dueSite();
        const id = await rig.siteId('OLD');
        const link = await linkOf();
        const retire = () => rig.retire(id);
        const feeds = () =>
          rig.call('PATCH', `/admin/projects/${link.project}/sources/${link.id}`, {
            feedsFields: false,
          });
        const both = await (retireFirst ? inOrder(retire, feeds) : inOrder(feeds, retire));
        expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
        expect(await state()).toEqual(RETIRED);
        expect(
          await rig.q(`SELECT feeds_fields FROM core.project_source WHERE id = $1`, link.id),
        ).toEqual([{ feeds_fields: false }]);
      });

      it.each([
        ['link', true],
        ['link', false],
        ['confirm', true],
        ['confirm', false],
      ] as const)('%s (retire first: %s)', async (how, retireFirst) => {
        const made = await rig.call('POST', '/admin/projects', { name: 'Site OLD' });
        const project = made.json<{ id: string }>().id;
        await sync(complete('OLD'), { create: false });
        await sync(complete('NEW'), { create: false });
        await sync(complete('NEW'), { create: false });
        const id = await rig.siteId('OLD');
        const [todo] = await rig.q<{ id: string; suggested: string | null }>(
          `SELECT id, suggested_project_id AS suggested FROM integration.link_todo WHERE external_id = 'OLD'`,
        );
        expect(todo!.suggested).toBe(project);
        const retire = () => rig.retire(id);
        const other = () =>
          how === 'link'
            ? rig.call('POST', `/admin/projects/${project}/sources`, {
                sourceSystem: 'datoms',
                externalId: 'OLD',
                feedsFields: false,
              })
            : rig.call('POST', `/admin/link-todo/${todo!.id}/confirm`);
        const both = await (retireFirst ? inOrder(retire, other) : inOrder(other, retire));
        expect(both.map((r) => r.statusCode)).toEqual(retireFirst ? [200, 201] : [201, 200]);
        // A link made after the record was retired is the admin's own decision and stays (Q124); one made before goes.
        const end = { site: true, links: [{ retired: !retireFirst, unlinked: false }] };
        expect(await state()).toEqual(end);
        await sync(complete('NEW'), { create: false });
        expect(await state()).toEqual(end);
      });
    });

    it('the audit row cannot be written: nothing is retired', async () => {
      await dueSite();
      const id = await rig.siteId('OLD');
      await rig.q(`CREATE FUNCTION public.qa_06j_fail() RETURNS trigger LANGUAGE plpgsql AS $$
                   BEGIN RAISE EXCEPTION 'no audit today'; END $$`);
      await rig.q(`CREATE TRIGGER qa_06j_fail BEFORE INSERT ON audit.log FOR EACH ROW
                   WHEN (NEW.target_type = 'source_site') EXECUTE FUNCTION public.qa_06j_fail()`);
      try {
        const res = await rig.retire(id);
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('no audit today');
        expect(await state()).toEqual(LIVE);
      } finally {
        await rig.q(`DROP TRIGGER qa_06j_fail ON audit.log`);
        await rig.q(`DROP FUNCTION public.qa_06j_fail()`);
      }
      expect((await rig.retire(id)).statusCode).toBe(200);
    });
  },
);

/** The worker's store, with `action` once right before the first call of `step`. */
function before(
  repo: CatalogueRepository,
  step: (typeof STEPS)[number],
  action: () => Promise<void>,
): CatalogueRepository {
  let done = false;
  return new Proxy(repo, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]): Promise<unknown> => {
        if (key === step && !done) {
          done = true;
          await action();
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
