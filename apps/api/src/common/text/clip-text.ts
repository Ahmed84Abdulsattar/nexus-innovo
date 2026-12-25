/**
 * Longest text one field of an answer takes: the bound of `boundedText` in `@nexus/shared`. Stored text can be
 * longer (the source or an admin wrote it); it is cut here so one over-long value can never fail a whole answer.
 */
export const MAX_ANSWER_TEXT = 600;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * Cuts `value` to at most `max` UTF-16 units (the unit a schema's `max` counts) and never leaves half of a
 * surrogate pair at the end: a character outside the basic plane (an emoji, some CJK) is kept whole or dropped
 * whole. Text that already fits is returned as it is.
 */
export function clipText(value: string, max: number = MAX_ANSWER_TEXT): string {
  if (value.length <= max) return value;
  const end = max > 0 && isHighSurrogate(value.charCodeAt(max - 1)) ? max - 1 : max;
  return value.slice(0, Math.max(end, 0));
}

/** `clipText` for a field that can be null. */
export function clipOrNull(value: string | null, max: number = MAX_ANSWER_TEXT): string | null {
  return value === null ? null : clipText(value, max);
}
