import { useSyncExternalStore } from 'react';
import { EASE, MOTION_MS, RISE_PX, STAGGER_MAX_STEPS, STAGGER_MS } from '../../styles/motion';

/**
 * The motion layer (docs/11 "Motion"). One place decides how things move, so every screen moves the same way and
 * `prefers-reduced-motion` is honoured everywhere: with it, nothing moves (no transform), and enters are instant.
 * Only transform and opacity are animated. Animations use the Web Animations API, so they can be tested and they
 * leave no style behind when they end (no `fill: forwards`).
 */

const QUERY = '(prefers-reduced-motion: reduce)';

function mediaQuery(): MediaQueryList | undefined {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(QUERY)
    : undefined;
}

/** True when the person asked the system for less motion. */
export function prefersReducedMotion(): boolean {
  return mediaQuery()?.matches ?? false;
}

function subscribe(onChange: () => void): () => void {
  const query = mediaQuery();
  if (!query) return () => undefined;
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/** `prefersReducedMotion()` as a hook that follows a change of the setting. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, prefersReducedMotion, () => false);
}

/** Forward: the page rises from below. Back: it settles from above, the reverse of how it left. */
export type MotionDirection = 'forward' | 'back';

/** The keyframes of a page or section entering. With reduced motion: none at all (the page is just there). */
export function enterKeyframes(direction: MotionDirection, reduced: boolean): Keyframe[] {
  if (reduced) return [];
  const from = direction === 'back' ? -RISE_PX : RISE_PX;
  return [
    { opacity: 0, transform: `translateY(${from}px)` },
    { opacity: 1, transform: 'translateY(0)' },
  ];
}

/** The keyframes of something fading in (skeleton to content, a value that changed). None with reduced motion. */
export function fadeInKeyframes(reduced: boolean): Keyframe[] {
  return reduced ? [] : [{ opacity: 0 }, { opacity: 1 }];
}

/** Where a panel or drawer comes from. */
export type SlideFrom = 'right' | 'left' | 'bottom';

/** A panel or drawer sliding in from its edge. Reduced motion: none. */
export function slideInKeyframes(from: SlideFrom, reduced: boolean): Keyframe[] {
  if (reduced) return [];
  const offset = {
    right: 'translateX(24px)',
    left: 'translateX(-24px)',
    bottom: 'translateY(32px)',
  }[from];
  return [
    { opacity: 0, transform: offset },
    { opacity: 1, transform: 'none' },
  ];
}

/** Runs keyframes on an element when the browser can; does nothing when there are none or no API (jsdom). */
export function play(
  element: Element | null | undefined,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | undefined {
  if (!element || keyframes.length === 0 || typeof element.animate !== 'function') return undefined;
  // `backwards` holds the first frame during a delay, so a staggered section never shows before it enters.
  return element.animate(keyframes, { fill: 'backwards', ...options });
}

/** The page's sections fade and rise in, 40 ms apart (at most 6 steps). */
export function playPageEnter(
  page: HTMLElement | null,
  direction: MotionDirection,
  reduced = prefersReducedMotion(),
): void {
  if (!page || reduced) return;
  for (const [index, section] of staggerTargets(page).entries()) {
    play(section, enterKeyframes(direction, reduced), {
      duration: MOTION_MS.slow,
      easing: EASE.outExpo,
      delay: Math.min(index, STAGGER_MAX_STEPS - 1) * STAGGER_MS,
    });
  }
}

/**
 * The sections that stagger: the children of the page's `<main>`, or of the one wrapper inside it. A page can name
 * its own with `data-stagger` on a container. At most 6 get their own step; the rest enter with the 6th.
 */
export function staggerTargets(page: HTMLElement): HTMLElement[] {
  let container: Element | null =
    page.querySelector('[data-stagger]') ?? page.querySelector('main');
  if (!container) return [page];
  // A page whose <main> holds one wrapper staggers the wrapper's children (two levels at most).
  for (let depth = 0; depth < 2; depth += 1) {
    const only: Element | null =
      container.children.length === 1 ? container.firstElementChild : null;
    if (!(only instanceof HTMLElement) || only.children.length < 2) break;
    container = only;
  }
  return [...container.children].filter((c): c is HTMLElement => c instanceof HTMLElement);
}
