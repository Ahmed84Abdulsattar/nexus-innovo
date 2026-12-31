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
  /**
   * Nexus projects that one source project feeds and another live source project reports the code of (review M2):
   * the source's own project ids, the one that keeps the link first. At most 10 others each.
   */
  ambiguous: { kept: string; others: string[] }[];
}

/** Most other source project ids one `source_project_ambiguous` warning names. */
const MAX_AMBIGUOUS_OTHERS = 10;

/**
 * Q490 (suggested answer, not confirmed): a live source project feeds the live Nexus project whose
 * `core.project.code` is EXACTLY EQUAL to the code the source reports for it (`bim.source_project.job_number`).
 *
 * - No code at the source, or no Nexus project with that code: not linked.
 * - Two Nexus projects with that code: none of them is linked. A key that names two things names nothing; no name
 *   is compared and no first one is taken.
 * - Two live source projects of this source with that code (review M2, Q602): the one that ALREADY feeds the Nexus
 *   project keeps the link, and the newcomer is not linked (`ambiguous`, a warning of the run). When neither fed it
 *   before, neither is linked.
 * - The link FOLLOWS the stored key at every run. The stored key itself changes only after
 *   `catalogue.retire_after_misses` complete project lists in a row reported another code or none (the project
 *   list of `bim-source-sync`), so one bad read never unlinks. A change on the Nexus side (the project's code, a
 *   second Nexus project with it, a retired project) takes effect at once. The models an unlinked project fed are
 *   retired by the model sync (and come back, on the same rows, with the link).
 *
 * A retired source project keeps the link it had: nothing reads it.
 */
export async function linkSourceProjects(
  trx: Transaction<DB>,
  sourceSystem: string,
): Promise<ProjectLinkResult> {
  const changed = await sql<{ linked: boolean }>`
    WITH want AS (
      SELECT sp.id,
             CASE WHEN m.n = 1 AND (sp.project_id = m.project_id OR o.n = 0) THEN m.project_id END AS project_id
        FROM bim.source_project sp
        LEFT JOIN LATERAL (SELECT count(*)::int AS n, min(p.id::text)::uuid AS project_id
                             FROM core.project p
                            WHERE p.retired_at IS NULL AND p.code = sp.job_number) m ON true
        LEFT JOIN LATERAL (SELECT count(*)::int AS n
                             FROM bim.source_project x
                            WHERE x.source_system = sp.source_system AND x.retired_at IS NULL
                              AND x.job_number = sp.job_number AND x.id <> sp.id) o ON true
       WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL)
    UPDATE bim.source_project sp
       SET project_id = want.project_id
      FROM want
     WHERE sp.id = want.id AND sp.project_id IS DISTINCT FROM want.project_id
    RETURNING sp.project_id IS NOT NULL AS linked`.execute(trx);
  const linked = changed.rows.filter((row) => row.linked).length;
  // After the update: a linked project, and the live projects of this source with its code that are not linked.
  const ambiguous = await sql<{ kept: string; others: string[] }>`
    SELECT k.external_id AS kept,
           array_agg(x.external_id ORDER BY x.external_id COLLATE "C") AS others
      FROM bim.source_project k
      JOIN core.project p ON p.id = k.project_id AND p.retired_at IS NULL AND p.code = k.job_number
      JOIN bim.source_project x ON x.source_system = k.source_system AND x.retired_at IS NULL
                               AND x.job_number = k.job_number AND x.id <> k.id
     WHERE k.source_system = ${sourceSystem} AND k.retired_at IS NULL
     GROUP BY k.external_id
     ORDER BY k.external_id COLLATE "C"`.execute(trx);
  return {
    linked,
    unlinked: changed.rows.length - linked,
    ambiguous: ambiguous.rows.map((row) => ({
      kept: row.kept,
      others: row.others.slice(0, MAX_AMBIGUOUS_OTHERS),
    })),
  };
}

/**
 * Marks the files to show (`bim.source_item.tracked`): a live file of a type of `fileTypes` (default
 * `MODEL_FILE_TYPES`; the Forge bucket source gives Revit and IFC, P2-OSS review L7) in a live, linked source
 * project. Every other live file of this source is not tracked. Returns the rows changed.
 */
export async function markModelFiles(
  trx: Transaction<DB>,
  sourceSystem: string,
  fileTypes: readonly string[] = MODEL_FILE_TYPES,
): Promise<number> {
  const result = await sql`
    UPDATE bim.source_item i
       SET tracked = w.want
      FROM (SELECT f.id,
                   sp.project_id IS NOT NULL
                     AND coalesce(f.file_type = ANY(${[...fileTypes]}::text[]), false) AS want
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
