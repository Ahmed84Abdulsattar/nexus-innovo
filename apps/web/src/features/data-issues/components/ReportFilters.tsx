import { DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS, DATA_ISSUE_MAX_RANGE_DAYS } from '@nexus/shared';
import { useMemo } from 'react';
import { useProjectNames } from '../../../api/queries';
import { Button, DubaiDatesFields, SelectField } from '../../../components/ui';
import { dubaiToday } from '../../../lib/dubai-days';
import { hasFilters, RANGE_DAYS, type Range, type ReportFilters as Filters } from '../filters';
import { STATUS_LABELS } from '../labels';

const lastDays = (days: number) => `Last ${days} days`;

const STATUS_OPTIONS = [
  { value: 'resolved', label: STATUS_LABELS.resolved },
  { value: 'all', label: 'Open and resolved' },
];
const RANGE_OPTIONS = [
  ...Object.entries(RANGE_DAYS).map(([value, days]) => ({ value, label: lastDays(days) })),
  { value: 'custom', label: 'Custom dates' },
];

/** Project, status, period and "Unread only", all in the URL. */
export function ReportFilters({
  filters,
  windowDays,
  onChange,
  onClear,
}: {
  filters: Filters;
  /** The API's unread window; undefined while it is not known. */
  windowDays: number | undefined;
  onChange: (patch: Partial<Filters>) => void;
  onClear: () => void;
}) {
  const projects = useProjectNames(true);
  const projectOptions = useMemo(() => {
    const list = [...projects.names].map(([value, label]) => ({ value, label }));
    // Keep a project from a link that the list does not hold, so the control never lies.
    if (filters.project && !projects.names.has(filters.project))
      list.push({ value: filters.project, label: 'Project from the link' });
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }, [projects.names, filters.project]);

  return (
    <section aria-label="Filters" className="mt-4 rounded-lg border border-border bg-surface p-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField
          label="Project"
          allLabel={projects.loading ? 'All projects (loading names)' : 'All projects'}
          value={filters.project ?? ''}
          options={projectOptions}
          onChange={(value) => onChange({ project: value || undefined })}
        />
        <SelectField
          label="Status"
          allLabel={STATUS_LABELS.open}
          value={filters.status === 'open' ? '' : filters.status}
          options={STATUS_OPTIONS}
          onChange={(value) => onChange({ status: (value || 'open') as Filters['status'] })}
        />
        <SelectField
          label="Reported"
          allLabel={
            !filters.unread
              ? lastDays(DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS)
              : windowDays === undefined
                ? 'The whole unread period'
                : lastDays(windowDays)
          }
          value={filters.range ?? ''}
          options={RANGE_OPTIONS}
          onChange={(value) => {
            const today = dubaiToday();
            onChange(
              value === 'custom'
                ? { range: 'custom', from: today, to: today }
                : { range: (value || null) as Range, from: undefined, to: undefined },
            );
          }}
        />
        <label className="flex min-h-11 items-center gap-2 self-end text-sm font-medium">
          <input
            type="checkbox"
            className="size-5"
            checked={filters.unread}
            onChange={(event) => onChange({ unread: event.target.checked })}
          />
          Unread only
        </label>
      </div>
      {filters.range === 'custom' ? (
        <DubaiDatesFields
          from={filters.from}
          to={filters.to}
          maxDays={DATA_ISSUE_MAX_RANGE_DAYS}
          onChange={onChange}
        />
      ) : null}
      {hasFilters(filters) ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={onClear}>
            Clear filters
          </Button>
        </div>
      ) : null}
    </section>
  );
}
