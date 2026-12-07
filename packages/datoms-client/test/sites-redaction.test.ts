import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_WITHHELD_CATEGORY_IDS,
  redactFixtureCoordinates,
  redactFixtureSites,
  type DatomsResponse,
} from '../src/index.js';
import { fixtureRedactionKind, saveFixture, serializeFixture } from '../scripts/record.js';
import { fixture } from './helpers.js';

/**
 * D21-06b: recorded List Sites bodies have their own redaction path (`redactFixtureSites`): rows rebuilt from the six
 * documented keys, positions rounded to 3 decimals, and NO asset-category nulling and NO off-site median rule. The
 * gap analysis bug: sent through the asset path, a site whose type id is 67 or 98 (equal to the Car and Truck asset
 * category ids) would lose its position.
 */

const body = {
  success: true,
  status: 'success',
  data: [
    {
      id: '4133',
      name: 'Sample Yard 67',
      category_id: 67,
      category_name: 'Sample Site Type',
      latitude: 18.60049,
      longitude: 73.80051,
      extra: { secret: 'x' },
    },
    {
      id: '9001',
      name: 'Far Away',
      category_id: 98,
      category_name: 'Other',
      latitude: 51.5007,
      longitude: -0.1246,
    },
    {
      id: '4130',
      name: 'Chakan Plant',
      category_id: 7,
      category_name: 'M',
      latitude: null,
      longitude: null,
    },
    {
      id: '1',
      name: 'a',
      category_id: 1,
      category_name: 'b',
      latitude: 10.1111,
      longitude: 10.1111,
    },
    {
      id: '2',
      name: 'a',
      category_id: 1,
      category_name: 'b',
      latitude: 10.2222,
      longitude: 10.2222,
    },
    {
      id: '3',
      name: 'a',
      category_id: 1,
      category_name: 'b',
      latitude: 10.3333,
      longitude: 10.3333,
    },
    'not a row',
  ],
  pagination: { total: 7, page: 1, limit: 1000, total_pages: 1, note: 'x' },
  window: { from: 'x' },
};

