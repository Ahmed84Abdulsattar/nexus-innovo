/**
 * The motion tokens of tokens.css, for the Web Animations API (which cannot read `var()` in its timing). The
 * numbers must match tokens.css: test/motion.test.ts compares them. docs/11 "Motion".
 */
export const MOTION_MS = {
  fast: 150,
  base: 240,
  slow: 400,
  slower: 600,
} as const;

/** Delay between two staggered sections, and the most steps a page staggers. */
export const STAGGER_MS = 40;
export const STAGGER_MAX_STEPS = 6;

/** How far a page rises (forward) or falls (back) as it enters, in px. */
export const RISE_PX = 10;

/** The design system's curves. No bounce, no overshoot. */
export const EASE = {
  /** Things arriving: quick, then settling. */
  outQuart: 'cubic-bezier(0.25, 1, 0.5, 1)',
  /** Pages and panels settling. */
  outExpo: 'cubic-bezier(0.16, 1, 0.3, 1)',
  /** Things leaving. */
  in: 'cubic-bezier(0.5, 0, 0.75, 0)',
  /** Something moving from one place to another. */
  move: 'cubic-bezier(0.65, 0, 0.35, 1)',
} as const;

/** A loading cue is never shown for work shorter than this (no flash). */
export const CUE_DELAY_MS = 300;
/** From here on a loading cue adds a message (and progress when it is known). */
export const CUE_SLOW_MS = 2000;
/** How long a button shows its success ("Saved") before it returns to its label. */
export const SUCCESS_HOLD_MS = 1500;
