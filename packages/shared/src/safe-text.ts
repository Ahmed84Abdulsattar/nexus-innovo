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

/**
 * A label an admin types and the API stores and shows (a group name): trimmed, 1 to `max` characters, and no
 * control or invisible format characters (zero-width, bidi overrides) that could spoof what an admin reads.
 */
export const safeLabel = (max: number) =>
  z
    .string()
    // Every space-like separator (no-break space, ideographic space, ...) becomes a plain space, so two names that
    // look the same are the same.
    .overwrite((v) => v.replace(/\p{Zs}/gu, ' '))
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v), {
      message: 'Must not contain control or invisible characters.',
    });

/**
 * A project name: what an admin may type (S3-09) and what the worker accepts from a source site name before it
 * matches or creates a project (S3-02). One schema, so a name a source sends can never be one an admin could not type.
 */
export const projectNameSchema = safeLabel(200);
