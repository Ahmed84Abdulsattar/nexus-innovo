import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { EASE, MOTION_MS } from '../../styles/motion';
import { cn } from '../ui/cn';
import { fadeInKeyframes, play, useReducedMotion } from './motion';

/** How strong the highlight behind a changed value starts (a neutral tint, `--live-highlight`, never Aqua). */
export const LIVE_HIGHLIGHT_OPACITY = 0.07;

type Key = string | number | null;

export type LiveTextProps =
  | {
      /** Plain text or a number: it is its own change key. */
      children: string | number;
      changeKey?: Key;
      className?: string;
    }
  | {
      /** A formatted element (for example `ReportedValue`): say what identifies the value. */
      children: ReactNode;
      changeKey: Key;
      className?: string;
    };

/**
 * Text that the 60 s refresh can change (docs/11 "Motion"). When it changes, the new text is there at once and
 * fades in over the old place, with a brief neutral highlight behind it (7%) that fades away. It never counts or
 * slides a number from the old value to the new one: the screen only ever shows values the API returned (hard
 * rule 1). The first render does not flash; neither does a refresh that brings the same value.
 *
 * A string or number child is its own change key; an element child needs `changeKey`. No live region: a data
 * screen would talk all the time.
 */
export function LiveText({ children, changeKey, className }: LiveTextProps) {
  const key: Key =
    changeKey !== undefined
      ? changeKey
      : typeof children === 'string' || typeof children === 'number'
        ? children
        : null;
  const content = useRef<HTMLSpanElement>(null);
  const highlight = useRef<HTMLSpanElement>(null);
  const previous = useRef(key);
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    if (Object.is(previous.current, key)) return;
    previous.current = key;
    play(content.current, fadeInKeyframes(reduced), {
      duration: MOTION_MS.base,
      easing: EASE.outQuart,
    });
    // A change of colour that fades, not a movement, so it stays with reduced motion too.
    play(highlight.current, [{ opacity: LIVE_HIGHLIGHT_OPACITY }, { opacity: 0 }], {
      duration: MOTION_MS.slower,
      easing: EASE.outQuart,
    });
  }, [key, reduced]);
  return (
    <span
      data-live-text=""
      className={cn('relative inline-block max-w-full rounded-sm', className)}
    >
      <span
        ref={highlight}
        aria-hidden="true"
        className="pointer-events-none absolute -inset-x-1 inset-y-0 rounded-sm bg-live-highlight opacity-0"
      />
      <span ref={content} className="relative">
        {children}
      </span>
    </span>
  );
}
