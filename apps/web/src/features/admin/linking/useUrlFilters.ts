import { useLayoutEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';

/** How long the search boxes of the linking page wait after the last key before they write the URL. */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * Writes a change of some filters into the URL. The other filters come from the newest values, never from the render
 * the caller was made in: a search timer that fires after another filter changed keeps that change (D21-06h QA B1),
 * and so do two changes before the next render.
 */
export function useUrlFilters<F extends object>(
  filters: F,
  toParams: (filters: F) => Record<string, string>,
): (next: Partial<F>) => void {
  const [, setParams] = useSearchParams();
  const latest = useRef(filters);
  useLayoutEffect(() => {
    latest.current = filters;
  }, [filters]);
  return (next) => {
    latest.current = { ...latest.current, ...next };
    setParams(toParams(latest.current), { replace: true });
  };
}
