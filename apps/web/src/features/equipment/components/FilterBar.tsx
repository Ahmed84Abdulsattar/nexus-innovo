import type { EquipmentFilters } from '../../../api/queries';
import { Button } from '../../../components/ui';
import { hasActiveFilters, SORT_OPTIONS } from '../filters';
import type { FilterOption, FilterOptions } from '../options';
import { SearchBox } from './SearchBox';

const selectClass =
  'mt-1 block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-fg';

function Select({
  label,
  allLabel,
  value,
  options,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: string;
  options: readonly FilterOption[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="min-w-0 text-xs font-medium text-fg-muted">
      {label}
      <select
        className={selectClass}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{allLabel}</option>
        {/* Keep a value from a link that the data no longer lists, so the control never lies. */}
        {value && !options.some((option) => option.value === value) ? (
          <option value={value}>{value}</option>
        ) : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Search, type, category, DATOMS status and sort as native controls (keyboard and screen reader
 * friendly, 44 px high). The options are the values present in the project's data (`options`).
 */
export function FilterBar({
  filters,
  options,
  onChange,
  onClear,
}: {
  filters: EquipmentFilters;
  options: FilterOptions;
  onChange: (patch: Partial<EquipmentFilters>) => void;
  onClear: () => void;
}) {
  return (
    <div
      role="group"
      aria-label="Filters"
      className="grid min-w-0 grid-cols-2 items-end gap-x-3 gap-y-2 md:grid-cols-3 lg:grid-cols-[minmax(14rem,2fr)_repeat(4,minmax(9rem,1fr))_auto]"
    >
      <div className="col-span-2 md:col-span-3 lg:col-span-1">
        <SearchBox value={filters.q} onSearch={(q) => onChange({ q })} />
      </div>
      <Select
        label="Type"
        allLabel="All types"
        value={filters.type}
        options={options.types}
        onChange={(type) => onChange({ type })}
      />
      <Select
        label="Category"
        allLabel="All categories"
        value={filters.category}
        options={options.categories}
        onChange={(category) => onChange({ category })}
      />
      <Select
        label="DATOMS status"
        allLabel="All statuses"
        value={filters.status}
        options={options.statuses}
        onChange={(status) => onChange({ status })}
      />
      <label className="min-w-0 text-xs font-medium text-fg-muted">
        Sort
        <select
          className={selectClass}
          value={filters.sort}
          onChange={(event) => onChange({ sort: event.target.value as EquipmentFilters['sort'] })}
        >
          {SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <div className="min-w-0">
        <Button
          variant="secondary"
          className="w-full lg:w-auto"
          onClick={onClear}
          disabled={!hasActiveFilters(filters)}
        >
          Clear filters
        </Button>
      </div>
    </div>
  );
}
