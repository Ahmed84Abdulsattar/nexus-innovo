import { describe, expect, it } from 'vitest';
import {
  SITES_LIST_PATH,
  SITES_PAGE_LIMIT,
  SITE_MAX_BYTES,
  mapAsset,
  mapSite,
  mapSiteId,
  mapSiteTypeId,
  mapSitesPage,
  sitesListQuery,
  sitesPageOf,
  type RawSitesList,
} from '../src/index.js';
import { fixture } from './helpers.js';

/**
 * D21-06b: the List Sites mapping (`mapping.ts`, docs/07 section 2.4). Every field as reported, sanitised; a field that
 * is missing or unusable is absent, never a default; a row with no usable id is invalid.
 */

const row = (over: Record<string, unknown> = {}) => ({
  id: '4127',
  name: 'Pune WTP',
  category_id: 12,
  category_name: 'Water Treatment Plant',
  latitude: 18.5204,
  longitude: 73.8567,
  ...over,
});

describe('List Sites request', () => {
  it('path and query: page then limit 1,000, each once', () => {
    expect(SITES_LIST_PATH).toBe('/sites');
    expect(SITES_PAGE_LIMIT).toBe(1000);
    expect(sitesListQuery(1)).toBe('/sites?page=1&limit=1000');
    expect(sitesListQuery(3, 20)).toBe('/sites?page=3&limit=20');
    const q = new URLSearchParams(sitesListQuery(2).split('?')[1]);
    expect([...q.keys()]).toEqual(['page', 'limit']);
  });

  it.each([
    [0, 1000],
    [1.5, 1000],
    [1, 0],
    [1, 1001],
    [1, 2.5],
  ])('refuses page %s with limit %s before any request', (page, limit) => {
    expect(() => sitesListQuery(page, limit)).toThrow(RangeError);
  });

  it('the page of a fixture request', () => {
    expect(sitesPageOf(new URLSearchParams('page=2&limit=1000'))).toBe(2);
    expect(sitesPageOf(new URLSearchParams(''))).toBe(1);
    expect(sitesPageOf(new URLSearchParams('page=x'))).toBe(1);
  });
});

