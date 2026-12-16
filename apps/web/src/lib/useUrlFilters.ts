import { useLayoutEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router';

/** How long a search box waits after the last key before it writes the URL. */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * A list's filters, kept in the URL so a link reproduces the view. `parse` ignores a malformed value and `toParams`
 * writes only what differs from the defaults; both must be constant (module scope).
 */
export function useUrlFilters<T extends object>(
  parse: (params: URLSearchParams) => T,
  toParams: (filters: T) => URLSearchParams,
) {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => parse(params), [parse, params]);
  // Every change starts from the newest URL, not from this render's `filters`: two changes before a re-render (clear
  // the category, then pick "Last 30 days") both stay (D21-04h QA M1), and a search timer that fires after another
  // filter changed keeps that change (D21-06h QA B1). react-router's functional
  // `setParams(prev => ...)` would not help: its `prev` is this render's params too.
  // Synced in the commit (a layout effect), so no user event can fall between a render and the sync.
  const latest = useRef(params);
  useLayoutEffect(() => {
    latest.current = params;
  }, [params]);
  const replace = (next: T) => {
    const nextParams = toParams(next);
    latest.current = nextParams;
    setParams(nextParams, { replace: true });
  };
  return {
    filters,
    /** Changes some filters and keeps the others. */
    update: (patch: Partial<T>) => replace({ ...parse(latest.current), ...patch }),
    /** Replaces them all. */
    replace,
  };
}
