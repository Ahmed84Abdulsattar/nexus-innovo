/**
 * The headers of a file answer (model files, drawings), in one place so no content route forgets one
 * (05-architecture.md sections 9.6 and 13, plan review S16).
 *
 * - `X-Content-Type-Options: nosniff` is set here by name. helmet sends it on every answer too; a content route
 *   must not depend on that.
 * - The content type comes from a fixed list. Anything else is sent as `application/octet-stream`, so a stored
 *   file can never be served as HTML or script.
 * - Only a PDF is shown `inline`. Everything else is an `attachment`: opened as a page address it downloads.
 * - `private`: a file is for the signed-in person, never for a shared cache.
 */

/** The content types a content route may answer with. */
export const SERVED_CONTENT_TYPES = ['model/gltf-binary', 'application/pdf'] as const;
export type ServedContentType = (typeof SERVED_CONTENT_TYPES)[number];

const FALLBACK_CONTENT_TYPE = 'application/octet-stream';
const INLINE: readonly string[] = ['application/pdf'];
const ETAG = /^(W\/)?"[\x21\x23-\x7e]*"$/;

export interface ContentResponse {
  /** As stored with the blob. */
  contentType: string;
  /** Size of the whole file. */
  sizeBytes: number;
  /** The bytes being sent, when the answer is a part of the file (HTTP 206). */
  range?: { start: number; end: number };
  etag?: string | null;
  /**
   * `immutable`: the address names one version of the file that never changes, so the browser may keep it for a
   * year. `no-store`: never kept.
   */
  cache: 'immutable' | 'no-store';
}

/** The headers for one file answer. Header names are lower-case, as Fastify takes them. */
export function contentResponseHeaders(response: ContentResponse): Record<string, string> {
  const { sizeBytes, range } = response;
  const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
  if (
    !whole(sizeBytes) ||
    (range && (!whole(range.start) || range.end < range.start || range.end >= sizeBytes))
  ) {
    throw new RangeError('The size or the range of a content answer is not valid.');
  }
  const contentType = (SERVED_CONTENT_TYPES as readonly string[]).includes(response.contentType)
    ? response.contentType
    : FALLBACK_CONTENT_TYPE;
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'content-type': contentType,
    'content-disposition': INLINE.includes(contentType) ? 'inline' : 'attachment',
    'content-length': String(range ? range.end - range.start + 1 : sizeBytes),
    'accept-ranges': 'bytes',
    'cache-control':
      response.cache === 'immutable' ? 'private, max-age=31536000, immutable' : 'private, no-store',
  };
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${sizeBytes}`;
  if (typeof response.etag === 'string' && ETAG.test(response.etag))
    headers['etag'] = response.etag;
  return headers;
}
