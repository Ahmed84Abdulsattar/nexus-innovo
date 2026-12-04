import { describe, expect, it } from 'vitest';
import {
  MAX_NUMERIC_CHARS,
  MAX_TEXT_CHARS,
  NAMEPLATE_COLUMN_KEYS,
  NAMEPLATE_TEXT_MAX_CHARS,
  SITE_NAME_MAX_CHARS,
  hasUnsafeChars,
  mapAsset,
  mapAssetListPage,
  mapNameplateColumns,
  mapNameplateNumber,
  type RawAsset,
  type RawAssetList,
} from '../src/index.js';
import { fixture } from './helpers.js';

// Q67 (ADR 0014): the asset's own DATOMS site and the typed nameplate columns, exactly as reported.
const recorded = mapAssetListPage(fixture<RawAssetList>('assets-list-page1.json').body);
const legacy = mapAssetListPage(fixture<RawAssetList>('assets-list-legacy-22.json').body);
const byId = (id: string) => recorded.assets.find((a) => a.externalId === id)!;

const base = (over: Partial<RawAsset> = {}): RawAsset => ({ id: '1', name: 'A', ...over });

describe('reported site (site_id, site_name)', () => {
  it('fixture: 11 assets report site 1270 GHAFWOODS, the other 63 report none (null, never guessed)', () => {
    const withSite = recorded.assets.filter((a) => a.reportedSite.externalId !== null);
    expect(withSite).toHaveLength(11);
    for (const a of withSite)
      expect(a.reportedSite).toEqual({ externalId: '1270', name: 'GHAFWOODS' });
    for (const a of recorded.assets.filter((x) => x.reportedSite.externalId === null)) {
      expect(a.reportedSite).toEqual({ externalId: null, name: null });
    }
  });

  it('fixture without the fields at all (2026-10-12): always present, both null', () => {
    expect(legacy.assets).toHaveLength(22);
    for (const a of legacy.assets) expect(a.reportedSite).toEqual({ externalId: null, name: null });
  });

  it('present: id and name as sent (the id trimmed, the name cleaned of control characters)', () => {
    expect(
      mapAsset(base({ site_id: ' 1270 ', site_name: 'GHAF\u0000WOODS‮ ' })).reportedSite,
    ).toEqual({
      externalId: '1270',
      name: 'GHAFWOODS',
    });
    expect(mapAsset(base({ site_id: 1270, site_name: 'X' })).reportedSite).toEqual({
      externalId: '1270',
      name: 'X',
    });
  });

  it('absent or null: both null, so the stored site is cleared', () => {
    expect(mapAsset(base()).reportedSite).toEqual({ externalId: null, name: null });
    expect(mapAsset(base({ site_id: null, site_name: null })).reportedSite).toEqual({
      externalId: null,
      name: null,
    });
  });

  it('each part on its own: a name without an id is kept, an id without a name is kept', () => {
    expect(mapAsset(base({ site_name: 'Only name' })).reportedSite).toEqual({
      externalId: null,
      name: 'Only name',
    });
    expect(mapAsset(base({ site_id: '7' })).reportedSite).toEqual({ externalId: '7', name: null });
  });

  it('non-string or unusable values are null, never cleaned into an id or cut', () => {
    expect(
      mapAsset(base({ site_id: '12 70', site_name: 42 as unknown as string })).reportedSite,
    ).toEqual({
      externalId: null,
      name: null,
    });
    expect(mapAsset(base({ site_id: 1.5, site_name: '   ' })).reportedSite).toEqual({
      externalId: null,
      name: null,
    });
    expect(mapAsset(base({ site_id: 'x'.repeat(129) })).reportedSite.externalId).toBeNull();
  });

  it('an overlong site name (over 500, the API text limit) is null, never cut; exactly 500 is kept (I1)', () => {
    expect(SITE_NAME_MAX_CHARS).toBe(500);
    expect(
      mapAsset(base({ site_name: 's'.repeat(SITE_NAME_MAX_CHARS + 1) })).reportedSite.name,
    ).toBeNull();
    expect(
      mapAsset(base({ site_name: 's'.repeat(SITE_NAME_MAX_CHARS) })).reportedSite.name,
    ).toHaveLength(SITE_NAME_MAX_CHARS);
    expect(
      mapAsset(base({ site_id: '1270', site_name: 's'.repeat(SITE_NAME_MAX_CHARS + 1) }))
        .sourceSite,
    ).toEqual({ externalId: '1270', name: null });
  });

  it('a row whose site fields have the wrong type still validates (the row is kept, the site is null)', () => {
    const page = mapAssetListPage({
      data: [{ id: '9', name: 'N', site_id: { a: 1 }, site_name: ['x'] } as unknown as RawAsset],
      pagination: { total: 1, page: 1, limit: 1000, total_pages: 1 },
    });
    expect(page.invalidRows).toBe(0);
    expect(page.assets[0]!.reportedSite).toEqual({ externalId: null, name: null });
  });
});

