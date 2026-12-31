import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigationType } from 'react-router';
import { playPageEnter, useReducedMotion } from './motion';

/**
 * Wraps the routed page in the app shell. When the path changes, the new page's sections fade and rise in 40 ms
 * apart (forward), or settle from above (Back, a POP navigation), so a page never just pops up. A change of the
 * query string only (a filter, a selected project) does not replay it. With reduced motion nothing moves.
 * The old page's fade-out is the View Transitions API's (`withViewTransitions`, tailwind.css), where the browser has it.
 */
export function PageTransition({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const reduced = useReducedMotion();
  const first = useRef(true);
  useLayoutEffect(() => {
    // The first page enters too: the app opening is a page arriving.
    playPageEnter(
      ref.current,
      navigationType === 'POP' && !first.current ? 'back' : 'forward',
      reduced,
    );
    first.current = false;
    // Only the path: the direction and the setting are read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  return (
    <div ref={ref} data-page-transition="" className="flex min-w-0 flex-1 flex-col">
      {children}
    </div>
  );
}
