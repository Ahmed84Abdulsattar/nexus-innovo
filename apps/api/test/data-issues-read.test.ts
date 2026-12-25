import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  dataIssuePageSchema,
  dataIssueUnreadCountSchema,
  markDataIssuesReadResponseSchema,
  type DataIssuePage,
  type DataIssueUnreadCount,
  type MarkDataIssuesReadResponse,
} from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  C,
  createFixture,
  DAY,
  type Fixture,
  HOUR,
  MINUTE,
  NO_SUCH,
  type UserKey,
} from './helpers/data-issues-fixture.js';

/**
 * DI-04: GET /v1/data-issues, GET /v1/data-issues/unread-count and POST /v1/data-issues/read as the nexus_api role
 * (plan docs/sprints/Q64-data-issue.md DI-04). Projects: A = P1, C = P2 (project manager and site user), D = P4
 * (project manager), E = P6 and F = P7 (admin and leadership only), B = P5 (site user only).
 */
const D = '00000000-0000-4000-8000-00000000e004';
const E = '00000000-0000-4000-8000-00000000e006';
const F = '00000000-0000-4000-8000-00000000e007';

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'data issues: recipients list, unread count, mark read (PostgreSQL)',
  () => {
    let f: Fixture;
    let reporter: string;

    beforeAll(async () => {
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      reporter = await f.addUser('Rana Reporter');
    }, 180_000);

    afterAll(async () => {
      await f?.close();
    });

    const page = async (
      query: string,
      user: UserKey = 'project_manager',
    ): Promise<DataIssuePage> => {
      const res = await f.req('GET', `/v1/data-issues${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return dataIssuePageSchema.parse(res.json());
    };
    const count = async (
      query = '',
      user: UserKey = 'project_manager',
    ): Promise<DataIssueUnreadCount> => {
      const res = await f.req('GET', `/v1/data-issues/unread-count${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return dataIssueUnreadCountSchema.parse(res.json());
    };
    const mark = async (
      body: unknown,
      user: UserKey = 'project_manager',
    ): Promise<MarkDataIssuesReadResponse> => {
      const res = await f.req('POST', '/v1/data-issues/read', user, body);
      expect(res.statusCode, res.body).toBe(200);
      return markDataIssuesReadResponseSchema.parse(res.json());
    };
    /** `n` open reports on `project` by `by`, `ageMinutes` old (spread by a second each), straight into the table. */
    const bulk = async (
      n: number,
      project: string,
      by: string,
      ageMinutes = 5,
    ): Promise<string[]> => {
      const { rows } = await f.admin.query<{ id: string }>(
        `INSERT INTO events.data_issue (project_id, context, description, reported_by, reported_at)
         SELECT $1, 'project', 'Bulk ' || g, $2, now() - make_interval(mins => $3::int) - make_interval(secs => g)
           FROM generate_series(1, $4::int) g RETURNING id`,
        [project, by, ageMinutes, n],
      );
      return rows.map((r) => r.id);
    };
    const readRows = async (user: UserKey): Promise<number> => {
      const { rows } = await f.admin.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM events.data_issue_read WHERE user_id = $1',
        [f.userIds[user]],
      );
      return rows[0]?.n ?? -1;
    };

    describe('GET /v1/data-issues', () => {
      it('returns each item as stored, with the reporter, the resolver, read, and the current asset name', async () => {
        const asset = await f.addAsset(A, 'DG A old name');
        await f.admin.query(
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name)
           VALUES ('datoms', 'DG Set', 'di04_hz', 'Frequency')`,
        );
        const description = 'Line one\nLine two <b>not html</b>';
        const open = await f.addReport({
          project: A,
          asset,
          parameterKey: 'di04_hz',
          by: reporter,
          description,
          context: 'device_card',
          at: new Date(Date.now() - 2 * MINUTE),
        });
        const resolved = await f.addReport({
          project: A,
          by: reporter,
          resolvedBy: 'leadership',
          note: 'Checked on site',
          at: new Date(Date.now() - 3 * MINUTE),
        });
        const own = await f.addReport({ project: A, by: 'project_manager' });
        await f.admin.query(`UPDATE core.asset SET name = 'DG A new name' WHERE id = $1`, [asset]);

        const all = await page(`?projectId=${A}&status=all`);
        const byId = new Map(all.items.map((i) => [i.id, i]));
        const item = byId.get(open);
        expect(item).toMatchObject({
          project: { id: A, name: 'Sample project 01' },
          asset: { id: asset, name: 'DG A new name' },
          parameter: { key: 'di04_hz', displayName: 'Frequency' },
          context: 'device_card',
          description,
          status: 'open',
          resolvedAt: null,
          resolutionNote: null,
          reporter: { id: reporter, displayName: 'Rana Reporter' },
          resolvedBy: null,
          read: false,
        });
        expect(item?.asset?.externalId).toMatch(/^di-04-asset-/);
        expect(byId.get(resolved)).toMatchObject({
          status: 'resolved',
          resolutionNote: 'Checked on site',
          resolvedBy: { id: f.userIds['leadership'] },
        });
        expect(byId.get(resolved)?.resolvedAt).not.toBeNull();
        // The caller's own report is never unread.
        expect(byId.get(own)?.read).toBe(true);
        // Newest first.
        const times = all.items.map((i) => i.reportedAt);
        expect([...times].sort().reverse()).toEqual(times);
      });

      it('filters by status (default open), project, asset and unread', async () => {
        const openOnly = await page(`?projectId=${A}`);
        expect(openOnly.items.every((i) => i.status === 'open')).toBe(true);
        const resolved = await page(`?projectId=${A}&status=resolved`);
        expect(resolved.items.length).toBeGreaterThan(0);
        expect(resolved.items.every((i) => i.status === 'resolved')).toBe(true);
        const all = await page(`?projectId=${A}&status=all`);
        expect(all.items.length).toBe(openOnly.items.length + resolved.items.length);

        const assetId = all.items.find((i) => i.asset !== null)?.asset?.id as string;
        const byAsset = await page(`?status=all&assetId=${assetId}`);
        expect(byAsset.items.map((i) => i.asset?.id)).toEqual([assetId]);

        const c = await f.addReport({ project: C, by: reporter });
        const unread = await page('?unread=true&status=all');
        expect(unread.items.some((i) => i.id === c)).toBe(true);
        expect(unread.items.every((i) => !i.read)).toBe(true);
        await mark({ ids: [c] });
        const after = await page('?unread=true&status=all');
        expect(after.items.some((i) => i.id === c)).toBe(false);
        expect((await page(`?projectId=${C}`)).items.find((i) => i.id === c)?.read).toBe(true);
        // `unread=true` also keeps to the unread window (data_issue.unread_window_days), like the count.
        const old = await f.addReport({
          project: C,
          by: reporter,
          at: new Date(Date.now() - 31 * DAY),
        });
        const wide = `&from=${new Date(Date.now() - 60 * DAY).toISOString()}`;
        expect((await page(`?status=all${wide}`)).items.some((i) => i.id === old)).toBe(true);
        expect((await page(`?status=all&unread=true${wide}`)).items.some((i) => i.id === old)).toBe(
          false,
        );
      });

      it('takes a window on reportedAt: default 30 days ending at the database clock, at most 400 days', async () => {
        const justNow = await f.addReport({
          project: A,
          by: reporter,
          at: new Date(Date.now() - 1000),
        });
        const first = await page('?limit=1');
        expect(first.items[0]?.id).toBe(justNow);
        expect(Date.parse(first.window.to) - Date.parse(first.window.from)).toBe(30 * DAY);
        const now = Date.now();
        const bad = [
          `?from=${new Date(now - 401 * DAY).toISOString()}&to=${new Date(now).toISOString()}`,
          `?from=${new Date(now).toISOString()}&to=${new Date(now - DAY).toISOString()}`,
          '?limit=101',
          '?limit=0',
          '?status=closed',
          '?unread=yes',
          `?projectId=not-a-uuid`,
        ];
        for (const q of bad) {
          expect((await f.req('GET', `/v1/data-issues${q}`, 'project_manager')).statusCode, q).toBe(
            422,
          );
        }
      });

      it('pages with a keyset cursor bound to the filters and the window', async () => {
        await bulk(7, D, reporter);
        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
          const p: DataIssuePage = await page(
            `?projectId=${D}&limit=3${cursor ? `&cursor=${cursor}` : ''}`,
          );
          seen.push(...p.items.map((i) => i.id));
          cursor = p.nextCursor;
          pages += 1;
        } while (cursor !== null && pages < 10);
        const full = await page(`?projectId=${D}&limit=100`);
        expect(seen).toEqual(full.items.map((i) => i.id));
        expect(pages).toBe(3);

        const first = await page(`?projectId=${D}&limit=1`);
        const c = first.nextCursor as string;
        // Other filters, another window, the cursor of "mine", garbage: 422.
        for (const q of [
          `?projectId=${A}&limit=1&cursor=${c}`,
          `?projectId=${D}&status=all&limit=1&cursor=${c}`,
          `?projectId=${D}&unread=true&limit=1&cursor=${c}`,
          `?limit=1&cursor=${c}`,
          `?projectId=${D}&limit=1&from=${new Date(Date.now() - DAY).toISOString()}&cursor=${c}`,
          `?projectId=${D}&limit=1&cursor=garbage`,
          `?projectId=${D}&limit=1&cursor=${Buffer.from('{"a":1}').toString('base64url')}`,
        ]) {
          expect((await f.req('GET', `/v1/data-issues${q}`, 'project_manager')).statusCode, q).toBe(
            422,
          );
        }
        // A cursor of the recipients' list is not a cursor of "mine" (and the reverse).
        expect(
          (await f.req('GET', `/v1/data-issues/mine?limit=1&cursor=${c}`, 'project_manager'))
            .statusCode,
        ).toBe(422);
      });

      it('a tampered cursor only moves the position: scope is applied again, nothing invisible leaks', async () => {
        const hidden = await f.addReport({
          project: B,
          by: reporter,
          at: new Date(Date.now() - HOUR),
        });
        const { rows } = await f.admin.query<{ at: string }>(
          `SELECT to_char(reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
             FROM events.data_issue WHERE id = $1`,
          [hidden],
        );
        const first = await page('?status=all&limit=1');
        const decoded = JSON.parse(
          Buffer.from(first.nextCursor as string, 'base64url').toString(),
        ) as Record<string, string>;
        // Point the cursor just after the invisible report: it must not appear, everything else is visible.
        const later = new Date(Date.parse(rows[0]?.at as string) + 1)
          .toISOString()
          .replace('Z', '000Z');
        const forged = Buffer.from(
          JSON.stringify({ ...decoded, a: later, i: 'ffffffff-ffff-4fff-bfff-ffffffffffff' }),
        ).toString('base64url');
        const p = await page(`?status=all&limit=100&cursor=${forged}`);
        expect(p.items.some((i) => i.id === hidden)).toBe(false);
        expect(p.items.every((i) => [A, C, D].includes(i.project.id))).toBe(true);
        // Leadership does see it at the same position (the report exists; only scope hid it).
        const lead = await page('?status=all&limit=1', 'leadership');
        const leadDecoded = JSON.parse(
          Buffer.from(lead.nextCursor as string, 'base64url').toString(),
        ) as Record<string, string>;
        const leadForged = Buffer.from(
          JSON.stringify({ ...leadDecoded, a: later, i: 'ffffffff-ffff-4fff-bfff-ffffffffffff' }),
        ).toString('base64url');
        expect(
          (await page(`?status=all&limit=100&cursor=${leadForged}`, 'leadership')).items[0]?.id,
        ).toBe(hidden);
        // A cursor with an injected key, a non-time position, or a position outside its own window (year 0000 passes
        // the regex and the JS Date check but not PostgreSQL: it was a 500 before; security review L1): 422.
        const outside = [
          '0000-01-01T00:00:00.000000Z',
          '1999-12-31T23:59:59.999999Z',
          '2101-01-01T00:00:00.000000Z',
        ];
        for (const bad of [
          { ...decoded, x: 1 } as Record<string, unknown>,
          { ...decoded, a: "2026-01-01T00:00:00.000000Z'; --" },
          { ...decoded, i: 'not-a-uuid' },
          ...outside.map((a) => ({ ...decoded, a })),
          {
            ...decoded,
            a: new Date(Date.parse(decoded['f'] as string) - 1).toISOString().replace('Z', '000Z'),
          },
          {
            ...decoded,
            a: new Date(Date.parse(decoded['t'] as string) + 1).toISOString().replace('Z', '000Z'),
          },
        ]) {
          const c = Buffer.from(JSON.stringify(bad)).toString('base64url');
          const res = await f.req(
            'GET',
            `/v1/data-issues?status=all&cursor=${c}`,
            'project_manager',
          );
          expect(res.statusCode, JSON.stringify(bad['a'])).toBe(422);
        }
        // The same rule for /mine (one decoder).
        await f.addReport({ project: A, by: 'project_manager' });
        await f.addReport({ project: A, by: 'project_manager' });
        const mine = await f.req('GET', '/v1/data-issues/mine?limit=1', 'project_manager');
        const mineCursor = mine.json<{ nextCursor: string }>().nextCursor;
        const mineDecoded = JSON.parse(Buffer.from(mineCursor, 'base64url').toString()) as Record<
          string,
          string
        >;
        for (const a of outside) {
          const c = Buffer.from(JSON.stringify({ ...mineDecoded, a })).toString('base64url');
          const res = await f.req(
            'GET',
            `/v1/data-issues/mine?limit=1&cursor=${c}`,
            'project_manager',
          );
          expect(res.statusCode, a).toBe(422);
        }
      });
    });

    describe('response shapes (security review L2: the zod parse is not strict, so the keys are checked here)', () => {
      it('answers exactly the documented keys (docs/10), and never an email or an Entra oid', async () => {
        await f.admin.query(
          `UPDATE access.app_user SET email = $2 WHERE id = $1 AND email IS NULL`,
          [f.userIds['site_user'], 'di04-site-user@example.invalid'],
        );
        const asset = await f.addAsset(C, 'DG C');
        const id = await f.addReport({
          project: C,
          asset,
          parameterKey: 'di04_hz',
          by: 'site_user',
          resolvedBy: 'leadership',
          note: 'Done',
        });
        const res = await f.req(
          'GET',
          `/v1/data-issues?projectId=${C}&status=all&limit=100`,
          'project_manager',
        );
        expect(res.statusCode).toBe(200);
        const body = res.json<{ items: Record<string, Record<string, unknown>>[] }>();
        expect(Object.keys(body).sort()).toEqual(['items', 'nextCursor', 'window']);
        const itemKeys = [
          'asset',
          'context',
          'dataFrom',
          'dataTo',
          'description',
          'id',
          'parameter',
          'project',
          'read',
          'reportedAt',
          'reporter',
          'resolutionNote',
          'resolvedAt',
          'resolvedBy',
          'status',
        ];
        const check = (item: Record<string, Record<string, unknown>> | undefined): void => {
          expect(item).toBeDefined();
          expect(Object.keys(item ?? {}).sort()).toEqual(itemKeys);
          expect(Object.keys(item?.['project'] ?? {}).sort()).toEqual(['id', 'name']);
          expect(Object.keys(item?.['asset'] ?? {}).sort()).toEqual(['externalId', 'id', 'name']);
          expect(Object.keys(item?.['parameter'] ?? {}).sort()).toEqual(['displayName', 'key']);
          expect(Object.keys(item?.['reporter'] ?? {}).sort()).toEqual(['displayName', 'id']);
          expect(Object.keys(item?.['resolvedBy'] ?? {}).sort()).toEqual(['displayName', 'id']);
        };
        check(body.items.find((i) => (i['id'] as unknown) === id));
        // The PATCH answers the same item (here a same-status no-op).
        const patched = await f.req('PATCH', `/v1/data-issues/${id}`, 'project_manager', {
          status: 'resolved',
        });
        expect(patched.statusCode).toBe(200);
        check(patched.json());
        const count = await f.req('GET', '/v1/data-issues/unread-count', 'project_manager');
        expect(Object.keys(count.json<object>()).sort()).toEqual(['capped', 'count', 'windowDays']);
        const marked = await f.req('POST', '/v1/data-issues/read', 'project_manager', {
          ids: [id],
        });
        expect(Object.keys(marked.json<object>()).sort()).toEqual(['marked', 'more']);
        // No email and no Entra object id of anyone involved, anywhere in the raw bodies.
        const { rows } = await f.admin.query<{ email: string | null; oid: string }>(
          `SELECT email, entra_oid::text AS oid FROM access.app_user WHERE id = ANY($1::uuid[])`,
          [[f.userIds['site_user'], f.userIds['leadership'], f.userIds['project_manager']]],
        );
        expect(rows.some((r) => r.email !== null)).toBe(true);
        for (const raw of [res.body, patched.body]) {
          for (const r of rows) {
            if (r.email !== null) expect(raw.toLowerCase()).not.toContain(r.email.toLowerCase());
            expect(raw.toLowerCase()).not.toContain(r.oid.toLowerCase());
          }
          expect(raw).not.toMatch(/"(email|oid|entraOid|tenantId)"/);
        }
      });

      it('a query key that is not documented is 422, never ignored (security review I1)', async () => {
        for (const url of [
          `/v1/data-issues?projectid=${A}`,
          `/v1/data-issues?project=${A}`,
          `/v1/data-issues/unread-count?projectid=${A}`,
          '/v1/data-issues/mine?status=all',
        ]) {
          expect((await f.req('GET', url, 'project_manager')).statusCode, url).toBe(422);
        }
      });
    });

    describe('GET /v1/data-issues/unread-count', () => {
      it('counts open, recent reports of others that the caller has not read', async () => {
        const base = (await count(`?projectId=${D}`)).count;
        const others = await bulk(3, D, reporter, 1);
        await bulk(2, D, f.userIds['project_manager'], 1); // own: never counted
        await f.addReport({ project: D, by: reporter, resolvedBy: 'admin' }); // resolved: not counted
        await f.addReport({ project: D, by: reporter, at: new Date(Date.now() - 31 * DAY) }); // outside the window
        expect(await count(`?projectId=${D}`)).toEqual({
          count: base + 3,
          capped: false,
          windowDays: 30,
        });
        await mark({ ids: [others[0]] });
        expect(await count(`?projectId=${D}`)).toEqual({
          count: base + 2,
          capped: false,
          windowDays: 30,
        });
        // The window is the deploy-only setting.
        await f.setSetting('data_issue.unread_window_days', 40);
        expect(await count(`?projectId=${D}`)).toEqual({
          count: base + 3,
          capped: false,
          windowDays: 40,
        });
        await f.setSetting('data_issue.unread_window_days', 30);
        // Leadership counts every one of them that it did not send.
        expect((await count(`?projectId=${D}`, 'leadership')).count).toBeGreaterThanOrEqual(
          base + 5,
        );
      });

      it('stops at 100 with capped (count up to the cap only)', async () => {
        await bulk(99, E, reporter);
        expect(await count(`?projectId=${E}`, 'leadership')).toEqual({
          count: 99,
          capped: false,
          windowDays: 30,
        });
        await bulk(1, E, reporter);
        expect(await count(`?projectId=${E}`, 'leadership')).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
        await bulk(150, E, reporter);
        expect(await count(`?projectId=${E}`, 'leadership')).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
        expect(await count('', 'leadership')).toMatchObject({ count: 100, capped: true });
      });
    });

    describe('POST /v1/data-issues/read', () => {
      it('ids: marks visible reports once, ignores invisible and unknown ids silently, read_at is the database clock', async () => {
        const mineA = await f.addReport({ project: A, by: reporter });
        const hidden = await f.addReport({ project: B, by: reporter });
        const before = await readRows('project_manager');
        const res = await mark({ ids: [mineA, hidden, NO_SUCH, mineA.toUpperCase()] });
        expect(res).toEqual({ marked: 1, more: false });
        expect(await mark({ ids: [mineA] })).toEqual({ marked: 0, more: false });
        expect(await readRows('project_manager')).toBe(before + 1);
        // The same answer for an invisible id alone as for an unknown one.
        expect(await mark({ ids: [hidden] })).toEqual(await mark({ ids: [NO_SUCH] }));
        const { rows } = await f.admin.query<{ ok: boolean }>(
          `SELECT read_at <= now() AND read_at > now() - interval '1 minute' AS ok
             FROM events.data_issue_read WHERE user_id = $1 AND data_issue_id = $2`,
          [f.userIds['project_manager'], mineA],
        );
        expect(rows[0]?.ok).toBe(true);
      });

      it('all: 1,000 per call with more, open and unread in the window only, one project or every visible one', async () => {
        await bulk(1_100, F, reporter);
        const resolved = await f.addReport({ project: F, by: reporter, resolvedBy: 'admin' });
        const old = await f.addReport({
          project: F,
          by: reporter,
          at: new Date(Date.now() - 31 * DAY),
        });
        await bulk(2, E, reporter);
        expect(await count(`?projectId=${F}`, 'admin')).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
        expect(await mark({ all: true, projectId: F }, 'admin')).toEqual({
          marked: 1_000,
          more: true,
        });
        expect(await mark({ all: true, projectId: F }, 'admin')).toEqual({
          marked: 100,
          more: false,
        });
        expect(await mark({ all: true, projectId: F }, 'admin')).toEqual({
          marked: 0,
          more: false,
        });
        expect(await count(`?projectId=${F}`, 'admin')).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
        const { rows } = await f.admin.query<{ id: string }>(
          `SELECT data_issue_id AS id FROM events.data_issue_read WHERE user_id = $1 AND data_issue_id = ANY($2::uuid[])`,
          [f.userIds['admin'], [resolved, old]],
        );
        expect(rows).toEqual([]);
        // E was not touched by the project call; `all` without a project takes it.
        expect((await count(`?projectId=${E}`, 'admin')).count).toBeGreaterThan(0);
        let more = true;
        while (more) more = (await mark({ all: true }, 'admin')).more;
        expect(await count('', 'admin')).toEqual({ count: 0, capped: false, windowDays: 30 });
      });

      it('refuses malformed bodies with 422 (both, neither, extra keys, too many ids)', async () => {
        const id = (await bulk(1, A, reporter))[0] as string;
        for (const body of [
          {},
          { ids: [id], all: true },
          { ids: [] },
          { ids: Array(201).fill(id) },
          { ids: [id], projectId: A },
          { all: false },
          { all: true, userId: f.userIds['admin'] },
          { ids: ['not-a-uuid'] },
        ]) {
          const res = await f.req('POST', '/v1/data-issues/read', 'project_manager', body);
          expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(422);
        }
      });

      it('overlapping calls of one user never deadlock: rows go in id order (no 40P01, no 409, no 500)', async () => {
        for (let round = 0; round < 8; round += 1) {
          const ids = await bulk(200, C, reporter);
          const reversed = [...ids].reverse();
          const shuffled = [...ids].sort(() => Math.random() - 0.5);
          const results = await Promise.all([
            f.req('POST', '/v1/data-issues/read', 'project_manager', { ids }),
            f.req('POST', '/v1/data-issues/read', 'project_manager', { ids: reversed }),
            f.req('POST', '/v1/data-issues/read', 'project_manager', { ids: shuffled }),
            f.req('POST', '/v1/data-issues/read', 'project_manager', { all: true, projectId: C }),
          ]);
          for (const res of results) expect(res.statusCode, res.body).toBe(200);
          const marked = results.reduce(
            (sum, res) => sum + res.json<MarkDataIssuesReadResponse>().marked,
            0,
          );
          // Every row was inserted exactly once, by one of the four calls.
          expect(marked).toBeGreaterThanOrEqual(200);
          const { rows } = await f.admin.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM events.data_issue_read WHERE user_id = $1 AND data_issue_id = ANY($2::uuid[])`,
            [f.userIds['project_manager'], ids],
          );
          expect(rows[0]?.n).toBe(200);
        }
      });
    });
  },
);