describe('typed nameplate columns from asset_info', () => {
  it('maps make, model, sl_no, kva and capacity, one key per column', () => {
    expect(NAMEPLATE_COLUMN_KEYS).toEqual({
      make: 'make',
      model: 'model',
      serialNo: 'sl_no',
      ratedKva: 'kva',
      capacity: 'capacity',
    });
  });

  it('fixture DG Set: as reported, a reported 0 capacity stays 0', () => {
    expect(byId('42485').nameplateColumns).toEqual({
      make: 'cummins',
      model: null,
      serialNo: null,
      ratedKva: '650',
      capacity: '20000',
    });
    expect(byId('43510').nameplateColumns).toEqual({
      make: null,
      model: null,
      serialNo: 'SGCC3020',
      ratedKva: '1000',
      capacity: '0',
    });
  });

  it('fixture: only the keys a category carries fill a column; nothing is borrowed from other keys', () => {
    // Solar Inverter: capacity null, system_capacity_kwp 400 is NOT the capacity; sl_no "ABCD".
    expect(byId('43514').nameplateColumns).toEqual({
      make: null,
      model: null,
      serialNo: 'ABCD',
      ratedKva: null,
      capacity: null,
    });
    // Fuel Tank: capacity 20000, no kva key.
    expect(byId('43644').nameplateColumns).toMatchObject({ ratedKva: null, capacity: '20000' });
    // AC Sub-Meter: max_current is not a typed column.
    expect(byId('42425').nameplateColumns).toEqual({
      make: null,
      model: null,
      serialNo: null,
      ratedKva: null,
      capacity: null,
    });
  });

  it('fixture totals: 8 DG Sets have a rated kVA; every other asset has none', () => {
    const rated = recorded.assets.filter((a) => a.nameplateColumns?.ratedKva != null);
    expect(rated).toHaveLength(8);
    expect(new Set(rated.map((a) => a.sourceTypeName))).toEqual(new Set(['DG Set']));
    expect(legacy.assets.filter((a) => a.nameplateColumns?.ratedKva != null)).toHaveLength(8);
  });

  it('absent asset_info: the columns are absent too (stored values are kept, like the nameplate)', () => {
    expect(mapAsset(base()).nameplateColumns).toBeUndefined();
    expect(mapAsset(base({ asset_info: null })).nameplateColumns).toBeUndefined();
  });

  it('absent keys in a present asset_info are null', () => {
    expect(mapAsset(base({ asset_info: {} })).nameplateColumns).toEqual({
      make: null,
      model: null,
      serialNo: null,
      ratedKva: null,
      capacity: null,
    });
  });

  it('non-string text is null (the whole asset_info still keeps it)', () => {
    const a = mapAsset(base({ asset_info: { make: 12, model: true, sl_no: { x: 1 } } }));
    expect(a.nameplateColumns).toMatchObject({ make: null, model: null, serialNo: null });
    expect(a.nameplate).toEqual({ make: 12, model: true, sl_no: { x: 1 } });
  });

  it('text is cleaned of control characters and trimmed; overlong text is null, never cut', () => {
    expect(
      mapNameplateColumns({
        make: ' cum\u0000mins ',
        sl_no: 's'.repeat(NAMEPLATE_TEXT_MAX_CHARS + 1),
      }),
    ).toMatchObject({
      make: 'cummins',
      serialNo: null,
    });
    expect(mapNameplateColumns({ model: 'm'.repeat(NAMEPLATE_TEXT_MAX_CHARS) }).model).toHaveLength(
      NAMEPLATE_TEXT_MAX_CHARS,
    );
  });

  it('only own keys are read (no prototype lookups)', () => {
    const info = Object.create({ make: 'inherited' }) as Record<string, unknown>;
    expect(mapNameplateColumns(info).make).toBeNull();
  });
});

