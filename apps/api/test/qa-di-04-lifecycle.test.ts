import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { dataIssueItemSchema, myDataIssuePageSchema } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFixture,
  type Fixture,
  HOUR,
  MINUTE,
  NO_SUCH,
  problemBody,
  type UserKey,
} from './helpers/data-issues-fixture.js';
import {
  A,
  B,
  C,
  D,
  E,
  getCount,
  getPage,
  ids,
  markRead,
  patchStatus,
  type Recipient,
  RECIPIENTS,
} from './qa-di-04-fixture.js';

/**
 * QA DI-04: a report's life (resolve, reopen, resolve again: who, when, the note and the audit rows each time), a
 * report whose asset or project changed after it was sent (per role, on all four endpoints), and strict requests.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA DI-04: resolve cycles, moved and retired data, strict requests (PostgreSQL)',
  () => {
    let f: Fixture;
    let reporter: string;

    beforeAll(async () => {
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      reporter = await f.addUser('QA reporter');
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });
    beforeEach(async () => {
      await f.admin.query('TRUNCATE events.data_issue_read, events.data_issue');
    });

    const dbClock = async (): Promise<number> => {
      const { rows } = await f.admin.query<{ t: string }>(
        'SELECT extract(epoch FROM clock_timestamp()) * 1000 AS t',
      );
      return Number(rows[0]?.t);
    };

    describe('resolve, reopen, resolve again', () => {
      interface Step {
        by: Recipient;
        body: { status: 'open' | 'resolved'; note?: string };
      }
      const steps: Step[] = [
        { by: 'project_manager', body: { status: 'resolved', note: 'First check' } },
        { by: 'leadership', body: { status: 'open' } },
        { by: 'admin', body: { status: 'resolved', note: 'Second, longer check' } },
        { by: 'project_manager', body: { status: 'open' } },
        { by: 'leadership', body: { status: 'resolved' } },
        { by: 'leadership', body: { status: 'open' } },
        { by: 'leadership', body: { status: 'resolved', note: 'Last' } },
      ];

      it('stamps the resolver, the time and the note of the last resolve only, and audits every step once', async () => {
        const asset = await f.addAsset(C, 'DG of the cycle');
        const id = await f.addReport({
          project: C,
          asset,
          parameterKey: 'qa_hz',
          by: 'site_user',
          description: 'The frequency looks wrong',
          context: 'device_card',
          at: new Date(Date.now() - HOUR),
        });
        const original = (await getPage(f, 'admin', '')).items[0];
        expect(original?.id).toBe(id);
        const unchanged = ({
          id: i,
          reportedAt,
          project,
          asset: a,
          parameter,
          context,
          description,
          reporter: r,
        }: NonNullable<typeof original>) => ({
          i,
          reportedAt,
          project,
          a,
          parameter,
          context,
          description,
          r,
        });

        let lastResolvedAt = 0;
        for (const [n, { by, body }] of steps.entries()) {
          const before = await dbClock();
          const res = await patchStatus(f, by, id, body);
          const after = await dbClock();
          expect(res.statusCode, res.body).toBe(200);
          const item = dataIssueItemSchema.parse(res.json());
          const label = `step ${n + 1}`;
          if (body.status === 'resolved') {
            expect(item.resolvedBy?.id, label).toBe(f.userIds[by]);
            expect(item.resolutionNote, label).toBe(body.note ?? null);
            const at = Date.parse(item.resolvedAt ?? '');
            expect(at).toBeGreaterThanOrEqual(Math.floor(before));
            expect(at).toBeLessThanOrEqual(Math.ceil(after));
            expect(at).toBeGreaterThan(lastResolvedAt); // a new time, not the first one
            lastResolvedAt = at;
          } else {
            // Nothing of the resolution survives a reopen, the note included (plan DI-04 endpoint 4).
            expect(item, label).toMatchObject({
              status: 'open',
              resolvedAt: null,
              resolvedBy: null,
              resolutionNote: null,
            });
          }
          // The report itself never changes, and the list shows what the PATCH answered.
          expect(unchanged(item)).toEqual(unchanged(original as NonNullable<typeof original>));
          const listed = (await getPage(f, by, '?status=all')).items;
          expect(listed).toEqual([item]);

          // The reporter sees the status, the time and the note, never who resolved it.
          const mineRes = await f.req('GET', '/v1/data-issues/mine', 'site_user');
          const mine = myDataIssuePageSchema.parse(mineRes.json()).items[0];
          expect(mine, label).toMatchObject({
            id,
            status: body.status,
            resolvedAt: item.resolvedAt,
            resolutionNote: item.resolutionNote,
          });
          expect(mineRes.body).not.toContain(f.userIds[by]);
        }

        const { rows } = await f.admin.query<{
          user_id: string;
          target_type: string;
          details: Record<string, unknown>;
          raw: string;
        }>(
          `SELECT user_id, target_type, details, row_to_json(l)::text AS raw FROM audit.log l
            WHERE target_id = $1 ORDER BY id`,
          [id],
        );
        expect(rows).toHaveLength(steps.length);
        rows.forEach((row, n) => {
          const { by, body } = steps[n] as Step;
          const { actor, ...details } = row.details;
          expect(actor).toBeDefined();
          expect(row).toMatchObject({ user_id: f.userIds[by], target_type: 'data_issue' });
          expect(details).toEqual({
            projectId: C,
            before: body.status === 'resolved' ? 'open' : 'resolved',
            after: body.status,
            noteLength: body.note?.length ?? 0,
          });
          expect(row.raw).not.toMatch(/First check|Second, longer|Last|frequency looks wrong/);
        });
      });

      it('changes the one report only, and the read state of the resolver only (Q210)', async () => {
        const id = await f.addReport({ project: C, by: reporter });
        const other = await f.addReport({ project: C, by: reporter });
        await markRead(f, 'leadership', { ids: [id] });
        for (const status of ['resolved', 'open', 'resolved']) {
          expect((await patchStatus(f, 'admin', id, { status })).statusCode).toBe(200);
        }
        const { rows } = await f.admin.query<{ id: string; status: string }>(
          'SELECT id, status FROM events.data_issue',
        );
        expect(new Map(rows.map((r) => [r.id, r.status]))).toEqual(
          new Map([
            [id, 'resolved'],
            [other, 'open'],
          ]),
        );
        // Resolving marks it read for the resolver, once; leadership's read row stays, and nobody else gets one.
        const read = await f.admin.query<{ user_id: string; data_issue_id: string }>(
          'SELECT user_id, data_issue_id FROM events.data_issue_read',
        );
        expect(read.rows.map((r) => r.data_issue_id)).toEqual([id, id]);
        expect(read.rows.map((r) => r.user_id).sort()).toEqual(
          [f.userIds['leadership'], f.userIds['admin']].sort(),
        );
      });

      it('an id in capitals is the same report, and is audited under its stored id', async () => {
        const id = await f.addReport({ project: A, by: reporter });
        const res = await patchStatus(f, 'project_manager', id.toUpperCase(), {
          status: 'resolved',
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json<{ id: string }>().id).toBe(id);
        const { rows } = await f.admin.query('SELECT 1 FROM audit.log WHERE target_id = $1', [id]);
        expect(rows).toHaveLength(1);
      });
    });

    describe('the asset or the project changed after the report', () => {
      /** Who sees the report, on all four endpoints. */
      const expectVisible = async (
        id: string,
        project: string,
        assetId: string | null,
        visible: Record<Recipient, boolean>,
      ): Promise<void> => {
        for (const user of RECIPIENTS) {
          const sees = visible[user];
          const label = `${user} ${sees ? 'sees' : 'does not see'} it`;
          const listed = (await getPage(f, user, '?status=all')).items.find((i) => i.id === id);
          expect(listed !== undefined, label).toBe(sees);
          if (assetId !== null) {
            const byAsset = await getPage(f, user, `?status=all&assetId=${assetId}`);
            expect(ids(byAsset.items), label).toEqual(sees ? [id] : []);
          }
          if (sees) expect(listed?.project.id).toBe(project);
          expect((await getCount(f, user)).count, label).toBe(sees ? 1 : 0);
          expect((await markRead(f, user, { ids: [id] })).marked, label).toBe(sees ? 1 : 0);
          expect((await getCount(f, user)).count).toBe(0);
          for (const status of ['resolved', 'open']) {
            const res = await patchStatus(f, user, id, { status });
            expect(res.statusCode, label).toBe(sees ? 200 : 404);
          }
        }
      };
      const everyone = { admin: true, leadership: true, project_manager: true };

      it("moved to a project the recipient cannot see: stays with the old project's recipients, with the current name", async () => {
        const asset = await f.addAsset(A, 'Old name');
        const id = await f.addReport({ project: A, asset, by: reporter });
        await f.admin.query(
          `UPDATE core.asset SET project_id = $2, name = 'New name in B' WHERE id = $1`,
          [asset, B],
        );
        await expectVisible(id, A, asset, everyone);
        const [item] = (await getPage(f, 'project_manager', '')).items;
        expect(item?.asset).toMatchObject({ id: asset, name: 'New name in B' });
      });

      it('moved from a project the recipient cannot see into theirs: the old report stays hidden from them', async () => {
        const asset = await f.addAsset(B, 'DG from B');
        const id = await f.addReport({ project: B, asset, by: reporter });
        await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [asset, A]);
        await expectVisible(id, B, asset, { ...everyone, project_manager: false });
      });

      it.each([
        ['unassigned (no project now)', 'UPDATE core.asset SET project_id = NULL WHERE id = $1'],
        ['retired', 'UPDATE core.asset SET retired_at = now() WHERE id = $1'],
        [
          'retired and unassigned',
          'UPDATE core.asset SET retired_at = now(), project_id = NULL WHERE id = $1',
        ],
      ])('the asset is %s: the report stays complete for every recipient', async (_, change) => {
        const asset = await f.addAsset(D, 'DG that left');
        const id = await f.addReport({ project: D, asset, parameterKey: 'qa_hz', by: reporter });
        await f.admin.query(change, [asset]);
        await expectVisible(id, D, asset, everyone);
        const [item] = (await getPage(f, 'project_manager', '')).items;
        expect(item).toMatchObject({
          asset: { id: asset, name: 'DG that left' },
          parameter: { key: 'qa_hz', displayName: null }, // no name known: null, never a guess
        });
      });

      it('the project is retired: only the all-projects admin still has it; restored, everyone has it again', async () => {
        const asset = await f.addAsset(D, 'DG of D');
        const id = await f.addReport({ project: D, asset, by: reporter });
        await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [D]);
        try {
          await expectVisible(id, D, asset, {
            admin: true,
            leadership: false,
            project_manager: false,
          });
          // Filtering by the retired project: the one 404 for both, a list for the admin.
          const bodies = new Set<string>();
          for (const user of ['leadership', 'project_manager'] as const) {
            for (const project of [D, NO_SUCH]) {
              const res = await f.req('GET', `/v1/data-issues?projectId=${project}`, user);
              expect(res.statusCode).toBe(404);
              bodies.add(problemBody(res));
            }
          }
          expect(bodies.size).toBe(1);
          expect(ids((await getPage(f, 'admin', `?projectId=${D}`)).items)).toEqual([id]);
        } finally {
          await f.admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [D]);
        }
        // The admin's read row was kept; the others never read it.
        expect((await getCount(f, 'admin')).count).toBe(0);
        await f.admin.query('TRUNCATE events.data_issue_read');
        await expectVisible(id, D, asset, everyone);
      });

      it('a report without an asset on a project the project manager does not have: 404 and no trace', async () => {
        const id = await f.addReport({ project: E, by: reporter });
        await expectVisible(id, E, null, { ...everyone, project_manager: false });
      });
    });

    describe('strict requests', () => {
      const status = async (
        method: 'GET' | 'POST' | 'PATCH',
        url: string,
        body?: unknown,
        user: UserKey = 'project_manager',
      ): Promise<number> => (await f.req(method, url, user, body)).statusCode;

      it.each([
        'foo=1',
        'projectID=00000000-0000-4000-8000-00000000e001',
        'reportedBy=me',
        'resolvedBy=me',
        'unread=TRUE',
        'unread=',
        'unread=1',
        'status=',
        'status=open&status=resolved',
        'status[]=open',
        'projectId=',
        'assetId=',
        'assetId=1',
        'cursor=',
        `cursor=${'a'.repeat(1_025)}`,
        'limit=',
        'limit=1.5',
        'limit=-1',
        'limit=ten',
        'from=2026-01-01',
        'from=1999-12-31T23:59:59Z',
        'to=2101-01-01T00:00:00Z',
        'to=now',
      ])('GET /data-issues?%s is 422', async (query) => {
        expect(await status('GET', `/v1/data-issues?${query}`)).toBe(422);
      });

      it.each(['status=all', 'unread=true', 'limit=1', 'projectId=', 'projectId=1', 'assetId=1'])(
        'GET /data-issues/unread-count?%s is 422',
        async (query) => {
          expect(await status('GET', `/v1/data-issues/unread-count?${query}`)).toBe(422);
        },
      );

      it('a refused mark read or PATCH body is 422 and changes nothing', async () => {
        const id = await f.addReport({
          project: A,
          by: reporter,
          at: new Date(Date.now() - MINUTE),
        });
        const read: unknown[] = [
          { ids: [id], all: undefined, user: 'x' },
          { ids: [id], readAt: new Date().toISOString() },
          { ids: [id], all: true },
          { ids: [id, 'x'] },
          { ids: id },
          { ids: null, all: true },
          { all: 'true' },
          { all: 1 },
          { all: true, projectId: 'x' },
          { all: true, projectId: null },
          { all: true, assetId: NO_SUCH },
          { projectId: A },
          [],
        ];
        for (const body of read) {
          expect(await status('POST', '/v1/data-issues/read', body), JSON.stringify(body)).toBe(
            422,
          );
        }
        const patch: unknown[] = [
          { status: 'resolved', id },
          { status: 'resolved', projectId: B },
          { status: 'resolved', read: true },
          { status: 'resolved', resolutionNote: 'x' },
          { status: 'resolved', note: null },
          { status: 'resolved', note: '' },
          { status: 'open', note: '' },
          { status: ['resolved'] },
          { status: null },
          { note: 'x' },
        ];
        for (const body of patch) {
          expect(await status('PATCH', `/v1/data-issues/${id}`, body), JSON.stringify(body)).toBe(
            422,
          );
        }
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 1,
          capped: false,
          windowDays: 30,
        });
        const { rows } = await f.admin.query('SELECT 1 FROM audit.log WHERE target_id = $1', [id]);
        expect(rows).toEqual([]);
      });

      it('a note at its limits: 1,000 characters (code points) and 20 lines are stored, one more of either is 422', async () => {
        const id = await f.addReport({ project: A, by: reporter });
        const emoji = '\u{1F527}'; // 2 UTF-16 units, 1 character
        const url = `/v1/data-issues/${id}`;
        const twenty = Array(20).fill('line').join('\n');
        expect(await status('PATCH', url, { status: 'resolved', note: emoji.repeat(1_001) })).toBe(
          422,
        );
        expect(await status('PATCH', url, { status: 'resolved', note: `${twenty}\nline` })).toBe(
          422,
        );
        for (const note of [emoji.repeat(1_000), twenty]) {
          const res = await patchStatus(f, 'project_manager', id, { status: 'resolved', note });
          expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
          expect(dataIssueItemSchema.parse(res.json()).resolutionNote).toBe(note);
          expect(await status('PATCH', url, { status: 'open' })).toBe(200);
        }
        const { rows } = await f.admin.query<{ n: number }>(
          `SELECT (details->>'noteLength')::int AS n FROM audit.log WHERE target_id = $1 ORDER BY id`,
          [id],
        );
        expect(rows.map((r) => r.n)).toEqual([1_000, 0, twenty.length, 0]);
      });
    });
  },
);
