import {
  MATERIAL_ROW_ERRORS_MAX,
  MATERIAL_ROW_ERROR_CODES,
  type MaterialRowError,
  type MaterialRowErrorCode,
} from '@nexus/shared';

/**
 * The first `max` row errors and how many were left out: the `rowErrors` and `rowErrorsOmitted` of the 422
 * `materials_file_rejected` answer. The order of the parser is kept (header problems first, then by row).
 */
export function capRowErrors(
  rowErrors: readonly MaterialRowError[],
  max: number = MATERIAL_ROW_ERRORS_MAX,
): { rowErrors: MaterialRowError[]; rowErrorsOmitted: number } {
  const kept = rowErrors.slice(0, Math.max(0, max));
  return { rowErrors: kept, rowErrorsOmitted: rowErrors.length - kept.length };
}

/** How many errors of each code: what the audit row of a rejected file records. Codes only, no file content. */
export function countRowErrorCodes(
  rowErrors: readonly MaterialRowError[],
): Partial<Record<MaterialRowErrorCode, number>> {
  const counts: Partial<Record<MaterialRowErrorCode, number>> = {};
  for (const code of MATERIAL_ROW_ERROR_CODES) {
    const count = rowErrors.reduce((sum, error) => sum + (error.code === code ? 1 : 0), 0);
    if (count > 0) counts[code] = count;
  }
  return counts;
}
