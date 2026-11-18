import { z } from 'zod';

/** Control characters, including NUL (which PostgreSQL rejects in text) and DEL. */
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** True when the text holds no control character. */
export const hasNoControlCharacters = (text: string): boolean => !CONTROL_CHARACTERS.test(text);

/** Free text from a query string: trimmed, 1 to `max` characters, no control characters. */
export const safeText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(hasNoControlCharacters, { message: 'Must not contain control characters.' });