describe('nameplate numbers (kva, capacity)', () => {
  it('finite numbers: their text, 0 included', () => {
    expect(mapNameplateNumber(650)).toBe('650');
    expect(mapNameplateNumber(0)).toBe('0');
    expect(mapNameplateNumber(12.5)).toBe('12.5');
    expect(mapNameplateNumber(-3)).toBe('-3');
  });

  it('strictly numeric strings: kept as sent', () => {
    expect(mapNameplateNumber('650')).toBe('650');
    expect(mapNameplateNumber('650.50')).toBe('650.50');
    expect(mapNameplateNumber('-1')).toBe('-1');
    expect(mapNameplateNumber('0')).toBe('0');
  });

  it('anything else is null, never 0', () => {
    for (const v of [
      null,
      undefined,
      '',
      ' 650',
      '650 ',
      '650 kVA',
      'n/a',
      '1e3',
      '0x10',
      '1,000',
      '.5',
      '5.',
      '+5',
      'NaN',
      'Infinity',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      true,
      false,
      {},
      [650],
    ]) {
      expect(mapNameplateNumber(v)).toBeNull();
    }
  });

  it('an overlong numeric string is null, never cut', () => {
    expect(mapNameplateNumber('9'.repeat(MAX_NUMERIC_CHARS))).toHaveLength(MAX_NUMERIC_CHARS);
    expect(mapNameplateNumber('9'.repeat(MAX_NUMERIC_CHARS + 1))).toBeNull();
  });

  it('used for both kva and capacity', () => {
    expect(mapNameplateColumns({ kva: '650', capacity: 'big' })).toMatchObject({
      ratedKva: '650',
      capacity: null,
    });
    expect(mapNameplateColumns({ kva: 'x', capacity: 20000 })).toMatchObject({
      ratedKva: null,
      capacity: '20000',
    });
  });
});

describe('nameplate numbers: exponent texts are null (L3)', () => {
  it('1e21 and 1e-7 print with an exponent, so they are null (they stay in asset_info)', () => {
    expect(String(1e21)).toBe('1e+21');
    expect(mapNameplateNumber(1e21)).toBeNull();
    expect(mapNameplateNumber(1e-7)).toBeNull();
    expect(mapNameplateColumns({ kva: 1e21, capacity: 1e-7 })).toMatchObject({
      ratedKva: null,
      capacity: null,
    });
  });

  it('-0 is "0"; large and small values without an exponent are kept', () => {
    expect(mapNameplateNumber(-0)).toBe('0');
    expect(mapNameplateNumber(1e20)).toBe('100000000000000000000');
    expect(mapNameplateNumber(0.000001)).toBe('0.000001');
  });
});

