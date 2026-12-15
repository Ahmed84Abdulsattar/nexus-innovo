import { z } from 'zod';

/** docs/10 "Paging": cursor based, default 50, maximum 500. */
export const MAX_PAGE_LIMIT = 500;
export const DEFAULT_PAGE_LIMIT = 50;

/** Query part of every list endpoint: `?limit=50&cursor=<opaque>`. */
export const cursorPageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe('Opaque; copy `nextCursor` from the last page.'),
});
export type CursorPageQuery = z.infer<typeof cursorPageQuerySchema>;

/** Longest name (characters) a source gives a site or an asset: the `core.source_site` CHECK, the catalogue's text limit. */
export const SOURCE_NAME_MAX_CHARS = 512;

/**
 * Longest cursor of a list sorted by such a name. The cursor is base64url of `{"v":<name>,"i":<uuid>}`: at most 4 UTF-8
 * bytes a character, plus 64 bytes for the JSON and the id (51, rounded up), and 4 base64 characters for every 3 bytes.
 * The usual 2048 is too short for a long name in a 3-byte script: the API would refuse its own `nextCursor`.
 */
export const SOURCE_NAME_CURSOR_MAX = Math.ceil(((SOURCE_NAME_MAX_CHARS * 4 + 64) * 4) / 3);

/** `cursor` for the lists sorted by a source-given name; replaces the one of `cursorPageQuerySchema`. */
export const sourceNameCursorSchema = z
  .string()
  .min(1)
  .max(SOURCE_NAME_CURSOR_MAX)
  .optional()
  .describe('Opaque; copy `nextCursor` from the last page.');

/** Response envelope of every list endpoint: `{ items, nextCursor }`. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() });
}
