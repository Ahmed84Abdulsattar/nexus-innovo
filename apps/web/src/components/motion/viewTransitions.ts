import { type To } from 'react-router';
import { prefersReducedMotion } from './motion';

/** What `withViewTransitions` needs of a data router. */
type NavigatingRouter = {
  navigate: {
    (to: number): Promise<void>;
    (to: To | null, opts?: { viewTransition?: boolean } & Record<string, unknown>): Promise<void>;
  };
};

/** The path a navigation goes to, or null when it keeps the current path (a query or hash change only). */
export function targetPath(to: To | null, base: string = window.location.href): string | null {
  if (to === null) return null;
  if (typeof to === 'string') {
    if (to === '' || to.startsWith('?') || to.startsWith('#')) return null;
    return new URL(to, base).pathname;
  }
  return to.pathname ? new URL(to.pathname, base).pathname : null;
}

/** True when the browser has the View Transitions API and the person has not asked for less motion. */
export function canUseViewTransitions(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof (document as Document & { startViewTransition?: unknown }).startViewTransition ===
      'function' &&
    !prefersReducedMotion()
  );
}

/**
 * Turns on React Router's `viewTransition` for every navigation that changes the page (its path), so the old page
 * fades out while the new one rises in (tailwind.css, `PageTransition`). A change of the query string only (filters,
 * a selection) never runs one, and neither does any navigation with reduced motion or without the API: then the
 * new page only rises in, the fade fallback. Back and forward (POP) reuse the transition React Router recorded.
 */
export function withViewTransitions<R extends NavigatingRouter>(router: R): R {
  const navigate = router.navigate.bind(router) as (
    to: To | number | null,
    opts?: { viewTransition?: boolean } & Record<string, unknown>,
  ) => Promise<void>;
  const wrapped = (to: To | number | null, opts?: { viewTransition?: boolean }) => {
    if (typeof to === 'number') return navigate(to);
    const path = targetPath(to);
    const changesPage = path !== null && path !== window.location.pathname;
    // A Link passes `viewTransition: undefined` when it has no prop of its own, so only a set value wins.
    return navigate(to, {
      ...opts,
      viewTransition: opts?.viewTransition ?? (changesPage && canUseViewTransitions()),
    });
  };
  router.navigate = wrapped as R['navigate'];
  return router;
}