describe('mapSite: every field of the reference', () => {
  it('maps the reference sample row', () => {
    expect(mapSite(row())).toEqual({
      externalId: '4127',
      name: 'Pune WTP',
      siteTypeId: '12',
      siteTypeName: 'Water Treatment Plant',
      latitude: 18.5204,
      longitude: 73.8567,
    });
  });

  it('nulls are absent, never a default (the Chakan Plant sample row)', () => {
    const site = mapSite(
      row({
        id: '4130',
        name: 'Chakan Plant',
        category_id: 7,
        category_name: 'Manufacturing Plant',
        latitude: null,
        longitude: null,
      }),
    );
    expect(site).toEqual({
      externalId: '4130',
      name: 'Chakan Plant',
      siteTypeId: '7',
      siteTypeName: 'Manufacturing Plant',
    });
    expect(site).not.toHaveProperty('latitude');
    const bare = mapSite({ id: '1270', category_id: null, category_name: null });
    expect(bare).toEqual({ externalId: '1270' });
  });

  it('unknown fields are ignored', () => {
    expect(mapSite(row({ state: 'Dubai', district: 'X', client: 'Y' }))).toEqual(mapSite(row()));
  });

  describe('id', () => {
    it('security review L2: an unsafe integer id is invalid, in List Sites and in the asset site_id', () => {
      for (const id of [1e21, 2 ** 53, 2 ** 53 + 2, Number.MAX_SAFE_INTEGER + 1]) {
        expect(mapSite(row({ id }))).toBeUndefined();
        expect(mapSiteId(id)).toBeUndefined();
        const asset = mapAsset({ id: 'a1', site_id: id, site_name: 'X' });
        expect(asset.siteExternalId).toBeUndefined();
        expect(asset.reportedSite.externalId).toBeNull();
      }
      expect(mapSite(row({ id: Number.MAX_SAFE_INTEGER }))?.externalId).toBe('9007199254740991');
      expect(mapSiteId(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
      expect(mapAsset({ id: 'a1', site_id: 1270 }).siteExternalId).toBe('1270');
    });

    it.each([
      ['4127', '4127'],
      ['  4127 ', '4127'],
      [4127, '4127'],
      [0, '0'],
      ['3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8d90', '3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8d90'],
      ['site_A-1', 'site_A-1'],
    ])('%j is the id %j', (id, want) => {
      expect(mapSite(row({ id }))?.externalId).toBe(want);
    });

    it.each([
      ['41 27/x'],
      [''],
      ['   '],
      ['a'.repeat(129)],
      ['12\u0000'],
      ['12‮'],
      [-1],
      [1.5],
      [null],
      [undefined],
      [{ id: 1 }],
      [true],
    ])('%j makes the row invalid', (id) => {
      expect(mapSite(row({ id }))).toBeUndefined();
    });

    it('a row that is not an object is invalid', () => {
      for (const v of [null, 1, 'x', [row()]]) expect(mapSite(v)).toBeUndefined();
    });

    it(`a row over ${SITE_MAX_BYTES} bytes is invalid`, () => {
      expect(mapSite(row({ extra: 'x'.repeat(SITE_MAX_BYTES) }))).toBeUndefined();
      expect(mapSite(row({ extra: 'x'.repeat(SITE_MAX_BYTES - 200) }))).toBeDefined();
    });
  });

  describe('name', () => {
    it('is cleaned and trimmed', () => {
      expect(mapSite(row({ name: '  Pune​ WTP‮ ' }))?.name).toBe('Pune WTP');
    });

    it('500 characters is kept; 501 is absent, never cut', () => {
      expect(mapSite(row({ name: 'n'.repeat(500) }))?.name).toHaveLength(500);
      const long = mapSite(row({ name: 'n'.repeat(501) }));
      expect(long).toBeDefined();
      expect(long).not.toHaveProperty('name');
    });

    it.each([[''], ['   '], [42], [null], [{ en: 'x' }]])('%j is absent', (name) => {
      expect(mapSite(row({ name }))).not.toHaveProperty('name');
    });
  });

  describe('site type', () => {
    it.each([
      [12, '12'],
      [0, '0'],
      ['WTP', 'WTP'],
      ['type_7-b', 'type_7-b'],
    ])('type id %j is %j', (v, want) => {
      expect(mapSiteTypeId(v)).toBe(want);
      expect(mapSite(row({ category_id: v }))?.siteTypeId).toBe(want);
    });

    it.each([
      [-1],
      [1.5],
      [''],
      ['a b'],
      ['x'.repeat(65)],
      [null],
      [true],
      [NaN],
      // Security review L2: unsafe integers are absent ("1e+21", or digits that lost precision).
      [1e21],
      [2 ** 53],
      [Number.MAX_VALUE],
      [Infinity],
    ])('type id %j is absent', (v) => {
      expect(mapSiteTypeId(v)).toBeUndefined();
      expect(mapSite(row({ category_id: v }))).not.toHaveProperty('siteTypeId');
    });

    it('type id 67 is a site type, passed through (never compared with the asset category lists)', () => {
      expect(mapSite(row({ category_id: 67 }))).toMatchObject({
        siteTypeId: '67',
        latitude: 18.5204,
        longitude: 73.8567,
      });
    });

    it('type name: up to 512 after cleaning; longer is absent', () => {
      expect(mapSite(row({ category_name: 't'.repeat(512) }))?.siteTypeName).toHaveLength(512);
      expect(mapSite(row({ category_name: 't'.repeat(513) }))).not.toHaveProperty('siteTypeName');
      expect(mapSite(row({ category_name: ' Plant\u0007 ' }))?.siteTypeName).toBe('Plant');
    });
  });

  describe('position', () => {
    it.each([
      [null, 73.8567],
      [18.5204, null],
      [18.5204, undefined],
      [0, 0],
      [91, 73],
      [18, 181],
      [-91, 0.5],
      ['18.5', '73.8'],
      [NaN, 73],
      [Infinity, 73],
    ])('%j, %j: both absent', (latitude, longitude) => {
      const site = mapSite(row({ latitude, longitude }));
      expect(site).toBeDefined();
      expect(site).not.toHaveProperty('latitude');
      expect(site).not.toHaveProperty('longitude');
    });

    it('one coordinate 0 is a real position', () => {
      expect(mapSite(row({ latitude: 0, longitude: 32.5 }))).toMatchObject({
        latitude: 0,
        longitude: 32.5,
      });
    });

    it('the range ends are allowed', () => {
      expect(mapSite(row({ latitude: -90, longitude: 180 }))).toMatchObject({
        latitude: -90,
        longitude: 180,
      });
    });
  });
});

describe('mapSitesPage', () => {
  it('maps the synthetic fixture pages: the default page is all valid; the invalid id is dropped and counted', () => {
    const invalid = mapSitesPage(fixture<RawSitesList>('sites-list-invalid-row.json').body);
    expect(invalid.rows).toBe(2);
    expect(invalid.invalidRows).toBe(1);
    expect(invalid.sites.map((s) => s.externalId)).toEqual(['4127']);
    const body = fixture<RawSitesList>('sites-list-page1.json').body;
    const page = mapSitesPage(body);
    expect(page.rows).toBe(4);
    expect(page.invalidRows).toBe(0);
    expect(page.sites.map((s) => s.externalId)).toEqual(['4133', '4130', '4127', '1270']);
    expect(page.pagination).toEqual({ total: 5, page: 1, limit: 1000, totalPages: 2 });
    // GHAFWOODS: nothing is known beyond its id and name.
    expect(page.sites.find((s) => s.externalId === '1270')).toEqual({
      externalId: '1270',
      name: 'GHAFWOODS',
    });
  });

  it('rows beyond the page size asked for are not trusted', () => {
    const body: RawSitesList = {
      data: [row({ id: '1' }), row({ id: '2' }), row({ id: '3' })],
      pagination: { total: 3, page: 1, limit: 2, total_pages: 2 },
    };
    const page = mapSitesPage(body, 2);
    expect(page.sites.map((s) => s.externalId)).toEqual(['1', '2']);
    expect(page.invalidRows).toBe(1);
  });

  it('a body without usable pagination or data', () => {
    expect(mapSitesPage(undefined)).toEqual({
      sites: [],
      invalidRows: 0,
      pagination: undefined,
      rows: 0,
    });
    const bad = mapSitesPage({
      data: 'x' as unknown as unknown[],
      pagination: { total: -1, page: 1, limit: 1000, total_pages: 1 },
    });
    expect(bad.pagination).toBeUndefined();
    expect(bad.rows).toBe(0);
  });
});