describe('unsafe characters (L2): removed from free text, refused in ids', () => {
  const cases: [string, string][] = [
    ['C0 control U+0001', ''],
    ['DEL U+007F', ''],
    ['C1 control U+0080', ''],
    ['C1 control U+0085 (next line)', ''],
    ['C1 control U+009F', ''],
    ['Arabic letter mark U+061C', '؜'],
    ['zero-width space U+200B', '​'],
    ['zero-width joiner U+200D', '‍'],
    ['left-to-right mark U+200E', '‎'],
    ['right-to-left mark U+200F', '‏'],
    ['line separator U+2028', ' '],
    ['paragraph separator U+2029', ' '],
    ['bidi override U+202E', '‮'],
    ['bidi isolate U+2066', '⁦'],
    ['zero-width no-break space U+FEFF', '﻿'],
    // Security follow-up (Q55): more invisible and format characters.
    ['soft hyphen U+00AD', String.fromCharCode(0xad)],
    ['Mongolian vowel separator U+180E', String.fromCharCode(0x180e)],
    ['word joiner U+2060', String.fromCharCode(0x2060)],
    ['invisible plus U+2064', String.fromCharCode(0x2064)],
    ['inhibit symmetric swapping U+206A', String.fromCharCode(0x206a)],
    ['nominal digit shapes U+206F', String.fromCharCode(0x206f)],
    ['interlinear annotation anchor U+FFF9', String.fromCharCode(0xfff9)],
    ['interlinear annotation terminator U+FFFB', String.fromCharCode(0xfffb)],
    ['tag space U+E0020', String.fromCodePoint(0xe0020)],
    ['tag latin small a U+E0061', String.fromCodePoint(0xe0061)],
    ['cancel tag U+E007F', String.fromCodePoint(0xe007f)],
    ['language tag U+E0001', String.fromCodePoint(0xe0001)],
    // Q71 security review L4.
    ['combining grapheme joiner U+034F', String.fromCharCode(0x34f)],
    ['Hangul choseong filler U+115F', String.fromCharCode(0x115f)],
    ['Hangul jungseong filler U+1160', String.fromCharCode(0x1160)],
    ['Hangul filler U+3164', String.fromCharCode(0x3164)],
    ['halfwidth Hangul filler U+FFA0', String.fromCharCode(0xffa0)],
    ['Khmer vowel inherent AQ U+17B4', String.fromCharCode(0x17b4)],
    ['Khmer vowel inherent AA U+17B5', String.fromCharCode(0x17b5)],
    ['Mongolian free variation selector U+180B', String.fromCharCode(0x180b)],
    ['Mongolian free variation selector U+180D', String.fromCharCode(0x180d)],
    ['Mongolian free variation selector U+180F', String.fromCharCode(0x180f)],
    ['variation selector U+FE00', String.fromCharCode(0xfe00)],
    ['variation selector U+FE0F', String.fromCharCode(0xfe0f)],
    ['variation selector U+E0100', String.fromCodePoint(0xe0100)],
    ['variation selector U+E01EF', String.fromCodePoint(0xe01ef)],
    ['musical symbol begin beam U+1D173', String.fromCodePoint(0x1d173)],
    ['musical symbol end phrase U+1D17A', String.fromCodePoint(0x1d17a)],
  ];

  it.each(cases)('%s is stripped from a site name and a nameplate text', (_label, ch) => {
    expect(hasUnsafeChars(`A${ch}B`)).toBe(true);
    const a = mapAsset(base({ site_name: `GHAF${ch}WOODS`, asset_info: { make: `cum${ch}mins` } }));
    expect(a.reportedSite.name).toBe('GHAFWOODS');
    expect(a.nameplateColumns?.make).toBe('cummins');
    expect(a.nameplate).toEqual({ make: 'cummins' });
  });

  it.each(cases)('%s in an asset id rejects the row', (_label, ch) => {
    const page = mapAssetListPage({
      data: [{ id: `4${ch}2`, name: 'N' } as RawAsset],
      pagination: { total: 1, page: 1, limit: 1000, total_pages: 1 },
    });
    expect(page.invalidRows).toBe(1);
  });

  it('ordinary text is untouched: Arabic letters, accents, U+00A0 and U+2010', () => {
    for (const t of ['مشروع', 'Café', 'A B', 'A‐B']) expect(hasUnsafeChars(t)).toBe(false);
  });
});

