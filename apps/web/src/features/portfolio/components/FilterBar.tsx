import type { ProjectListFilters } from '../../../api/queries';
import { Button } from '../../../components/ui';
import { SORT_OPTIONS, hasActiveFilters } from '../filters';
import type { components } from '../../../api/schema';
import { StateTag } from './StateTag';

type Summary = components['schemas']['ProjectSummaryDto_Output'];

const selectClass =
  'block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-fg';

/**
 * Filters: state chips, then type, district and sort as native selects (keyboard and screen reader
 * friendly, 44 px high). The options come from the data: the state list from `/v1/config`, types and
 * districts (by id) from `/v1/projects/summary`, so a new type or district appears with no code change.
 */
export function FilterBar({
  filters,
  summary,
  states,
  onChange,
  onClear,
}: {
  filters: ProjectListFilters;
  summary: Summary | undefined;
  /** `/v1/config` `enums.projectStates`. */
  states: readonly { key: string; label: string }[];
  onChange: (patch: Partial<ProjectListFilters>) => void;
  onClear: () => void;
}) {
  const stateCount = (key: string) => summary?.byState.find((entry) => entry.state === key)?.count;
  // Keep a selected value that the summary no longer lists (a stale link), so the control never lies.
  const types = summary?.byType ?? [];
  const districts = summary?.byDistrict ?? [];
  return (
    <div className="flex flex-col gap-2" role="group" aria-label="Filters">
      <div role="group" aria-label="State" className="flex flex-wrap gap-2">
        <button
          type="button"
          aria-pressed={filters.state === ''}
          onClick={() => onChange({ state: '' })}
          className="inline-flex min-h-11 items-center rounded-full border border-border-strong bg-surface-raised px-4 text-sm font-medium aria-pressed:border-primary aria-pressed:bg-selected aria-pressed:font-semibold aria-pressed:ring-1 aria-pressed:ring-primary"
        >
          All states
        </button>
        {states.map((state) => {
          const count = stateCount(state.key);
          return (
            <button
              key={state.key}
              type="button"
              aria-pressed={filters.state === state.key}
              onClick={() => onChange({ state: filters.state === state.key ? '' : state.key })}
              className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border-strong bg-surface-raised px-3 text-sm font-medium aria-pressed:border-primary aria-pressed:bg-selected aria-pressed:font-semibold aria-pressed:ring-1 aria-pressed:ring-primary"
            >
              <StateTag state={state.key} label={state.label} />
              {count === undefined ? null : (
                <span className="text-fg-muted">
                  <span className="sr-only">, </span>
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3">
        <label className="text-xs font-medium text-fg-muted">
          Type
          <select
            className={`${selectClass} mt-1`}
            value={filters.type}
            onChange={(event) => onChange({ type: event.target.value })}
          >
            <option value="">All types</option>
            {filters.type && !types.some((entry) => entry.type === filters.type) ? (
              <option value={filters.type}>{filters.type}</option>
            ) : null}
            {types.map((entry) => (
              <option key={entry.type} value={entry.type}>
                {entry.type} ({entry.count})
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-medium text-fg-muted">
          District
          <select
            className={`${selectClass} mt-1`}
            value={filters.district}
            onChange={(event) => onChange({ district: event.target.value })}
          >
            <option value="">All districts</option>
            {filters.district &&
            !districts.some((entry) => entry.districtId === filters.district) ? (
              <option value={filters.district}>Selected district</option>
            ) : null}
            {districts.map((entry) => (
              <option key={entry.districtId} value={entry.districtId}>
                {entry.district}
                {entry.emirate ? `, ${entry.emirate}` : ''} ({entry.count})
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs font-medium text-fg-muted">
          Sort
          <select
            className={`${selectClass} mt-1`}
            value={filters.sort}
            onChange={(event) =>
              onChange({ sort: event.target.value as ProjectListFilters['sort'] })
            }
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
            {SORT_OPTIONS.some((option) => option.value === filters.sort) ? null : (
              <option value={filters.sort}>{filters.sort}</option>
            )}
          </select>
        </label>
      </div>
      {hasActiveFilters(filters) ? (
        <div>
          <Button variant="secondary" onClick={onClear}>
            Clear filters
          </Button>
        </div>
      ) : null}
    </div>
  );
}
