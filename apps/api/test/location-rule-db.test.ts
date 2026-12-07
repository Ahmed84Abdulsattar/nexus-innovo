import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { isLocationKey, isLocationShown } from '@nexus/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LiveSettings } from '../src/modules/project-summary/live-settings.js';
import {
  locationKeySql,
  locationShownSql,
} from '../src/modules/project-summary/project-summary.repository.js';
import { locationShown } from '../src/modules/trends/history-reader.js';

/**
 * The location rule (Q55; Q71 answered by Ahmed on 2026-12-01: "Hide until reviewed") exists once in TypeScript,
 * `isLocationShown` in @nexus/shared (used by the worker and by `locationShown`, the history reads), and once in
 * SQL, `locationShownSql` (the live screens and the device card). This truth table runs every case through all of
 * them, so they cannot drift. A position is shown only for a category id that is in the reviewed list and not in
 * the withheld list; everything else (null id, unknown id, unreadable list, case variant) is hidden.
 *
 * The same is done for the position-key matcher: `isLocationKey` (shared) and `locationKeySql`.
 *
 * In CI these tests must FAIL, not skip, when the test database is missing (security review L8).
 */
const IN_CI = process.env['CI'] === 'true' || process.env['GITHUB_ACTIONS'] === 'true';

const REVIEWED = ['18', 'ab', '67', 'Cd'];
const WITHHELD = ['67', '98', 'cd'];
type Case = [
  label: string,
  reviewed: string[] | null,
  withheld: string[] | null,
  typeId: string | null,
  shown: boolean,
];
const CASES: Case[] = [
  // Unreadable settings (null): fail closed, whatever the id.
  ['both lists unreadable', null, null, '18', false],
  ['reviewed list unreadable, nothing withheld', null, [], '18', false],
  ['reviewed list unreadable, a list withheld', null, WITHHELD, '18', false],
  ['withheld list unreadable, nothing reviewed', [], null, '18', false],
  ['withheld list unreadable, a reviewed id', REVIEWED, null, '18', false],
  // Empty lists.
  ['nothing reviewed, nothing withheld', [], [], '18', false],
  ['nothing reviewed, nothing withheld, no category', [], [], null, false],
  ['nothing reviewed, a list withheld', [], WITHHELD, '18', false],
  ['reviewed, nothing withheld', REVIEWED, [], '18', true],
  ['reviewed list, nothing withheld, no category (Q71)', REVIEWED, [], null, false],
  ['reviewed list, nothing withheld, an unknown id (Q71)', REVIEWED, [], '999', false],
  [
    'reviewed list, nothing withheld, a once-withheld id that is reviewed',
    REVIEWED,
    [],
    '67',
    true,
  ],
  // Both lists.
  ['both lists, no category', REVIEWED, WITHHELD, null, false],
  ['both lists, an unknown id', REVIEWED, WITHHELD, '999', false],
  ['both lists, a reviewed id', REVIEWED, WITHHELD, '18', true],
  ['both lists, another reviewed id', REVIEWED, WITHHELD, 'ab', true],
  ['both lists, a withheld id that is not reviewed', REVIEWED, WITHHELD, '98', false],
  ['both lists, an id that is reviewed AND withheld', REVIEWED, WITHHELD, '67', false],
  // Ids match exactly: a case variant is another id.
  ['both lists, a case variant of a reviewed id', REVIEWED, WITHHELD, 'AB', false],
  ['both lists, a reviewed id whose case variant is withheld', REVIEWED, WITHHELD, 'Cd', true],
  ['both lists, a withheld id whose case variant is reviewed', REVIEWED, WITHHELD, 'cd', false],
  ['both lists, a reviewed id with a space', REVIEWED, WITHHELD, ' 18', false],
];

