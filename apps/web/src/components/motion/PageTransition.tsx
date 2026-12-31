import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { playPageEnter, useReducedMotion, type MotionDirection } from './motion';

/** React Router's position in the session history (`history.state.idx`), or null when it is not there. */
function historyIndex(): number | null {
  const state: unknown = window.history.state;
  const idx = (state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' ? idx : null;
}

/**
 * Back or forward, from where the new entry sits in the history: a lower index than the page before is Back, so
 * the browser's Back, the app's own back links that call `navigate(-1)` and a Forward after them all go the right
 * way. Without an index (a first load) it is forward.
 */
export function directionOf(previous: number | null, next: number | null): MotionDirection {
  return previous !== null && next !== null && next < previous ? 'back' : 'forward';
}

/**
 * Wraps the routed page in the app shell. When the path changes, the new page's sections fade and rise in 40 ms
 * apart (forward), or settle from above (Back), so a page never just pops up. A change of the query string only (a
 * filter, a selected project) does not replay it. With reduced motion nothing moves. The old page's fade-out is the
 * View Transitions API's (`withViewTransitions`, tailwind.css), where the browser has it.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { pathname, key } = useLocation();
  const reduced = useReducedMotion();
  const index = useRef<number | null>(null);
  const shownPath = useRef<string | null>(null);
  useLayoutEffect(() => {
    const next = historyIndex();
    // The first page enters too: the app opening is a page arriving. A query change keeps the page, but its
    // history entry still counts for the next Back.
    if (shownPath.current !== pathname) {
      playPageEnter(ref.current, directionOf(index.current, next), reduced);
      shownPath.current = pathname;
    }
    index.current = next;
    // The path and the history entry: the setting is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, key]);
  return (
    <div ref={ref} data-page-transition="" className="flex min-w-0 flex-1 flex-col">
      {children}
    </div>
  );
}
