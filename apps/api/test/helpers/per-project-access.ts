import pg from 'pg';

/**
 * Puts a test database back to per-project access, by data only, exactly as ADR 0024 "How to reverse" says:
 * the seeded roles other than admin and leadership see only the projects granted to them, and a user without a
 * role has no role. The open_visibility migration gave every role all projects and made viewer the default role.
 *
 * The suites that test the scope mechanism (`withProjectScope`, the scope guard, history by period, the data issue
 * and event scopes, the permission matrix) call this before the app starts, so the way back stays proven. What
 * every signed-in user sees with the seed as it is, is asserted in open-visibility-db.test.ts and in the endpoint
 * tests that do not call this.
 */
export const LIMITED_ROLES = ['project_manager', 'site_user', 'viewer'] as const;

const LIMIT_SQL = `UPDATE access.role SET all_projects = false, is_default = false WHERE code = ANY ($1::text[])`;

/** `admin` is an administrator connection (or the administrator URL) of the test database. */
export async function usePerProjectAccess(admin: pg.Client | string): Promise<void> {
  if (typeof admin !== 'string') {
    await admin.query(LIMIT_SQL, [LIMITED_ROLES]);
    return;
  }
  const client = new pg.Client({ connectionString: admin });
  await client.connect();
  try {
    await client.query(LIMIT_SQL, [LIMITED_ROLES]);
  } finally {
    await client.end();
  }
}

const OPEN_SQL = [
  `UPDATE access.role SET all_projects = true WHERE code = ANY ($1::text[])`,
  `UPDATE access.role SET is_default = (code = 'viewer') WHERE code = ANY ($1::text[])`,
];

type GetAs = (url: string, user: string) => Promise<{ statusCode: number; json: () => unknown }>;

/**
 * Switches a RUNNING app's database between per-project access and open visibility, and waits until the app
 * shows it: the database announces the change (NOTIFY nexus_access) and the API drops its access cache.
 * `users` are callers with a limited role (project_manager, site_user or viewer); their GET /v1/me must show
 * `projectScope.all` false for 'per-project' and true for 'open'.
 *
 * For a second `describe` in an endpoint test: `beforeAll(() => setAccessMode(admin, 'per-project', get, users))`
 * and `afterAll(() => setAccessMode(admin, 'open', get, users))`. So the proof that a limited user gets a 404,
 * and never the value, stays on PostgreSQL next to the test of what open visibility shows (ADR 0024).
 */
export async function setAccessMode(
  admin: pg.Client,
  mode: 'per-project' | 'open',
  get: GetAs,
  users: readonly string[],
): Promise<void> {
  if (mode === 'per-project') await admin.query(LIMIT_SQL, [LIMITED_ROLES]);
  else for (const sql of OPEN_SQL) await admin.query(sql, [LIMITED_ROLES]);
  const wanted = mode === 'open';
  for (const user of users) {
    let seen = false;
    for (let i = 0; i < 150 && !seen; i += 1) {
      const res = await get('/v1/me', user);
      const me = res.statusCode === 200 ? (res.json() as { projectScope?: { all?: boolean } }) : {};
      seen = me.projectScope?.all === wanted;
      if (!seen) await new Promise((r) => setTimeout(r, 100));
    }
    if (!seen) throw new Error(`access mode ${mode} not seen for ${user}`);
  }
}