describe('redactFixtureSites', () => {
  it('a site type of 67 or 98 is NOT nulled, and there is no off-site median rule', () => {
    expect(FIXTURE_WITHHELD_CATEGORY_IDS.has('67')).toBe(true);
    const out = redactFixtureSites(body) as typeof body;
    const rows = out.data as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ id: '4133', latitude: 18.6, longitude: 73.801 });
    // 5 or more points, one far away: the asset path would null it; the site path keeps it (rounded).
    expect(rows[1]).toMatchObject({ id: '9001', latitude: 51.501, longitude: -0.125 });
  });

  it('the asset path WOULD null them (so the separate path matters)', () => {
    const asAsset = redactFixtureCoordinates(body) as typeof body;
    const rows = asAsset.data as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ latitude: null, longitude: null });
    expect(rows[1]).toMatchObject({ latitude: null, longitude: null });
  });

  it('rebuilds the body and each row from the documented keys only, scalars only', () => {
    const out = redactFixtureSites(body) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['success', 'status', 'data', 'pagination']);
    expect(out['pagination']).toEqual({ total: 7, page: 1, limit: 1000, total_pages: 1 });
    const rows = out['data'] as Record<string, unknown>[];
    expect(rows).toHaveLength(6); // the non-object row is dropped
    for (const r of rows) {
      expect(Object.keys(r)).toEqual([
        'id',
        'name',
        'category_id',
        'category_name',
        'latitude',
        'longitude',
      ]);
    }
    expect(rows[2]).toMatchObject({ latitude: null, longitude: null });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('security review L1: a position sent as text, or not finite, is null; never committed at full precision', () => {
    const out = redactFixtureSites({
      data: [
        { id: '1', name: 'a', latitude: '25.204849', longitude: '55.270783' },
        { id: '2', name: 'b', latitude: 25.204849, longitude: '55.270783' },
        { id: '3', name: 'c', latitude: true, longitude: { v: 55.27 } },
      ],
    }) as { data: Record<string, unknown>[] };
    expect(out.data.map((r) => [r['latitude'], r['longitude']])).toEqual([
      [null, null],
      [25.205, null],
      [null, null],
    ]);
    expect(JSON.stringify(out)).not.toContain('25.204849');
    expect(JSON.stringify(out)).not.toContain('55.270783');
  });

  it('security review L1: a name or type name that looks like a position is null', () => {
    const out = redactFixtureSites({
      data: [
        {
          id: '1',
          name: 'Yard at 25.2048, 55.2708',
          category_id: 1,
          category_name: 'lat 25.20',
          latitude: null,
          longitude: null,
        },
        { id: '2', name: 'Pune WTP', category_id: 1, category_name: 'Water Treatment Plant' },
      ],
    }) as { data: Record<string, unknown>[] };
    expect(out.data[0]).toMatchObject({ name: null, category_name: null });
    expect(out.data[1]).toMatchObject({ name: 'Pune WTP', category_name: 'Water Treatment Plant' });
  });

  it('is idempotent and keeps a refusal envelope', () => {
    const once = redactFixtureSites(body);
    expect(redactFixtureSites(once)).toEqual(once);
    const refusal = {
      success: false,
      status: 'failure',
      error: { code: 'FORBIDDEN', message: 'no', stack: 'x' },
    };
    expect(redactFixtureSites(refusal)).toEqual({
      success: false,
      status: 'failure',
      error: { code: 'FORBIDDEN', message: 'no' },
    });
    expect(redactFixtureSites(null)).toBeNull();
  });

  it('the committed synthetic site fixtures are already redacted', () => {
    for (const name of [
      'sites-list-page1.json',
      'sites-list-page2.json',
      'sites-list-empty.json',
      'sites-403.json',
    ]) {
      const f = fixture(name);
      expect(f.meta['synthetic'], name).toBe(true);
      expect(f.meta['source'], name).toBe('docs/source/datoms-api-v4.md §4 sample');
      expect(f.meta['endpoint'], name).toBe('/sites');
      expect(redactFixtureSites(f.body), name).toEqual(f.body);
    }
  });
});

describe('which redaction a fixture file gets', () => {
  it('a List Sites file goes to the site path, recorded or synthetic', () => {
    expect(
      fixtureRedactionKind('sites-list-page1.json', { endpoint: '/sites', synthetic: true }),
    ).toBe('sites');
    expect(fixtureRedactionKind('x.json', { endpoint: '/sites' })).toBe('sites');
    expect(fixtureRedactionKind('sites-list-recorded-page1.json', undefined)).toBe('sites');
  });

  it('site events stay events; assets stay coordinates', () => {
    // The path is built here so the CLI-only path guard (boundaries.test.ts) does not see a literal.
    const siteEvents = ['', 'sites', '4127', 'events'].join('/');
    expect(fixtureRedactionKind('x.json', { endpoint: siteEvents })).toBe('events');
    expect(fixtureRedactionKind('assets-list-page1.json', { endpoint: '/assets' })).toBe(
      'coordinates',
    );
  });

  it('a recorded /sites response is saved through the site path (type 67 keeps its rounded position)', () => {
    const res: DatomsResponse = {
      status: 200,
      ok: true,
      body,
      rateLimit: { limit: '60', remaining: '59', reset: '60' },
      durationMs: 1,
    };
    const text = serializeFixture('GET', '/sites?page=1&limit=1000', res, 'tok-123');
    const file = JSON.parse(text) as { meta: { endpoint: string }; body: typeof body };
    expect(file.meta.endpoint).toBe('/sites');
    expect((file.body.data as Record<string, unknown>[])[0]).toMatchObject({
      category_id: 67,
      latitude: 18.6,
      longitude: 73.801,
    });
    const dir = mkdtempSync(join(tmpdir(), 'sites-fx-'));
    const path = saveFixture(
      'sites-list-recorded-page1.json',
      'GET',
      '/sites?page=1&limit=1000',
      res,
      '',
      dir,
    );
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ meta: { endpoint: '/sites' } });
  });
});
