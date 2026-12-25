import type { StatusCount, TypeSummary } from '@nexus/shared';
import { useMemo } from 'react';
import { useEnergySummary, useEquipmentSummary } from '../../api/queries';

export interface FilterOption {
  value: string;
  label: string;
}

export interface FilterOptions {
  types: FilterOption[];
  categories: FilterOption[];
  statuses: FilterOption[];
  /** False while the summaries load, or when both failed (the selects then offer only "All"). */
  ready: boolean;
}

const byLabel = (a: FilterOption, b: FilterOption) => a.label.localeCompare(b.label);

function unique(options: FilterOption[]): FilterOption[] {
  const seen = new Map<string, FilterOption>();
  for (const option of options) if (!seen.has(option.value)) seen.set(option.value, option);
  return [...seen.values()].sort(byLabel);
}

/**
 * The filter options come from the data, never from a list in the code (docs/11 rule 8, backlog
 * S6-06 step 3): the asset types, type categories and DATOMS status labels present in the project.
 * The table covers every physical asset, so both summaries are read: Box 2 (outside the energy
 * category) and Box 3's `equipment` (the energy category). Both are already cached by the project
 * page, and refresh with the table, so a status that appears in a row can also be chosen. An asset with no type or no status has nothing to filter by, so it adds no option.
 */
export function useFilterOptions(projectId: string): FilterOptions {
  const equipment = useEquipmentSummary(projectId, { refresh: true });
  const energy = useEnergySummary(projectId, { refresh: true });
  return useMemo(() => {
    const types: TypeSummary[] = [
      ...(equipment.data?.byType ?? []),
      ...(energy.data?.equipment.byType ?? []),
    ];
    const statuses: StatusCount[] = [
      ...(equipment.data?.byStatus ?? []),
      ...(energy.data?.equipment.byStatus ?? []),
    ];
    return {
      types: unique(
        types.flatMap((t) =>
          t.assetType ? [{ value: t.assetType, label: t.displayName ?? t.assetType }] : [],
        ),
      ),
      categories: unique(
        types.flatMap((t) => (t.category ? [{ value: t.category, label: t.category }] : [])),
      ),
      statuses: unique(
        statuses.flatMap((s) =>
          s.sourceValue ? [{ value: s.sourceValue, label: s.sourceValue }] : [],
        ),
      ),
      ready: equipment.isSuccess || energy.isSuccess,
    };
  }, [equipment.data, energy.data, equipment.isSuccess, energy.isSuccess]);
}
