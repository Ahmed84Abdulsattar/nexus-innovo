import { useEffect, useId, useMemo, useState } from 'react';
import { NO_PROJECT_FILTERS, useProjectList } from '../../../api/queries';
import { describeError } from '../../../api/errors';
import { inputClass } from './shared';

/**
 * Picks one project from GET /v1/projects (every page, like the portfolio). A filter box narrows
 * the list by name or code; the list itself is a native select, so it works with keyboard, touch
 * and screen readers. The admin sees every project, so the list is the whole portfolio.
 */
export function ProjectPicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (projectId: string) => void;
}) {
  const id = useId();
  const [filter, setFilter] = useState('');
  const list = useProjectList(NO_PROJECT_FILTERS);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = list;
  const pageCount = list.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, pageCount]);

  const projects = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return projects.filter(
      (p) =>
        p.id === value ||
        !needle ||
        p.name.toLowerCase().includes(needle) ||
        (p.code ?? '').toLowerCase().includes(needle),
    );
  }, [projects, filter, value]);

  if (list.isError) {
    return (
      <p role="alert" className="text-sm">
        Projects could not be loaded. {describeError(list.error).message}
      </p>
    );
  }
  const loading = list.isPending || hasNextPage;
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={`${id}-filter`} className="text-sm font-medium">
        Find a project
      </label>
      <input
        id={`${id}-filter`}
        type="search"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        placeholder="Name or code"
        autoComplete="off"
        className={inputClass}
      />
      <label htmlFor={`${id}-select`} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={`${id}-select`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={inputClass}
        aria-busy={loading}
      >
        <option value="">{loading ? 'Loading projects…' : 'Choose a project'}</option>
        {shown.map((p) => (
          <option key={p.id} value={p.id}>
            {p.code ? `${p.name} (${p.code})` : p.name}
          </option>
        ))}
      </select>
      {!loading && shown.length === 0 ? (
        <p className="text-sm text-fg-muted">No project matches.</p>
      ) : null}
    </div>
  );
}