describe('unsafe characters, security follow-up of Q55: neighbours and tag sequences', () => {
  it('keeps the neighbours of the new ranges and other astral characters (an emoji, U+E1000)', () => {
    for (const cp of [
      0xac, 0xae, 0x34e, 0x350, 0x115e, 0x1161, 0x17b3, 0x17b6, 0x180a, 0x1810, 0x205f, 0x2070,
      0x3163, 0x3165, 0xfdff, 0xfe10, 0xff9f, 0xffa1, 0xffef, 0xfffc,
    ]) {
      expect(hasUnsafeChars(`A${String.fromCharCode(cp)}B`), cp.toString(16)).toBe(false);
    }
    for (const cp of [
      0x1f600, 0xdffff, 0xe1000, 0x1d172, 0x1d17b, 0x1bc9f, 0x1bca4, 0x1342f, 0x13440,
    ]) {
      expect(hasUnsafeChars(`A${String.fromCodePoint(cp)}B`), cp.toString(16)).toBe(false);
    }
  });

  it('second review round (L-e): the whole U+2060-U+206F and U+E0000-U+E0FFF blocks and the new controls', () => {
    for (const cp of [0x2060, 0x2065, 0x206f, 0xfff0, 0xfff8, 0xfffb]) {
      expect(hasUnsafeChars(`A${String.fromCharCode(cp)}B`), cp.toString(16)).toBe(true);
    }
    for (const cp of [
      0xe0000, 0xe0080, 0xe00ff, 0xe01f0, 0xe0fff, 0x1bca0, 0x1bca3, 0x13430, 0x1343f,
    ]) {
      const ch = String.fromCodePoint(cp);
      expect(hasUnsafeChars(`A${ch}B`), cp.toString(16)).toBe(true);
      expect(mapAsset({ id: '1', name: `A${ch}B` } as RawAsset).name, cp.toString(16)).toBe('AB');
    }
  });

  it('L3: two lone surrogate halves around a removed character never become a new character', () => {
    const tag = String.fromCodePoint(0xe0041); // 󠁁
    for (const middle of [tag, '​']) {
      const raw = `A\uDB40${middle}\uDC41B`;
      const a = mapAsset({ id: '1', name: raw } as RawAsset);
      expect(a.name, JSON.stringify(raw)).toBe('A��B');
      expect(a.name).not.toContain(tag);
      expect(hasUnsafeChars(raw)).toBe(true);
    }
  });

  it('removes a whole tag sequence and leaves no lone surrogate behind', () => {
    const tags = [...'gbsct'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    const flag = `${String.fromCodePoint(0x1f3f4)}${tags}${String.fromCodePoint(0xe007f)}`;
    const a = mapAsset({ id: '1', name: `A${flag}B` } as RawAsset);
    expect(a.name).toBe(`A${String.fromCodePoint(0x1f3f4)}B`);
  });
});

describe('nameplate text limit (QA L-1): never cut by the API', () => {
  it('is 500, the API text limit, the same as the site name', () => {
    expect(NAMEPLATE_TEXT_MAX_CHARS).toBe(500);
    expect(NAMEPLATE_TEXT_MAX_CHARS).toBe(SITE_NAME_MAX_CHARS);
    expect(NAMEPLATE_TEXT_MAX_CHARS).toBeLessThan(MAX_TEXT_CHARS);
  });

  it.each([
    ['make', 'make'],
    ['model', 'model'],
    ['sl_no', 'serialNo'],
  ] as const)('%s: exactly 500 is kept; 501 and 512 are null, never cut', (key, column) => {
    expect(mapNameplateColumns({ [key]: 'x'.repeat(500) })[column]).toHaveLength(500);
    expect(mapNameplateColumns({ [key]: 'x'.repeat(501) })[column]).toBeNull();
    expect(mapNameplateColumns({ [key]: 'x'.repeat(512) })[column]).toBeNull();
  });

  it('the whole value stays in asset_info', () => {
    const a = mapAsset(base({ asset_info: { make: 'x'.repeat(501) } }));
    expect(a.nameplateColumns?.make).toBeNull();
    expect(a.nameplate).toEqual({ make: 'x'.repeat(501) });
  });
});
