import { describe, expect, it } from 'vitest';
import {
  contentResponseHeaders,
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
      for (const cache of ['immutable', 'no-store'] as const) {
        const headers = contentResponseHeaders({ contentType, sizeBytes: 10, cache });
        expect(headers['x-content-type-options']).toBe('nosniff');
      }
    }
  });

  it('a model file: its type, a download when opened as a page, kept privately', () => {
    expect(
      contentResponseHeaders({
        contentType: 'model/gltf-binary',
        sizeBytes: 1234,
        etag: '"abc"',
        cache: 'immutable',
      }),
    ).toEqual({
      'x-content-type-options': 'nosniff',
      'content-type': 'model/gltf-binary',
      'content-disposition': 'attachment',
      'content-length': '1234',
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=31536000, immutable',
      etag: '"abc"',
    });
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
