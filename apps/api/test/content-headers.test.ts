import { describe, expect, it } from 'vitest';
import {
  contentResponseHeaders,
  etagMatches,
  SERVED_CONTENT_TYPES,
} from '../src/common/blob/content-headers.js';

describe('content answer headers', () => {
  it('always sends nosniff, by name', () => {
    for (const contentType of [
      ...SERVED_CONTENT_TYPES,
      'text/html',
      'application/octet-stream',
      '',
    ]) {
      for (const cache of ['revalidate', 'immutable', 'no-store'] as const) {
        const headers = contentResponseHeaders({ contentType, sizeBytes: 10, etag: '"t"', cache });
        expect(headers['x-content-type-options']).toBe('nosniff');
        expect(headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      }
    }
  });

  it('a model file: its type, a download when opened as a page, asked about before every reuse', () => {
    expect(
      contentResponseHeaders({
        contentType: 'model/gltf-binary',
        sizeBytes: 1234,
        etag: '"abc"',
        cache: 'revalidate',
      }),
    ).toEqual({
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-type': 'model/gltf-binary',
      'content-disposition': 'attachment',
      'content-length': '1234',
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache',
      etag: '"abc"',
    });
  });

  it('the revalidate mode needs a strong ETag, or the file would never get a 304', () => {
    const base = { contentType: 'model/gltf-binary', sizeBytes: 1, cache: 'revalidate' as const };
    for (const etag of [undefined, null, '', 'abc', 'W/"abc"', '""', '"a"\r\nx: 1']) {
      expect(() => contentResponseHeaders({ ...base, etag }), String(etag)).toThrow(RangeError);
    }
    expect(contentResponseHeaders({ ...base, etag: '"0x8DC"' })['etag']).toBe('"0x8DC"');
  });

  it('the immutable mode is still there, and an unknown mode is refused', () => {
    const base = { contentType: 'model/gltf-binary', sizeBytes: 1 };
    expect(contentResponseHeaders({ ...base, cache: 'immutable' })['cache-control']).toBe(
      'private, max-age=31536000, immutable',
    );
    for (const cache of ['public', '', 'toString', undefined]) {
      expect(() =>
        contentResponseHeaders({ ...base, cache: cache as unknown as 'no-store' }),
      ).toThrow(RangeError);
    }
  });

  it('If-None-Match: the tag, one of a list, the weak form or the star', () => {
    for (const header of ['"abc"', 'W/"abc"', '"x", "abc"', ' "x" ,W/"abc" ', '*']) {
      expect(etagMatches(header, '"abc"'), header).toBe(true);
    }
    for (const header of ['"abd"', 'abc', '', '"ab', undefined, null, 5, ['"abc"'], '"abc" "x"']) {
      expect(etagMatches(header, '"abc"'), String(header)).toBe(false);
    }
    // No 304 for a file whose own tag is missing or weak.
    for (const etag of [null, undefined, '', 'W/"abc"', 'abc']) {
      expect(etagMatches('"abc"', etag)).toBe(false);
      expect(etagMatches('*', etag)).toBe(false);
    }
  });

  it('a drawing: a PDF shown inline', () => {
    const headers = contentResponseHeaders({
      contentType: 'application/pdf',
      sizeBytes: 5,
      cache: 'no-store',
    });
    expect(headers['content-type']).toBe('application/pdf');
    expect(headers['content-disposition']).toBe('inline');
    expect(headers['cache-control']).toBe('private, no-store');
    expect(headers['etag']).toBeUndefined();
  });

  it('never serves a stored type outside the list: no HTML, script or SVG', () => {
    for (const contentType of [
      'text/html',
      'image/svg+xml',
      'application/javascript',
      'application/xhtml+xml',
      'model/gltf-binary; charset=x',
      'APPLICATION/PDF',
      'application/pdf\r\nx-injected: 1',
    ]) {
      const headers = contentResponseHeaders({ contentType, sizeBytes: 1, cache: 'immutable' });
      expect(headers['content-type'], contentType).toBe('application/octet-stream');
      expect(headers['content-disposition']).toBe('attachment');
    }
  });

  it('a part of a file: the length of the part and its place', () => {
    const headers = contentResponseHeaders({
      contentType: 'model/gltf-binary',
      sizeBytes: 100,
      range: { start: 10, end: 19 },
      cache: 'immutable',
    });
    expect(headers['content-length']).toBe('10');
    expect(headers['content-range']).toBe('bytes 10-19/100');
  });

  it('refuses a size or range that makes no sense', () => {
    const base = { contentType: 'application/pdf', cache: 'immutable' as const };
    expect(() => contentResponseHeaders({ ...base, sizeBytes: -1 })).toThrow(RangeError);
    expect(() => contentResponseHeaders({ ...base, sizeBytes: 1.5 })).toThrow(RangeError);
    for (const range of [
      { start: 5, end: 4 },
      { start: 0, end: 10 },
      { start: -1, end: 2 },
      { start: 0, end: 2.5 },
      { start: 0, end: Number.NaN },
      { start: 1.5, end: 2 },
    ]) {
      expect(() => contentResponseHeaders({ ...base, sizeBytes: 10, range })).toThrow(RangeError);
    }
  });

  it('drops an etag that is not a quoted tag (it would become a header)', () => {
    for (const etag of ['abc', '"a"\r\nx: 1', '"a" "b"', '', null]) {
      const headers = contentResponseHeaders({
        contentType: 'application/pdf',
        sizeBytes: 1,
        etag,
        cache: 'immutable',
      });
      expect(headers['etag']).toBeUndefined();
    }
    expect(
      contentResponseHeaders({
        contentType: 'application/pdf',
        sizeBytes: 1,
        etag: 'W/"x"',
        cache: 'immutable',
      })['etag'],
    ).toBe('W/"x"');
  });
});
