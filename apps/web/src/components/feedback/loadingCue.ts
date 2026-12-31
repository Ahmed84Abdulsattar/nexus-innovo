import { useEffect, useState } from 'react';
import { CUE_DELAY_MS, CUE_SLOW_MS } from '../../styles/motion';

/**
 * How much loading cue to show (docs/11 "Loading"): `hidden` for the first 300 ms (a quick answer never flashes a
 * spinner or skeleton), then `shown` (a spinner or skeleton), and from 2 s `slow` (add a message, and progress when
 * it is known).
 */
export type CuePhase = 'hidden' | 'shown' | 'slow';

/** The phase after `elapsedMs` of loading. */
export function cuePhaseAt(
  elapsedMs: number,
  { delayMs = CUE_DELAY_MS, slowMs = CUE_SLOW_MS }: { delayMs?: number; slowMs?: number } = {},
): CuePhase {
  if (elapsedMs < delayMs) return 'hidden';
  return elapsedMs < slowMs ? 'shown' : 'slow';
}

/**
 * The duration-threshold helper as a hook: the phase of a loading cue while `active` is true, `hidden` when it is
 * not. For cues drawn by script (a message after 2 s, a full-screen state). A skeleton or spinner that only needs the
 * 300 ms delay can use the `cue-delay` class instead (tailwind.css), which needs no timer.
 */
export function useLoadingCue(
  active: boolean,
  options: { delayMs?: number; slowMs?: number } = {},
): CuePhase {
  const { delayMs = CUE_DELAY_MS, slowMs = CUE_SLOW_MS } = options;
  const [phase, setPhase] = useState<CuePhase>('hidden');
  useEffect(() => {
    if (!active) {
      setPhase('hidden');
      return;
    }
    const shown = setTimeout(() => setPhase('shown'), delayMs);
    const slow = setTimeout(() => setPhase('slow'), slowMs);
    return () => {
      clearTimeout(shown);
      clearTimeout(slow);
    };
  }, [active, delayMs, slowMs]);
  return active ? phase : 'hidden';
}
