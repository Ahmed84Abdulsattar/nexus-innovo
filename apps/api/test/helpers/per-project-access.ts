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
