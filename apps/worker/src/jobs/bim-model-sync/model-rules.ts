import type { DB } from '@nexus/db';
import { sql, type Transaction } from 'kysely';

/**
 * P2-50: THE TWO RULES THAT REPLACE AN ADMIN (ADR 0026 decision 6), one function each, so that the answer of the
 * BIM team to Q490 and Q491 changes one place. Both read only the catalogue and the Nexus projects; neither names a
 * project, a folder or a file.
 */

/**
 * Q491 (suggested answer, not confirmed): every Revit file the service account can see, in a linked project, is a
 * model to show, and one file is one building. The BIM team decides by where it puts a file. The type is the
 * file's extension as the catalogue stores it (lower case).
 */
export const MODEL_FILE_TYPES: readonly string[] = ['rvt'];

export interface ProjectLinkResult {
  /** Source projects that now feed a Nexus project and did not before (or fed another). */
  linked: number;
  /** Source projects whose link was taken away: their code no longer matches exactly one Nexus project. */
  unlinked: number;
}

/**
 * Q490 (suggested answer, not confirmed): a live source project feeds the live Nexus project whose
 * `core.project.code` is EXACTLY EQUAL to the code the source reports for it (`bim.source_project.job_number`).
 *
 * - No code at the source, or no Nexus project with that code: not linked.
 * - Two Nexus projects with that code, or two live source projects of this source with that code: none of them is
 *   linked. A key that names two things names nothing; no name is compared and no first one is taken.
 * - The link FOLLOWS the key at every run. When the code changes, or a second match appears, the link is taken
 *   away, and the models it fed are retired by the model sync (and come back, on the same rows, with the link).
 *
 * A retired source project keeps the link it had: nothing reads it.
 */
export async function linkSourceProjects(
  trx: Transaction<DB>,
  sourceSystem: string,
): Promise<ProjectLinkResult> {
  const changed = await sql<{ linked: boolean }>`
    WITH want AS (
      SELECT sp.id, CASE WHEN m.n = 1 AND s.n = 1 THEN m.project_id END AS project_id
        FROM bim.source_project sp
        LEFT JOIN LATERAL (SELECT count(*)::int AS n, min(p.id::text)::uuid AS project_id
                             FROM core.project p
                            WHERE p.retired_at IS NULL AND p.code = sp.job_number) m ON true
        LEFT JOIN LATERAL (SELECT count(*)::int AS n
                             FROM bim.source_project o
                            WHERE o.source_system = sp.source_system AND o.retired_at IS NULL
                              AND o.job_number = sp.job_number) s ON true
       WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL)
    UPDATE bim.source_project sp
       SET project_id = want.project_id
      FROM want
     WHERE sp.id = want.id AND sp.project_id IS DISTINCT FROM want.project_id
    RETURNING sp.project_id IS NOT NULL AS linked`.execute(trx);
  const linked = changed.rows.filter((row) => row.linked).length;
  return { linked, unlinked: changed.rows.length - linked };
}

/**
 * Marks the files to show (`bim.source_item.tracked`): a live file of a type of `MODEL_FILE_TYPES` in a live,
 * linked source project. Every other live file of this source is not tracked. Returns the rows changed.
 */
export async function markModelFiles(trx: Transaction<DB>, sourceSystem: string): Promise<number> {
  const result = await sql`
    UPDATE bim.source_item i
       SET tracked = w.want
      FROM (SELECT f.id,
                   sp.project_id IS NOT NULL
                     AND coalesce(f.file_type = ANY(${[...MODEL_FILE_TYPES]}::text[]), false) AS want
              FROM bim.source_item f
              JOIN bim.source_project sp ON sp.id = f.source_project_id
             WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL
               AND f.retired_at IS NULL AND f.kind = 'file') w
     WHERE i.id = w.id AND i.tracked IS DISTINCT FROM w.want`.execute(trx);
  return Number(result.numAffectedRows ?? 0);
}

/**
 * Metres per unit of a level elevation, for the unit codes a connector may state
 * (`SourceModelVersionDetail.elevationUnit`). A unit that is not in this list is NOT KNOWN: the elevation is then not
 * written to `core.level.elevation_m`, and the run says `level_unit_unknown`. Nothing is guessed from the size of a
 * number. Today no connector states a unit (Q503), so no model elevation is written yet.
 */
const METRES_PER_UNIT: Readonly<Record<string, number>> = {
  m: 1,
  cm: 0.01,
  mm: 0.001,
  ft: 0.3048,
  in: 0.0254,
};
export const metresPerUnit = (unit: string | null): number | undefined =>
  unit === null ? undefined : METRES_PER_UNIT[unit];
