import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { dataIssueItemSchema, type DataIssueItem } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  C,
  createFixture,
  type Fixture,
  HOUR,
  R,
  type Injected,
  type UserKey,
} from './helpers/data-issues-fixture.js';

/**
 * DI-04: PATCH /v1/data-issues/{id} as the nexus_api role (plan docs/sprints/Q64-data-issue.md DI-04 and its "Notes
 * from DI-02 QA"): resolve and reopen, compare-and-set (a racing resolver gets the same-status no-op, never a 500),
 * `resolved_by` from the token only (strict body), the audit row in the same transaction with no free text, and busy
 * as 409 `data_busy`. Hostile text is written as \u escapes only.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'data issues: resolve and reopen (PostgreSQL)',
  () => {
    let f: Fixture;
    let reporter: string;

    beforeAll(async () => {
      f = await createFixture();
      reporter = await f.addUser('Reporter');
    }, 180_000);

    afterAll(async () => {
      await f?.close();
    });

    const patch = (
      id: string,
      body: unknown,
      user: UserKey = 'project_manager',
    ): Promise<Injected> => f.req('PATCH', `/v1/data-issues/${id}`, user, body);
    const ok = (res: Injected): DataIssueItem => {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return dataIssueItemSchema.parse(res.json());
    };
    interface AuditRow {
      user_id: string;
      target_type: string;
      target_id: string;
      details: Record<string, unknown>;
      text: string;
    }
    const audits = async (id: string): Promise<AuditRow[]> => {
      const { rows } = await f.admin.query<AuditRow>(
        `SELECT user_id, target_type, target_id, details, row_to_json(l)::text AS text FROM audit.log l
          WHERE action = 'data_issue.status_changed' AND target_id = $1 ORDER BY id`,
        [id],
      );
      return rows;
    };
    const stored = async (id: string) => {
      const { rows } = await f.admin.query<{
        status: string;
        resolved_by: string | null;
        resolved_at: Date | null;
        resolution_note: string | null;
      }>(
        'SELECT status, resolved_by, resolved_at, resolution_note FROM events.data_issue WHERE id = $1',
        [id],
      );
      return rows[0];
    };

    it('resolves with a cleaned note: resolvedBy is the caller from the token, one audit row without the note', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      const raw = ' Checked‮ on​ site\r\nGenerator \u0007fine­. ';
      const cleaned = 'Checked on site\nGenerator fine.';
      const item = ok(await patch(id, { status: 'resolved', note: raw }));
      expect(item).toMatchObject({
        id,
        status: 'resolved',
        resolutionNote: cleaned,
        resolvedBy: { id: f.userIds['project_manager'] },
        reporter: { id: reporter, displayName: 'Reporter' },
      });
      expect(item.resolvedAt).not.toBeNull();
      const row = await stored(id);
      expect(row).toMatchObject({
        status: 'resolved',
        resolved_by: f.userIds['project_manager'],
        resolution_note: cleaned,
      });
      const log = await audits(id);
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({
        user_id: f.userIds['project_manager'],
        target_type: 'data_issue',
        target_id: id,
      });
      // The writer adds its actor snapshot; the rest is exactly the strict details.
      const { actor, ...details } = log[0]?.details ?? {};
      expect(actor).toMatchObject({ oid: expect.any(String) as unknown });
      expect(details).toEqual({
        projectId: A,
        before: 'open',
        after: 'resolved',
        noteLength: Array.from(cleaned).length,
      });
      expect(log[0]?.text).not.toContain('Checked');
      expect(log[0]?.text).not.toContain('Generator');
    });

    it('the same status is a 200 no-op: nothing changes (not even the note) and no audit row', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      const first = ok(await patch(id, { status: 'resolved', note: 'First' }, 'leadership'));
      const again = ok(await patch(id, { status: 'resolved', note: 'Second' }, 'project_manager'));
      expect(again.resolutionNote).toBe('First');
      expect(again.resolvedBy?.id).toBe(f.userIds['leadership']);
      expect(again.resolvedAt).toBe(first.resolvedAt);
      expect(await audits(id)).toHaveLength(1);
      // Reopen clears all three; reopening again is a no-op.
      const open = ok(await patch(id, { status: 'open' }));
      expect(open).toMatchObject({
        status: 'open',
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
      });
      ok(await patch(id, { status: 'open' }));
      const log = await audits(id);
      expect(
        log.map((l) => [l.details['before'], l.details['after'], l.details['noteLength']]),
      ).toEqual([
        ['open', 'resolved', 5],
        ['resolved', 'open', 0],
      ]);
      expect(log[1]?.user_id).toBe(f.userIds['project_manager']);
      expect(await stored(id)).toMatchObject({
        status: 'open',
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
      });
      // Resolved again without a note.
      const back = ok(await patch(id, { status: 'resolved' }));
      expect(back.resolutionNote).toBeNull();
      expect((await audits(id))[2]?.details).toMatchObject({ after: 'resolved', noteLength: 0 });
    });

    /** Who has a read row of this report, by id. */
    const readers = async (id: string): Promise<string[]> => {
      const { rows } = await f.admin.query<{ user_id: string }>(
        'SELECT user_id FROM events.data_issue_read WHERE data_issue_id = $1 ORDER BY user_id',
        [id],
      );
      return rows.map((r) => r.user_id);
    };
    const readOf = async (id: string, user: UserKey): Promise<boolean | undefined> =>
      (await f.req('GET', '/v1/data-issues?status=all&limit=100', user))
        .json<{ items: DataIssueItem[] }>()
        .items.find((i) => i.id === id)?.read;
    const unreadOf = async (user: UserKey): Promise<number> =>
      (await f.req('GET', '/v1/data-issues/unread-count', user)).json<{ count: number }>().count;

    it('Q210: whoever resolves or reopens has read it: their read row only, and read: true in the answer', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      const before = { pm: await unreadOf('project_manager'), lead: await unreadOf('leadership') };
      expect(ok(await patch(id, { status: 'resolved' })).read).toBe(true);
      expect(await readers(id)).toEqual([f.userIds['project_manager']]);
      expect(await readOf(id, 'project_manager')).toBe(true);
      expect(await readOf(id, 'leadership')).toBe(false);
      // Resolved: it counts for nobody.
      expect(await unreadOf('project_manager')).toBe(before.pm - 1);
      expect(await unreadOf('leadership')).toBe(before.lead - 1);
      // Reopened by the same person (a read row already there): idempotent. Unread again only for who never read it.
      expect(ok(await patch(id, { status: 'open' })).read).toBe(true);
      expect(await readers(id)).toEqual([f.userIds['project_manager']]);
      expect(await unreadOf('project_manager')).toBe(before.pm - 1);
      expect(await unreadOf('leadership')).toBe(before.lead);
      // Another person changes it: their row is added, the first one stays.
      expect(ok(await patch(id, { status: 'resolved' }, 'leadership')).read).toBe(true);
      expect(await readers(id)).toEqual(
        [f.userIds['project_manager'], f.userIds['leadership']].sort(),
      );
    });

    it('Q210: reopening a report somebody else resolved marks it read for who reopened it', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      ok(await patch(id, { status: 'resolved' }, 'leadership'));
      const before = await unreadOf('project_manager');
      expect(ok(await patch(id, { status: 'open' })).read).toBe(true);
      expect(await readers(id)).toEqual(
        [f.userIds['project_manager'], f.userIds['leadership']].sort(),
      );
      expect(await unreadOf('project_manager')).toBe(before);
    });

    it('Q210: no read row when nothing changed: the same status, and a report out of scope', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      ok(await patch(id, { status: 'resolved' }, 'leadership'));
      expect(ok(await patch(id, { status: 'resolved' })).read).toBe(false);
      expect(await readers(id)).toEqual([f.userIds['leadership']]);
      const hidden = await f.addReport({ project: R, by: reporter });
      expect((await patch(hidden, { status: 'resolved' })).statusCode).toBe(404);
      expect((await patch(hidden, { status: 'resolvd' })).statusCode).toBe(422);
      expect(await readers(hidden)).toEqual([]);
    });

    it('a strict body: resolvedBy, reportedBy or any other key, a note with open, a bad note or status are 422', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      const someone = f.userIds['admin'];
      const bodies: unknown[] = [
        { status: 'resolved', resolvedBy: someone },
        { status: 'resolved', reportedBy: someone },
        { status: 'resolved', resolved_by: someone },
        { status: 'resolved', resolvedAt: new Date(Date.now() - HOUR).toISOString() },
        { status: 'resolved', description: 'rewritten' },
        { status: 'open', note: 'x' },
        { status: 'resolved', note: 'x'.repeat(1_001) },
        { status: 'resolved', note: Array(21).fill('line').join('\n') },
        { status: 'resolved', note: ' ​‮\u0000 ' },
        { status: 'resolved', note: 7 },
        { status: 'closed' },
        { status: 'RESOLVED' },
        {},
        [],
      ];
      for (const body of bodies) {
        const res = await patch(id, body);
        expect(res.statusCode, JSON.stringify(body).slice(0, 60)).toBe(422);
      }
      expect(await stored(id)).toMatchObject({ status: 'open', resolved_by: null });
      expect(await audits(id)).toEqual([]);
    });

    it('racing resolvers: one change and one audit row, every other caller gets the 200 no-op (never 42501 or 500)', async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await f.addReport({ project: C, by: reporter });
        const users: UserKey[] = ['project_manager', 'leadership', 'admin'];
        const results = await Promise.all(
          Array.from({ length: 9 }, (_, i) =>
            patch(id, { status: 'resolved', note: `Note ${i}` }, users[i % 3] as UserKey),
          ),
        );
        const items = results.map(ok);
        const log = await audits(id);
        expect(log).toHaveLength(1);
        const row = await stored(id);
        // Every answer shows the one stored resolution: the winner's.
        expect(new Set(items.map((i) => i.resolvedBy?.id))).toEqual(new Set([row?.resolved_by]));
        expect(new Set(items.map((i) => i.resolutionNote))).toEqual(
          new Set([row?.resolution_note]),
        );
        expect(log[0]?.user_id).toBe(row?.resolved_by);
        expect(await readers(id)).toEqual([row?.resolved_by]);
      }
    });

    it('racing resolve and reopen: every call is 200 and the audit rows form one chain ending in the stored status', async () => {
      const id = await f.addReport({ project: C, by: reporter });
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          patch(
            id,
            i % 2 ? { status: 'open' } : { status: 'resolved' },
            i % 3 ? 'leadership' : 'admin',
          ),
        ),
      );
      for (const res of results) expect(res.statusCode, res.body).toBe(200);
      const log = await audits(id);
      let status = 'open';
      for (const l of log) {
        expect(l.details['before']).toBe(status);
        status = l.details['after'] as string;
      }
      expect((await stored(id))?.status).toBe(status);
    });

    it('waits at most 1 s for a row another transaction holds, then 409 data_busy with nothing changed', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      await f.admin.query('BEGIN');
      try {
        await f.admin.query('SELECT 1 FROM events.data_issue WHERE id = $1 FOR UPDATE', [id]);
        const started = Date.now();
        const res = await patch(id, { status: 'resolved' });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: 'data_busy' });
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await f.admin.query('ROLLBACK');
      }
      expect((await stored(id))?.status).toBe('open');
      expect(await audits(id)).toEqual([]);
      expect(await readers(id)).toEqual([]);
    });

    it('a report newer than the resolving transaction (the resolved_after_report CHECK) is 409 data_busy, not 500', async () => {
      // reported_at is normally the inserting transaction's start; a later one stands in for a report committed
      // between this PATCH's BEGIN and its UPDATE.
      const id = await f.addReport({ project: A, by: reporter, at: new Date(Date.now() + HOUR) });
      const res = await patch(id, { status: 'resolved' });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: 'data_busy' });
      expect((await stored(id))?.status).toBe('open');
    });

    it('a failed audit write changes nothing (500, the resolve rolls back)', async () => {
      const id = await f.addReport({ project: A, by: reporter });
      // A plain function (a pg_temp one would not be visible to the API's own sessions).
      await f.admin
        .query(`CREATE FUNCTION public.di04_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action = 'data_issue.status_changed' THEN RAISE EXCEPTION 'audit down'; END IF; RETURN NEW; END $$`);
      await f.admin.query(`CREATE TRIGGER di04_fail_audit BEFORE INSERT ON audit.log
        FOR EACH ROW EXECUTE FUNCTION public.di04_fail_audit()`);
      try {
        const res = await patch(id, { status: 'resolved', note: 'Lost' });
        expect(res.statusCode).toBe(500);
        expect(res.body).not.toContain('Lost');
      } finally {
        await f.admin.query('DROP TRIGGER di04_fail_audit ON audit.log');
        await f.admin.query('DROP FUNCTION public.di04_fail_audit()');
      }
      expect(await stored(id)).toMatchObject({ status: 'open', resolution_note: null });
      expect(await readers(id)).toEqual([]);
    });

    it('the all-projects admin may resolve a report of a retired project; leadership gets the one 404', async () => {
      const id = await f.addReport({ project: R, by: reporter });
      expect((await patch(id, { status: 'resolved' }, 'leadership')).statusCode).toBe(404);
      expect((await patch(id, { status: 'resolved' }, 'project_manager')).statusCode).toBe(404);
      ok(await patch(id, { status: 'resolved' }, 'admin'));
    });

    it('needs data_issue.read as well as data_issue.resolve: resolve without read is 403 and changes nothing (Q118)', async () => {
      // Test-only grant in this throwaway database: the site user (project C, no data_issue.read) gets resolve.
      const permissionsOf = async (): Promise<string[]> =>
        (await f.req('GET', '/v1/me', 'site_user')).json<{ permissions: string[] }>().permissions;
      const waitFor = async (done: (p: string[]) => boolean): Promise<void> => {
        for (let i = 0; i < 100; i += 1) {
          if (done(await permissionsOf())) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('the access change was not seen');
      };
      const grant = (key: string) =>
        f.admin.query(
          `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('site_user', $1)`,
          [key],
        );
      const id = await f.addReport({ project: C, by: reporter });
      await grant('data_issue.resolve');
      try {
        await waitFor((p) => p.includes('data_issue.resolve'));
        expect(await permissionsOf()).not.toContain('data_issue.read');
        for (const body of [{ status: 'resolved', note: 'Not allowed' }, { status: 'open' }]) {
          const res = await patch(id, body, 'site_user');
          expect(res.statusCode, res.body).toBe(403);
          expect(res.body).not.toContain(reporter);
        }
        expect(await stored(id)).toMatchObject({
          status: 'open',
          resolved_by: null,
          resolution_note: null,
        });
        expect(await audits(id)).toEqual([]);
        expect(await readers(id)).toEqual([]);
        // With both keys the same caller may resolve: the 403 was the missing read key.
        await grant('data_issue.read');
        await waitFor((p) => p.includes('data_issue.read'));
        expect(ok(await patch(id, { status: 'resolved' }, 'site_user')).resolvedBy?.id).toBe(
          f.userIds['site_user'],
        );
      } finally {
        await f.admin.query(
          `DELETE FROM access.role_permission
            WHERE role_code = 'site_user' AND permission_key IN ('data_issue.read', 'data_issue.resolve')`,
        );
      }
      await waitFor((p) => !p.includes('data_issue.resolve') && !p.includes('data_issue.read'));
    });
  },
);
