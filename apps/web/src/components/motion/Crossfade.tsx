import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { CUE_DELAY_MS, EASE, MOTION_MS } from '../../styles/motion';
import { fadeInKeyframes, play, useReducedMotion } from './motion';

/**
 * Skeleton to content (docs/11 "Loading"): while `loading`, the skeleton; when the data arrives, the content fades
 * in where the skeleton was. Content that was already there (from the cache), or that came within 300 ms (the
 * skeleton never showed), appears without a fade. Reduced motion: no fade.
 */
export function Crossfade({
  loading,
  skeleton,
  children,
  className,
  as: Tag = 'div',
}: {
  loading: boolean;
  skeleton: ReactNode;
  children: ReactNode;
  className?: string;
  /** `span` inside text (a tile's number in a `p`), else `div`. */
  as?: 'div' | 'span';
}) {
  const ref = useRef<HTMLElement>(null);
  const loadingSince = useRef<number | null>(loading ? Date.now() : null);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    if (loading) {
      loadingSince.current ??= Date.now();
      return;
    }
    const since = loadingSince.current;
    loadingSince.current = null;
    if (since !== null && Date.now() - since >= CUE_DELAY_MS) {
      play(ref.current, fadeInKeyframes(reduced), {
        duration: MOTION_MS.base,
        easing: EASE.outQuart,
      });
    }
  }, [loading, reduced]);
  return loading ? (
    <>{skeleton}</>
  ) : Tag === 'span' ? (
    <span ref={ref as RefObject<HTMLSpanElement | null>} data-crossfade="" className={className}>
      {children}
    </span>
  ) : (
    <div ref={ref as RefObject<HTMLDivElement | null>} data-crossfade="" className={className}>
      {children}
    </div>
  );
}
