import type { Database } from '@nexus/db';
import type { AccessContext } from '../auth/access-context.js';
import { withProjectScope } from '../auth/project-scope.js';

/**
 * The first read of a phase 2 module route (`05` section 11.6): is this project there for this caller, and is the
 * module switched on? True only when the project exists, is not retired, is in the caller's project scope and the
 * feature flag `flag` in `core.feature_flag` is on (a flag with no row is off). The caller answers 404 on false, so
 * an unknown project, a retired one, one out of scope and a module that is off all look the same.
 *
 * One small query, read on every request (no cache), so a flag change applies at once.
 */
export async function projectModuleIsOpen(
  db: Database,
  access: AccessContext,
  projectId: string,
  flag: string,
): Promise<boolean> {
  const row = await withProjectScope(
    db
      .selectFrom('core.project as p')
      .where('p.id', '=', projectId)
      .where('p.retired_at', 'is', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('core.feature_flag as f')
            .select('f.key')
            .where('f.key', '=', flag)
            .where('f.enabled', '=', true),
        ),
      ),
    access,
    'p.id',
  )
    .select('p.id')
    .executeTakeFirst();
  return row !== undefined;
}
