import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SUCCESS_HOLD_MS } from '../../styles/motion';

/** Where a slow action stands. `success` lasts `SUCCESS_HOLD_MS` (1.5 s), then it is `idle` again. */
export type BusyStatus = 'idle' | 'busy' | 'success' | 'error';

export type BusyAction<A extends unknown[], R> = {
  /** Starts the action, unless one is already running: then it does nothing and returns `undefined`. */
  run: (...args: A) => Promise<R | undefined>;
  status: BusyStatus;
  busy: boolean;
  /** What the last run threw, until the next run starts (show it inline, next to the button). */
  error: unknown;
  /** Back to `idle`, dropping the error (for example when the dialog that showed it closes). */
  reset: () => void;
};

/**
 * One slow action behind a button (docs/11 "Busy buttons"). While it runs the button is busy (`Button status`):
 * disabled for clicks with a spinner and a busy label, and a second click, a double click or a key repeat starts
 * nothing. It is ready again when the work ends, both after success and after failure; the error stays in `error`
 * for the screen to show inline. With `showSuccess`, success holds for 1.5 s (a check and "Saved").
 *
 * The guard is a ref, so two clicks in the same task (before React renders "busy") still start the work once.
 */
export function useBusyAction<A extends unknown[], R>(
  action: (...args: A) => Promise<R> | R,
  options: { showSuccess?: boolean } = {},
): BusyAction<A, R> {
  const { showSuccess = false } = options;
  const [status, setStatus] = useState<BusyStatus>('idle');
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const hold = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(action);
  useLayoutEffect(() => {
    latest.current = action;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(hold.current);
    };
  }, []);

  const run = useCallback(
    async (...args: A): Promise<R | undefined> => {
      if (inFlight.current) return undefined;
      inFlight.current = true;
      clearTimeout(hold.current);
      setError(null);
      setStatus('busy');
      try {
        const result = await latest.current(...args);
        if (mounted.current) {
          if (showSuccess) {
            setStatus('success');
            hold.current = setTimeout(() => {
              if (mounted.current) setStatus('idle');
            }, SUCCESS_HOLD_MS);
          } else {
            setStatus('idle');
          }
        }
        return result;
      } catch (thrown) {
        if (mounted.current) {
          setError(thrown);
          setStatus('error');
        }
        return undefined;
      } finally {
        inFlight.current = false;
      }
    },
    [showSuccess],
  );

  const reset = useCallback(() => {
    clearTimeout(hold.current);
    setError(null);
    setStatus('idle');
  }, []);

  return { run, status, busy: status === 'busy', error, reset };
}
