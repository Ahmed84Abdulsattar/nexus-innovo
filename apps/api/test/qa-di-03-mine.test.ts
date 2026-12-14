import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  createDataIssueResponseSchema,
  myDataIssuePageSchema,
  type MyDataIssuePage,
} from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createFixture,
  DAY,
  type Fixture,
  GROUP,
  type Injected,
  P,
  scopeOf,
  type UserKey,
} from './qa-di-03-fixture.js';

/**
 * QA DI-03: GET /v1/data-issues/mine (own reports only, scope, cursor, window), the app as the nexus_api role.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('QA DI-03: GET /v1/data-issues/mine', () => {
  let f: Fixture;
  let dg = '';
  let n = 0;
  const text = (label = 'Mine'): string => `${label} #${++n}`;
  const report = async (user: UserKey, payload: Record<string, unknown> = {}): Promise<string> => {
    const res = await f.post(
      { projectId: P(2), context: 'project', description: text(), ...payload },
      user,
    );
    expect(res.statusCode, res.body).toBe(201);
    return createDataIssueResponseSchema.parse(res.json()).id;
  };
  const mineRes = (user: UserKey, query = ''): Promise<Injected> =>
    f.get(`/v1/data-issues/mine${query}`, user);
  const mine = async (user: UserKey, query = ''): Promise<MyDataIssuePage> => {
    const res = await mineRes(user, query);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return myDataIssuePageSchema.parse(res.json());
  };
  /**
   * An explicit window end a minute ahead. The default `to` is the API's clock while `reportedAt` is the database's,
   * so a report sent a moment ago can fall outside the default window (see the it.fails skew test below).
   */
  const soon = (): string => `to=${new Date(Date.now() + 60_000).toISOString()}`;
  const all = async (user: UserKey, query = ''): Promise<string[]> =>
    (await mine(user, `?limit=100&${soon()}${query}`)).items.map((i) => i.id);
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const hashOf = (from: string, to: string): string =>
    createHash('sha256')
      .update(JSON.stringify(['mine', from, to]))
      .digest('hex')
      .slice(0, 16);
  const forge = (c: { a: string; i: string; f: string; t: string }): string =>
    b64({ ...c, h: hashOf(c.f, c.t) });

  beforeAll(async () => {
    f = await createFixture();
    await f.setSetting('data_issue.max_per_user_per_hour', 100);
    await f.setSetting('data_issue.max_per_user_per_day', 1000);
    dg = await f.addAsset({ project: P(2), name: 'QA mine DG' });
    const dgHz = await f.addParameter('DG Set', 'di_hz');
    await f.addParameter('Car', 'di_hz'); // same key, another type: never the name shown for a DG asset
    const { rows } = await f.admin.query<{ id: number }>(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name)
       VALUES ('datoms', 'DG Set', 'di_raw', NULL) RETURNING id`,
    );
    await f.reports(dg, [dgHz, rows[0]?.id ?? 0]);
  }, 180_000);

  afterAll(async () => {
    await f?.close();
  });

  it("lists only the caller's own reports; items carry no reporter or resolver; displayName from the asset's own type", async () => {
    const pm = await report('project_manager', {
      assetId: dg,
      parameterKey: 'di_hz',
      context: 'device_card',
    });
    const raw = await report('project_manager', {
      assetId: dg,
      parameterKey: 'di_raw',
      context: 'device_card',
    });
    const su = await report('site_user');
    const lead = await report('leadership');
    const pmIds = await all('project_manager');
    expect(pmIds).toEqual([raw, pm]);
    expect(await all('site_user')).toEqual([su]);
    expect(await all('leadership')).toEqual([lead]);
    expect(await all('admin')).toEqual([]);
    expect(await all('viewer')).toEqual([]);
    const page = await mine('project_manager', `?${soon()}`);
    const item = page.items.find((i) => i.id === pm);
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual([
      'asset',
      'context',
      'dataFrom',
      'dataTo',
      'description',
      'id',
      'parameter',
      'project',
      'reportedAt',
      'resolutionNote',
      'resolvedAt',
      'status',
    ]);
    expect(item?.parameter).toEqual({ key: 'di_hz', displayName: 'DG Set di_hz' });
    expect(page.items.find((i) => i.id === raw)?.parameter).toEqual({
      key: 'di_raw',
      displayName: null,
    });
    expect((await mine('site_user', `?${soon()}`)).items[0]).toMatchObject({
      asset: null,
      parameter: null,
      project: { id: P(2) },
    });
    const json = JSON.stringify(page);
    expect(json).not.toContain(f.userIds.project_manager);
    expect(json).not.toContain('reportedBy');
  });

  it('a resolved report shows its status, time and note, never who resolved it', async () => {
    const id = await report('site_user');
    await f.admin.query(
      `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'Fixed at the source'
        WHERE id = $1`,
      [id, f.userIds.leadership],
    );
    const res = await mineRes('site_user', `?limit=100&${soon()}`);
    const item = myDataIssuePageSchema.parse(res.json()).items.find((i) => i.id === id);
    expect(item).toMatchObject({ status: 'resolved', resolutionNote: 'Fixed at the source' });
    expect(item?.resolvedAt).not.toBeNull();
    expect(res.body).not.toContain(f.userIds.leadership);
    expect(res.body).not.toContain('Demo Leadership');
  });

  describe('scope changes', () => {
    it('a project the reporter loses disappears from mine at once (own reports included); rows stay; back when restored', async () => {
      const onP5 = await report('site_user', { projectId: P(5) });
      expect(await all('site_user')).toContain(onP5);
      await f.admin.query(
        'DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2',
        [P(5), GROUP(4)],
      );
      try {
        await f.waitForMe('site_user', (me) => !(scopeOf(me) as string[]).includes(P(5)));
        const ids = await all('site_user');
        expect(ids).not.toContain(onP5);
        expect(ids.length).toBeGreaterThan(0); // P2 reports still listed
        // Not through a forged cursor either.
        const from = new Date(Date.now() - 10 * DAY).toISOString();
        const to = new Date(Date.now() + 60_000).toISOString();
        const cursor = forge({
          a: '2100-01-01T00:00:00.000000Z',
          i: 'ffffffff-ffff-4fff-bfff-ffffffffffff',
          f: from,
          t: to,
        });
        const forged = await mine('site_user', `?cursor=${cursor}`);
        expect(forged.items.map((i) => i.id)).not.toContain(onP5);
        const { rows } = await f.admin.query('SELECT 1 FROM events.data_issue WHERE id = $1', [
          onP5,
        ]);
        expect(rows).toHaveLength(1);
      } finally {
        await f.admin.query(
          'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
          [P(5), GROUP(4)],
        );
        await f.waitForMe('site_user', (me) => (scopeOf(me) as string[]).includes(P(5)));
      }
      expect(await all('site_user')).toContain(onP5);
    });

    it('a retired project hides its reports from everyone but an all-projects admin (own reports included)', async () => {
      const adminOwn = await report('admin', { projectId: P(5) });
      const leadOwn = await report('leadership', { projectId: P(5) });
      const siteOwn = await report('site_user', { projectId: P(5) });
      await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [P(5)]);
      try {
        expect(await all('admin')).toContain(adminOwn);
        expect(await all('leadership')).not.toContain(leadOwn);
        expect(await all('site_user')).not.toContain(siteOwn);
      } finally {
        await f.admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [P(5)]);
      }
      expect(await all('leadership')).toContain(leadOwn);
    });

    it('a user who loses every role gets 403, and mine is back when the role is', async () => {
      await f.admin.query('DELETE FROM access.group_role WHERE entra_group_id = $1', [GROUP(4)]);
      try {
        await f.waitForMe('site_user', (me) => (me['permissions'] as string[]).length === 0);
        const res = await mineRes('site_user');
        expect(res.statusCode).toBe(403);
        expect(res.headers['content-type']).toContain('application/problem+json');
      } finally {
        await f.admin.query(
          `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'site_user', 'Demo: Nexus-SiteUsers')`,
          [GROUP(4)],
        );
        await f.waitForMe('site_user', (me) =>
          (me['permissions'] as string[]).includes('data_issue.report'),
        );
      }
      expect((await mineRes('site_user')).statusCode).toBe(200);
    });
  });

  describe('paging and cursor tampering', () => {
    it('keyset pages: ties on reportedAt (same microsecond) are paged by id, nothing skipped or repeated', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) ids.push(await report('leadership'));
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = '2026-12-01T10:00:00.123456Z' WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const window = '&from=2026-11-30T00:00:00.000Z&to=2026-12-02T00:00:00.000Z';
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: MyDataIssuePage = await mine(
          'leadership',
          `?limit=1${window}${cursor ? `&cursor=${cursor}` : ''}`,
        );
        seen.push(...page.items.map((i) => i.id));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(seen).toEqual([...ids].sort().reverse());
      const item = (await mine('leadership', `?limit=1${window}`)).items[0];
      expect(item?.reportedAt).toBe('2026-12-01T10:00:00.123456Z');
    });

    it('a default window is pinned by the cursor: page 2 answers the window of page 1', async () => {
      const first = await mine('leadership', '?limit=1');
      expect(first.nextCursor).not.toBeNull();
      await new Promise((r) => setTimeout(r, 25));
      const second = await mine('leadership', `?limit=1&cursor=${first.nextCursor}`);
      expect(second.window).toEqual(first.window);
    });

    it("every tampered cursor is the same 422; a forged but well-formed cursor never shows another user's report", async () => {
      const page = await mine('leadership', '?limit=1');
      const legit = page.nextCursor ?? '';
      const decoded = JSON.parse(Buffer.from(legit, 'base64url').toString()) as Record<
        string,
        string
      >;
      const from = decoded['f'] ?? '';
      const to = decoded['t'] ?? '';
      const bad: [string, string][] = [
        ['garbage', 'garbage'],
        ['not JSON', Buffer.from('hello').toString('base64url')],
        ['array', b64([1, 2, 3])],
        ['null', b64(null)],
        ['extra key', b64({ ...decoded, x: 1 })],
        ['missing key', b64({ a: decoded['a'], i: decoded['i'], f: from, t: to })],
        ['wrong hash', b64({ ...decoded, h: '0000000000000000' })],
        [
          'millisecond a',
          forge({ a: '2026-12-01T10:00:00.123Z', i: decoded['i'] ?? '', f: from, t: to }),
        ],
        [
          'impossible date',
          forge({ a: '2026-02-30T10:00:00.000000Z', i: decoded['i'] ?? '', f: from, t: to }),
        ],
        ['not a uuid', forge({ a: decoded['a'] ?? '', i: 'x', f: from, t: to })],
        [
          'window over 400 days, hash recomputed',
          forge({
            a: decoded['a'] ?? '',
            i: decoded['i'] ?? '',
            f: '2024-01-01T00:00:00.000Z',
            t: to,
          }),
        ],
        [
          'window before 2000, hash recomputed',
          forge({
            a: decoded['a'] ?? '',
            i: decoded['i'] ?? '',
            f: '1999-06-01T00:00:00.000Z',
            t: '1999-07-01T00:00:00.000Z',
          }),
        ],
        [
          'reversed window, hash recomputed',
          forge({ a: decoded['a'] ?? '', i: decoded['i'] ?? '', f: to, t: from }),
        ],
        [
          'offset window',
          forge({
            a: decoded['a'] ?? '',
            i: decoded['i'] ?? '',
            f: '2026-12-01T00:00:00+04:00',
            t: to,
          }),
        ],
        ['too long', 'a'.repeat(1025)],
        ['SQL', encodeURIComponent("' OR 1=1 --")],
      ];
      const bodies = new Set<string>();
      for (const [label, cursor] of bad) {
        const res = await mineRes('leadership', `?cursor=${cursor}`);
        expect(res.statusCode, label).toBe(422);
        expect(res.headers['content-type'], label).toContain('application/problem+json');
        const body = res.json<Record<string, unknown>>();
        delete body['correlationId'];
        // Over 1,024 characters fails the query schema (detail + errors); the rest fail in the service: one body.
        if (label !== 'too long') bodies.add(JSON.stringify(body));
      }
      expect([...bodies]).toEqual([
        JSON.stringify({
          type: 'about:blank',
          title: 'Unprocessable Entity',
          status: 422,
          detail: 'Unprocessable Entity.',
        }),
      ]);
      // The same cursor with another explicit window: 422; with its own window: 200.
      expect(
        (
          await mineRes(
            'leadership',
            `?cursor=${legit}&from=${new Date(Date.parse(from) + 1).toISOString()}&to=${to}`,
          )
        ).statusCode,
      ).toBe(422);
      expect(
        (await mineRes('leadership', `?cursor=${legit}&from=${from}&to=${to}`)).statusCode,
      ).toBe(200);
      // A legit cursor of another user, or one forged from another user's report: only the caller's own reports.
      const leadIds = await all('leadership');
      const siteIds = await all('site_user');
      const borrowed = await mine('site_user', `?cursor=${legit}`);
      for (const i of borrowed.items) expect(siteIds).toContain(i.id);
      for (const i of borrowed.items) expect(leadIds).not.toContain(i.id);
      const pointing = forge({
        a: '2100-01-01T00:00:00.000000Z',
        i: leadIds[0] ?? '',
        f: from,
        t: to,
      });
      const res = await mine('site_user', `?cursor=${pointing}`);
      for (const i of res.items) expect(siteIds).toContain(i.id);
    });

    it('limit: default 50, at most 100; 0, 101, -1, 1.5 and text are 422', async () => {
      for (let i = 0; i < 55; i += 1) await report('admin', { projectId: P(7) });
      const page = await mine('admin');
      expect(page.items).toHaveLength(50);
      expect(page.nextCursor).not.toBeNull();
      expect((await mine('admin', '?limit=100')).items.length).toBeGreaterThanOrEqual(55);
      for (const bad of ['0', '101', '-1', '1.5', 'ten', '']) {
        expect((await mineRes('admin', `?limit=${bad}`)).statusCode, bad).toBe(422);
      }
    });
  });

  describe('the window on reportedAt', () => {
    let old = '';
    let edge = '';
    beforeAll(async () => {
      old = await report('project_manager', { description: text('Old') });
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = now() - interval '91 days' WHERE id = $1`,
        [old],
      );
      edge = await report('project_manager', { description: text('Edge') });
      await f.admin.query(
        `UPDATE events.data_issue SET reported_at = '2026-11-01T00:00:00.000Z' WHERE id = $1`,
        [edge],
      );
    });

    it('default: the last 90 days up to now (exactly 90 days wide)', async () => {
      const page = await mine('project_manager', '?limit=100');
      expect(Date.parse(page.window.to) - Date.parse(page.window.from)).toBe(90 * DAY);
      expect(Math.abs(Date.parse(page.window.to) - Date.now())).toBeLessThan(10_000);
      expect(page.items.map((i) => i.id)).not.toContain(old);
      const wide = await mine(
        'project_manager',
        `?limit=100&from=${new Date(Date.now() - 100 * DAY).toISOString()}`,
      );
      expect(wide.items.map((i) => i.id)).toContain(old);
    });

    it('`to` alone: the 90 days before it; `from` inclusive, `to` exclusive', async () => {
      const toOnly = await mine('project_manager', '?to=2026-11-15T00:00:00.000Z');
      expect(toOnly.window).toEqual({
        from: '2026-08-17T00:00:00.000Z',
        to: '2026-11-15T00:00:00.000Z',
      });
      expect(toOnly.items.map((i) => i.id)).toContain(edge);
      const fromEdge = await mine(
        'project_manager',
        '?from=2026-11-01T00:00:00.000Z&to=2026-11-02T00:00:00.000Z',
      );
      expect(fromEdge.items.map((i) => i.id)).toEqual([edge]);
      const toEdge = await mine(
        'project_manager',
        '?from=2026-10-01T00:00:00.000Z&to=2026-11-01T00:00:00.000Z',
      );
      expect(toEdge.items.map((i) => i.id)).not.toContain(edge);
    });

    it('400 days is the most; more, empty, reversed, before 2000 or after 2100 is 422', async () => {
      const to = Date.parse('2026-12-01T00:00:00.000Z');
      const q = (fromMs: number, toMs: number) =>
        `?from=${new Date(fromMs).toISOString()}&to=${new Date(toMs).toISOString()}`;
      expect((await mineRes('project_manager', q(to - 400 * DAY, to))).statusCode).toBe(200);
      for (const [label, query] of [
        ['400 days + 1 ms', q(to - 400 * DAY - 1, to)],
        ['empty', q(to, to)],
        ['reversed', q(to, to - DAY)],
        ['from alone, 401 days back', `?from=${new Date(Date.now() - 401 * DAY).toISOString()}`],
        ['from alone, in the future', `?from=${new Date(Date.now() + DAY).toISOString()}`],
        ['before 2000', '?from=1999-12-01T00:00:00.000Z&to=2000-01-02T00:00:00.000Z'],
        ['after 2100', '?from=2100-12-01T00:00:00.000Z&to=2101-01-02T00:00:00.000Z'],
        ['not a date', '?from=yesterday'],
      ] as const) {
        expect((await mineRes('project_manager', query)).statusCode, label).toBe(422);
      }
    });
  });

  describe('clock skew between the API and the database (DEFECT, see the QA report)', () => {
    // reportedAt is the database's now() (column default); the default window end of mine is the API's Date.now()
    // (data-issues.service.ts `mine`). In Azure they are two machines. Simulate an API clock 2 s behind the database.
    const behind = (ms: number) => {
      const real = Date.now.bind(Date);
      return vi.spyOn(Date, 'now').mockImplementation(() => real() - ms);
    };

    it('today: the report is stored and listed with an explicit window end, but missing from the default window', async () => {
      const spy = behind(2_000);
      try {
        const id = await report('project_manager', { description: text('Skew today') });
        const explicit = await mine(
          'project_manager',
          `?to=${new Date(Date.now() + 60_000).toISOString()}`,
        );
        expect(explicit.items.map((i) => i.id)).toContain(id);
        const page = await mine('project_manager');
        expect(page.items.map((i) => i.id)).not.toContain(id);
      } finally {
        spy.mockRestore();
      }
    });

    it.fails(
      'a report sent a moment ago is in "My reports" (default window) even with the API clock 2 s behind',
      async () => {
        const spy = behind(2_000);
        try {
          const id = await report('project_manager', { description: text('Skew') });
          const page = await mine('project_manager');
          expect(page.items.map((i) => i.id)).toContain(id);
        } finally {
          spy.mockRestore();
        }
      },
    );
  });
});
