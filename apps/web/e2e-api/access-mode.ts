import process from 'node:process';
import { expect, request as apiRequest, test } from '@playwright/test';
import { e2ePort, withDb } from './db';

// Open visibility (ADR 0024, migration 0027): with the seed as it is, every role sees every project and a user
// without a role is a viewer. The specs that prove the scope mechanism in the browser (a project outside the
// caller's grants is "not found", a project manager sees only their projects, history stays with the old
// project) need the other state: per-project access, which ADR 0024 keeps as "the way back", by data only.
// The API tests do the same with apps/api/test/helpers/per-project-access.ts; the statements here are its copy,
// because apps/web cannot import from apps/api.
//
// A spec file calls `withPerProjectAccess()` once, at the top. Its tests then run with per-project access, and
// the file hands the database back with open visibility, the state every other spec file starts from (the
// files of one run share the database and run one at a time).

/** The seeded roles that open visibility widened; admin and leadership saw all projects before it too. */
const LIMITED_ROLES = ['project_manager', 'site_user', 'viewer'];

const STATEMENTS = {
  'per-project': [
    `UPDATE access.role SET all_projects = false, is_default = false
      WHERE code = ANY ($1::text[]) AND (all_projects OR is_default)`,
  ],
  open: [
    `UPDATE access.role SET all_projects = true WHERE code = ANY ($1::text[]) AND NOT all_projects`,
    `UPDATE access.role SET is_default = (code = 'viewer')
      WHERE code = ANY ($1::text[]) AND is_default IS DISTINCT FROM (code = 'viewer')`,
  ],
} as const;

const apiOrigin = `http://localhost:${e2ePort(process.env, 'E2E_API_PORT', 3300)}`;

/**
 * Switches this run's database between per-project access and open visibility, then waits until the running API
 * shows it. The database announces the change itself (the trigger on `access.role` sends NOTIFY nexus_access)
 * and the API drops its access cache; `GET /v1/me` of the sample viewer says when that has happened
 * (`projectScope.all`). Safe to call when the database is already in that state.
 */
export async function setAccessMode(mode: 'per-project' | 'open'): Promise<void> {
  // The access mode is one state of the whole database: with a second worker another spec file would run in it.
  expect(
    test.info().config.workers,
    'the real-API e2e run needs exactly one worker (playwright.api.config.ts)',
  ).toBe(1);
  await withDb(async (query) => {
    for (const statement of STATEMENTS[mode]) await query(statement, [LIMITED_ROLES]);
  });
  const api = await apiRequest.newContext();
  try {
    const signIn = await api.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'viewer' } });
    expect(signIn.status(), 'dev sign-in of the sample viewer').toBe(200);
    const { accessToken } = (await signIn.json()) as { accessToken: string };
    await expect
      .poll(
        async () => {
          const me = await api.get(`${apiOrigin}/v1/me`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          });
          if (me.status() !== 200) return `status ${me.status()}`;
          return ((await me.json()) as { projectScope: { all: boolean } }).projectScope.all;
        },
        { message: `the API shows access mode "${mode}"`, timeout: 30_000 },
      )
      .toBe(mode === 'open');
  } finally {
    await api.dispose();
  }
}

/** For a spec file that tests project scope: per-project access for its tests, open visibility again after. */
export function withPerProjectAccess(): void {
  test.beforeAll(() => setAccessMode('per-project'));
  test.afterAll(() => setAccessMode('open'));
}
