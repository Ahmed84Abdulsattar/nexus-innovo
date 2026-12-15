import {
  dataIssuePageSchema,
  dataIssueUnreadCountSchema,
  markDataIssuesReadResponseSchema,
  type DataIssueItem,
  type DataIssuePage,
} from '@nexus/shared';
import { expect } from 'vitest';
import {
  A,
  B,
  C,
  type Fixture,
  type Injected,
  R,
  type UserKey,
} from './helpers/data-issues-fixture.js';

/**
 * QA DI-04 helpers (not a test file), on top of the builder's fixture (the real application, its pool connected as the
 * nexus_api role). The expected sets come from `oracleUnread`: plain SQL as the database owner with the role's projects
 * written out by hand, so a mistake in the shared scope query cannot hide in the expectation.
 */
export const D = '00000000-0000-4000-8000-00000000e004';
export const E = '00000000-0000-4000-8000-00000000e006';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
export type Recipient = 'admin' | 'leadership' | 'project_manager';
export const RECIPIENTS: readonly Recipient[] = ['admin', 'leadership', 'project_manager'];
export { A, B, C, R };

export async function getPage(f: Fixture, user: UserKey, query: string): Promise<DataIssuePage> {
  const res = await f.req('GET', `/v1/data-issues${query}`, user);
  expect(res.statusCode, `${user} ${query} ${res.body.slice(0, 300)}`).toBe(200);
  return dataIssuePageSchema.parse(res.json());
}

/** Walks every page with `limit`; `between(pageNumber, items)` runs after each page that has a next one. */
export async function walk(
  f: Fixture,
  user: UserKey,
  query: string,
  limit: number,
  between?: (page: number, items: DataIssueItem[]) => Promise<void>,
): Promise<DataIssueItem[]> {
  const all: DataIssueItem[] = [];
  let cursor: string | null = null;
  for (let n = 1; n <= 500; n += 1) {
    const q: string = `?limit=${limit}${query}${cursor === null ? '' : `&cursor=${cursor}`}`;
    const page = await getPage(f, user, q);
    expect(page.items.length, 'a page is never longer than its limit').toBeLessThanOrEqual(limit);
    all.push(...page.items);
    cursor = page.nextCursor;
    if (cursor === null) return all;
    // A next page is promised only after a full page.
    expect(page.items.length).toBe(limit);
    await between?.(n, page.items);
  }
  throw new Error('the pages never ended');
}

export const ids = (items: { id: string }[]): string[] => items.map((i) => i.id);

export async function getCount(
  f: Fixture,
  user: UserKey,
  query = '',
): Promise<{ count: number; capped: boolean; windowDays: number }> {
  const res = await f.req('GET', `/v1/data-issues/unread-count${query}`, user);
  expect(res.statusCode, `${user} ${res.body}`).toBe(200);
  return dataIssueUnreadCountSchema.parse(res.json());
}

export async function markRead(
  f: Fixture,
  user: UserKey,
  body: unknown,
): Promise<{ marked: number; more: boolean }> {
  const res = await f.req('POST', '/v1/data-issues/read', user, body);
  expect(res.statusCode, `${user} ${res.body}`).toBe(200);
  return markDataIssuesReadResponseSchema.parse(res.json());
}

export const patchStatus = (
  f: Fixture,
  user: UserKey,
  id: string,
  body: unknown,
): Promise<Injected> => f.req('PATCH', `/v1/data-issues/${id}`, user, body);

/** Inserts reports at exact UTC texts (microseconds kept; a JavaScript Date would cut them). Returns the ids. */
export async function insertAt(
  f: Fixture,
  project: string,
  by: string,
  times: string[],
): Promise<string[]> {
  const { rows } = await f.admin.query<{ id: string }>(
    `INSERT INTO events.data_issue (project_id, context, description, reported_by, reported_at)
     SELECT $1, 'project', 'QA ' || n, $2, t::timestamptz
       FROM unnest($3::text[]) WITH ORDINALITY x(t, n) ORDER BY n RETURNING id`,
    [project, by, times],
  );
  return rows.map((r) => r.id);
}

/** A JavaScript time as UTC text with the given microseconds after the millisecond. */
export const utcMicros = (ms: number, micros = 0): string =>
  new Date(ms).toISOString().replace('Z', `${String(micros).padStart(3, '0')}Z`);

/** The unread set of one user, from the stored rows. `projects` null: every project. */
export async function oracleUnread(
  f: Fixture,
  user: UserKey,
  projects: string[] | null,
  retiredToo: boolean,
): Promise<string[]> {
  const { rows } = await f.admin.query<{ id: string }>(
    `SELECT d.id FROM events.data_issue d JOIN core.project p ON p.id = d.project_id
      WHERE d.status = 'open' AND d.reported_by <> $1
        AND d.reported_at >= now() - interval '30 days'
        AND d.id NOT IN (SELECT data_issue_id FROM events.data_issue_read WHERE user_id = $1)
        AND ($2::uuid[] IS NULL OR d.project_id = ANY ($2::uuid[]))
        AND ($3::boolean OR p.retired_at IS NULL)`,
    [f.userIds[user], projects, retiredToo],
  );
  return rows.map((r) => r.id);
}

/** Polls the project's count until the access change (sent by NOTIFY) is seen. */
export async function waitForProject(
  f: Fixture,
  user: UserKey,
  project: string,
  visible: boolean,
): Promise<void> {
  for (let i = 0; i < 600; i += 1) {
    const res = await f.req('GET', `/v1/data-issues/unread-count?projectId=${project}`, user);
    if ((res.statusCode === 200) === visible) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`the access change of ${user} was not seen`);
}

/** Takes a project from the project managers' group, or gives them one. */
export const revoke = (f: Fixture, project: string) =>
  f.admin.query('DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2', [
    project,
    PM_GROUP,
  ]);
export const grant = (f: Fixture, project: string) =>
  f.admin.query(
    'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [project, PM_GROUP],
  );