const KEYS: string[] = [
  'lat',
  ' LAT ',
  'Latitude',
  'LONG',
  'lng',
  'lon',
  'gps_lat',
  'GPS_Speed',
  'gps_',
  'location',
  'Position',
  'COORDINATES',
  'geometry',
  `la${String.fromCharCode(0x200b)}t`, // zero-width space
  `lat${String.fromCharCode(0xad)}`, // soft hyphen
  `la${String.fromCharCode(0x2060)}t`, // word joiner
  `lat${String.fromCodePoint(0xe0041)}`, // a tag character
  'ＬＡＴ', // full-width LAT
  'la-t',
  'l.a.t',
  // Q71 security review L1 and L2: any non-ASCII character makes a position key, in both.
  `LAT${String.fromCharCode(0x130)}TUDE`, // Turkish capital I with dot above
  `lat${String.fromCharCode(0x131)}`, // Turkish dotless i
  'I', // an ASCII I is only mapped to i
  `${String.fromCodePoint(0x1d543)}${String.fromCodePoint(0x1d538)}${String.fromCodePoint(0x1d54b)}`, // outlined LAT
  `rpm${String.fromCharCode(0xe9)}`,
  // Q71 security review M1: tokens.
  'gps',
  'gnss_lat',
  'location_lat',
  'vehicle_lat',
  'lat_deg',
  'latlng',
  'lat_lng',
  'latlong',
  'lat_long',
  'latlon',
  'geo',
  'geolocation',
  'geo_location',
  'coords',
  'coord',
  'pos',
  'POS_X',
  '2lon',
  'g_ps_lat',
  'gnssfix',
  'gpslat',
  'lat2',
  'LAT/LNG',
  // D21-03d security review M1: place and height words.
  'geofence',
  'Geofence_ID',
  'fence',
  'virtual_fence',
  'address',
  'site_address',
  'altitude',
  'gpsAltitude',
  // Not position keys.
  'rpm',
  'latency',
  'platform',
  'longevity',
  'calculated_energy',
  'calculated_idle_hour',
  'geometric_mean',
  'mlat',
  'mc_st',
  '',
];

/**
 * Second review round (M-1, L-a, L-d): keys whose answer is fixed, checked against both the TypeScript rule and SQL.
 * Decided (L-a): `locations` and `positions` match. They name lists of positions, which are positions all the same,
 * and over-matching only hides values of categories that are not reviewed.
 */
const MUST_MATCH: string[] = [
  // Over 256 characters: a position key, unchecked (final review Low-1).
  'r'.repeat(300),
  // Separators and camelCase split words before anything is stripped (M-1).
  'vehicleLat',
  'lat-deg',
  'pos-x',
  'Vehicle Latitude',
  'device.position',
  'geo.lat',
  // Whole-key-only matches: no single part is a token.
  'la_t',
  'g_eo',
  'co_ords',
  // Slow-path prefix matches.
  'GPSLat',
  'GNSS-Fix',
  // Only separators around a token.
  '__lat__',
  // The second-round words.
  'coordinate',
  'loc',
  'locations',
  'positions',
  'lats',
  'lngs',
  'geom',
  'geohash',
  'geojson',
  'easting',
  'northing',
  'utm',
  'mgrs',
  'wkt',
  'siteUTMEasting',
  // Q75 (Ahmed 2026-12-04): the long words match inside run-together keys (the same rows as
  // packages/shared/test/location-keys.test.ts). Fast path (lower-case) and slow path (capitals, separators).
  'vehiclelatitude',
  'vehicleLATitude',
  'gpslongitudedeg',
  'sitelongitude',
  'devicegeolocation',
  'DeviceGeoLocation',
  'coordinatex',
  'xcoordinates',
  'cellgeohash',
  'shapegeojson',
  'gridnorthing',
  'utmnorthing2',
  'lat_itude',
  'Vehicle-LATITUDE-2',
  // Security review L4: misspellings, Spanish forms and the other long words.
  'vehiclelatitud',
  'sitelongitud',
  'mylattitude',
  'devicelongtitude',
  'maxaltitude',
  'sitegeofenceid',
  'shapegeometry',
  'utmeasting2',
  'Vehicle-Lattitud',
];
const MUST_NOT_MATCH: string[] = [
  'LATency',
  'ABCDe',
  // Slow-path negatives.
  'Latency',
  'PLATFORM',
  'MLAT',
  // Only separators or digits.
  '_',
  '123',
  // Exactly 256 characters is still checked.
  'r'.repeat(256),
  // Q75: `location`, `position` and the short tokens stay whole-word only.
  'devicelocation',
  'allocation',
  'allocation_pct',
  'Allocation-Pct',
  'composition',
  'devicepositionx',
  'geostationary',
  'northbound',
  'coordinat',
  'geometric_mean',
  'heating',
  'longevity',
  'altitud',
];
KEYS.push(...MUST_MATCH, ...MUST_NOT_MATCH);

/** A non-C collation that maps I and i differently from ASCII (the first one the server has). */
const TURKISH_COLLATIONS = ['tr-TR-x-icu', 'tr-x-icu', 'tr_TR', 'tr-TR'];

describe('isLocationShown, through locationShown (TypeScript)', () => {
  it.each(CASES)('%s', (_label, reviewed, withheld, typeId, shown) => {
    expect(isLocationShown(reviewed, withheld, typeId)).toBe(shown);
    const settings = { reviewedCategoryIds: reviewed, withheldCategoryIds: withheld };
    expect(locationShown(settings, typeId)).toBe(shown);
  });
});

