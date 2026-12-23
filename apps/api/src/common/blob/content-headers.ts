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
 * - `Content-Security-Policy: default-src 'none'; sandbox`: a file opened as a page address can load nothing
 *   and run nothing, whatever is inside it.
 * - Model and drawing content uses the cache mode `revalidate`: the browser keeps the file but asks before
 *   every reuse, so the ticket (or the permission) is checked each time and a 304 saves the download. The route
 *   answers 304 to `If-None-Match` only AFTER that check (`etagMatches`).
 */

/** The content types a content route may answer with. */
export const SERVED_CONTENT_TYPES = ['model/gltf-binary', 'application/pdf'] as const;
export type ServedContentType = (typeof SERVED_CONTENT_TYPES)[number];

const FALLBACK_CONTENT_TYPE = 'application/octet-stream';
const INLINE: readonly string[] = ['application/pdf'];
const ETAG = /^(W\/)?"[\x21\x23-\x7e]*"$/;
/** A strong tag: the same bytes, so it also holds for a part of the file. */
const STRONG_ETAG = /^"[\x21\x23-\x7e]+"$/;
const CACHE_CONTROL = {
  revalidate: 'private, no-cache',
  immutable: 'private, max-age=31536000, immutable',
  'no-store': 'private, no-store',
} as const;
export type ContentCacheMode = keyof typeof CACHE_CONTROL;

export interface ContentResponse {
  /** As stored with the blob. */
  contentType: string;
  /** Size of the whole file. */
  sizeBytes: number;
  /** The bytes being sent, when the answer is a part of the file (HTTP 206). */
  range?: { start: number; end: number };
  etag?: string | null;
  /**
   * - `revalidate`: kept by the browser, reused only after the server said 304. Needs a strong ETag. The mode
   *   for model and drawing content, because access can end while the file is still in the cache.
   * - `no-store`: never kept.
   * - `immutable`: kept for a year with no question asked. NOT for anything behind a ticket or a permission;
   *   no route uses it today.
   */
  cache: ContentCacheMode;
}

/** The headers for one file answer. Header names are lower-case, as Fastify takes them. */
export function contentResponseHeaders(response: ContentResponse): Record<string, string> {
  const { sizeBytes, range } = response;
  const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
  if (
    !whole(sizeBytes) ||
    (range &&
      (!whole(range.start) ||
        !whole(range.end) ||
        range.end < range.start ||
        range.end >= sizeBytes))
  ) {
    throw new RangeError('The size or the range of a content answer is not valid.');
  }
  if (!Object.hasOwn(CACHE_CONTROL, response.cache)) {
    throw new RangeError('The cache mode of a content answer is not one of the list.');
  }
  if (
    response.cache === 'revalidate' &&
    !(typeof response.etag === 'string' && STRONG_ETAG.test(response.etag))
  ) {
    // With no tag the browser could never get a 304: the file would be downloaded again every time.
    throw new RangeError(
      'A content answer that is checked again before reuse needs a strong ETag.',
    );
  }
  const contentType = (SERVED_CONTENT_TYPES as readonly string[]).includes(response.contentType)
    ? response.contentType
    : FALLBACK_CONTENT_TYPE;
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-type': contentType,
    'content-disposition': INLINE.includes(contentType) ? 'inline' : 'attachment',
    'content-length': String(range ? range.end - range.start + 1 : sizeBytes),
    'accept-ranges': 'bytes',
    'cache-control': CACHE_CONTROL[response.cache],
  };
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${sizeBytes}`;
  if (typeof response.etag === 'string' && ETAG.test(response.etag))
    headers['etag'] = response.etag;
  return headers;
}

/**
 * True when the `If-None-Match` of a request names this strong ETag (or is `*`): the answer is then 304 with
 * no body. Call it only AFTER the ticket or permission check, never before: a 304 says "you may keep using
 * your copy".
 */
export function etagMatches(ifNoneMatch: unknown, etag: string | null | undefined): boolean {
  if (typeof ifNoneMatch !== 'string' || ifNoneMatch.length > 4096) return false;
  if (typeof etag !== 'string' || !STRONG_ETAG.test(etag)) return false;
  const given = ifNoneMatch.trim();
  if (given === '*') return true;
  // If-None-Match compares weakly (RFC 9110 section 13.1.2): W/"x" names "x" too.
  return given.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}
