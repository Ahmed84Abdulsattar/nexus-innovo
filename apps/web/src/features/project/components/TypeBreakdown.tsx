import type { StatusCount, TypeSummary } from '@nexus/shared';
import { StatusTag } from '../../../components/data/StatusTag';
import { LiveText } from '../../../components/motion';

/** Asset count per DATOMS status: the label as reported, with the Nexus display bucket's colour. */
export function StatusCounts({ items, label }: { items: readonly StatusCount[]; label: string }) {
  if (items.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2">
      {items.map((entry) => (
        <li
          key={`${entry.sourceValue ?? ''}|${entry.display}`}
          className="inline-flex items-center gap-2 text-sm"
        >
          <StatusTag sourceValue={entry.sourceValue} display={entry.display} />
          <span className="font-semibold">
            <LiveText>{entry.count}</LiveText>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * One row per asset type present in the data (nothing is listed that the API did not return), each
 * with its count and its DATOMS status counts. A type the catalogue has not mapped is "Unmapped type".
 */
export function TypeBreakdown({ types }: { types: readonly TypeSummary[] }) {
  if (types.length === 0) return null;
  return (
    <ul aria-label="By asset type" className="flex flex-col gap-3">
      {types.map((type) => {
        const name = type.displayName ?? 'Unmapped type';
        return (
          <li key={type.assetType ?? '(none)'} className="min-w-0">
            <p className="flex items-baseline justify-between gap-2 text-sm">
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{name}</span>
              <span className="font-semibold">
                <LiveText>{type.count}</LiveText>
              </span>
            </p>
            <div className="mt-1">
              <StatusCounts items={type.byStatus} label={`${name} by status`} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