describe('the database tests run in CI', () => {
  it('has a test database in CI (fails instead of skipping)', () => {
    if (IN_CI) expect(testDatabaseAdminUrl, 'TEST_DATABASE_ADMIN_URL in CI').toBeDefined();
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined && !IN_CI)(
  'the SQL copies agree with the TypeScript rules on every case (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let db: Database;

    beforeAll(async () => {
      // In CI without a database this throws, so the suite fails instead of skipping.
      testDb = await createTestDatabase();
      db = createDatabase({ url: testDb.adminUrl, applicationName: 'test', poolMax: 1 });
    }, 120_000);
    afterAll(async () => {
      await db?.destroy();
      await testDb?.drop();
    });

    it.each(CASES)('locationShownSql: %s', async (_label, reviewed, withheld, typeId, shown) => {
      const settings = {
        reviewedCategoryIds: reviewed,
        withheldCategoryIds: withheld,
      } as LiveSettings;
      const { rows } = await sql<{ shown: boolean }>`
        SELECT ${locationShownSql(settings, sql`${typeId}::text`)} AS shown`.execute(db);
      expect(rows[0]?.shown).toBe(shown);
      expect(rows[0]?.shown).toBe(isLocationShown(reviewed, withheld, typeId));
    });

    it.each(KEYS.map((k) => [JSON.stringify(k), k]))('locationKeySql: %s', async (_label, key) => {
      const { rows } = await sql<{ hit: boolean }>`
          SELECT ${locationKeySql(sql`${key}::text`)} AS hit`.execute(db);
      expect(rows[0]?.hit).toBe(isLocationKey(key));
    });

    it.each([
      ...MUST_MATCH.map((k) => [JSON.stringify(k), k, true] as const),
      ...MUST_NOT_MATCH.map((k) => [JSON.stringify(k), k, false] as const),
    ])('fixed answer (second round): %s', async (_label, key, hit) => {
      expect(isLocationKey(key)).toBe(hit);
      const { rows } = await sql<{ hit: boolean }>`
          SELECT ${locationKeySql(sql`${key}::text`)} AS hit`.execute(db);
      expect(rows[0]?.hit).toBe(hit);
    });

    it('final review Low-1: a 40,000-character run of capitals returns fast, and so does the word split itself', async () => {
      const capitals = 'A'.repeat(40_000);
      const started = performance.now();
      const { rows } = await sql<{ hit: boolean }>`
          SELECT ${locationKeySql(sql`${capitals}::text`)} AS hit`.execute(db);
      expect(rows[0]?.hit).toBe(true);
      // Under the length limit the slow branch runs the linear camelCase split on a run of capitals.
      const run = `x${'A'.repeat(250)}b`;
      const { rows: short } = await sql<{ hit: boolean }>`
          SELECT ${locationKeySql(sql`${run}::text`)} AS hit`.execute(db);
      expect(short[0]?.hit).toBe(isLocationKey(run));
      expect(performance.now() - started).toBeLessThan(2_000);
    });

    it('ignores the collation of its input: a Turkish collation gives the same answers (L-d, L1)', async () => {
      const { rows: found } = await sql<{ collname: string }>`
          SELECT collname FROM pg_collation WHERE collname = ANY(${TURKISH_COLLATIONS}::text[])
          ORDER BY array_position(${TURKISH_COLLATIONS}::text[], collname::text) LIMIT 1`.execute(
        db,
      );
      const coll = found[0]?.collname;
      expect(
        coll,
        'no Turkish collation on the test server: install ICU / use the Debian postgres image (postgres:16-bookworm)',
      ).toBeDefined();
      const quoted = sql.raw(`"${coll as string}"`);
      // The collation really differs: lower('I') is a dotless i there, not i.
      const { rows: probe } = await sql<{ l: string }>`
          SELECT lower('I'::text COLLATE ${quoted}) AS l`.execute(db);
      expect(probe[0]?.l).not.toBe('i');
      for (const key of [
        'LATITUDE',
        'POSITION',
        'GPSLat',
        'Vehicle Latitude',
        'LATency',
        'PLATFORM',
        'I',
      ]) {
        const { rows } = await sql<{ hit: boolean }>`
            SELECT ${locationKeySql(sql`(${key}::text COLLATE ${quoted})`)} AS hit`.execute(db);
        expect(rows[0]?.hit, key).toBe(isLocationKey(key));
      }
    });

    it('the key table covers both answers', () => {
      expect(KEYS.some(isLocationKey)).toBe(true);
      expect(KEYS.some((k) => !isLocationKey(k))).toBe(true);
    });
  },
);
