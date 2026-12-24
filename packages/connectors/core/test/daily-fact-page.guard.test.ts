import { DAILY_FACT_DIMENSIONS, type ValueOrigin } from '@nexus/shared';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { SourceCameraStreamRef } from '../src/camera-connector.js';
import type {
  DailyFactConnector,
  DailyFactDimensionKey,
  SourceDailyFact,
  SourceDailyFactDay,
  SourceDailyFactDims,
  SourceDailyFactPage,
} from '../src/daily-fact-connector.js';
import type { ModelSourceConnector, SourceModelVersion } from '../src/model-source-connector.js';

/**
 * THE TYPE-LEVEL GUARD (ADR 0020 decision 10, P2-04): the daily-fact page type has no field that could hold a
 * person or a vehicle plate.
 *
 * Most of this file is checked by the compiler, not at run time: `pnpm typecheck` (part of the definition of done)
 * fails when a line marked `@ts-expect-error` starts to compile, or when a pinned key list no longer matches.
 * The run-time tests below keep the file a real test and pin the same lists as values.
 *
 * To add a field to one of these types you must change this file. That is the point: the change is then seen by
 * the reviewer, who checks that the new field cannot carry a person, a plate or a driver.
 */

// ---- helpers ----
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T | undefined => undefined;
/** True when the type has an index signature: any key would then fit. */
type HasIndexSignature<T> = string extends keyof T ? true : number extends keyof T ? true : false;
/** The keys of T whose lower-case name contains one of the words. */
type KeysLike<T, Words extends string> = Extract<
  Lowercase<keyof T & string>,
  `${string}${Words}${string}`
>;
/** Words that would mean a person or a vehicle is being carried. */
type PersonWords =
  | 'name'
  | 'person'
  | 'employee'
  | 'worker'
  | 'staff'
  | 'badge'
  | 'plate'
  | 'driver'
  | 'card'
  | 'photo'
  | 'punch'
  | 'template'
  | 'finger'
  | 'face'
  | 'email'
  | 'phone'
  | 'user'
  | 'passport'
  | 'licen';
/** What a field of a fact may be: a plain value, never an object that could hold anything. */
type Plain = string | number | boolean | Date | undefined;

// ---- 1. The keys are pinned: a new field does not compile here until it is added on purpose. ----
assertType<
  Equal<
    keyof SourceDailyFact,
    | 'siteExternalId'
    | 'day'
    | 'metric'
    | 'grain'
    | 'dims'
    | 'value'
    | 'manHours'
    | 'valueOrigin'
    | 'sourceUpdatedAt'
  >
>();
assertType<
  Equal<keyof SourceDailyFactDay, 'siteExternalId' | 'day' | 'final' | 'sourceUpdatedAt'>
>();
assertType<
  Equal<
    keyof SourceDailyFactPage,
    'timeZone' | 'facts' | 'completedDays' | 'invalidRows' | 'attempts'
  >
>();
assertType<
  Equal<keyof SourceDailyFactDims, 'vehicleClass' | 'direction' | 'gate' | 'company' | 'trade'>
>();

// ---- 2. No index signature anywhere: no other key fits. ----
assertType<Equal<HasIndexSignature<SourceDailyFact>, false>>();
assertType<Equal<HasIndexSignature<SourceDailyFactDims>, false>>();
assertType<Equal<HasIndexSignature<SourceDailyFactDay>, false>>();
assertType<Equal<HasIndexSignature<SourceDailyFactPage>, false>>();

// ---- 3. No key is named like a person or a vehicle field. ----
assertType<Equal<KeysLike<SourceDailyFact, PersonWords>, never>>();
assertType<Equal<KeysLike<SourceDailyFactDims, PersonWords>, never>>();
assertType<Equal<KeysLike<SourceDailyFactDay, PersonWords>, never>>();
assertType<Equal<KeysLike<SourceDailyFactPage, PersonWords>, never>>();

// ---- 4. Every field is a plain value; the only object is `dims`, and it holds allow-listed text only. ----
assertType<Equal<Exclude<SourceDailyFact[Exclude<keyof SourceDailyFact, 'dims'>], Plain>, never>>();
assertType<Equal<Exclude<SourceDailyFactDay[keyof SourceDailyFactDay], Plain>, never>>();
assertType<Equal<SourceDailyFactDims[keyof SourceDailyFactDims], string | undefined>>();
assertType<Equal<SourceDailyFact['value'], number>>();
assertType<Equal<SourceDailyFact['valueOrigin'], ValueOrigin>>();
// The page holds facts and markers only: nothing raw from the source rides along.
assertType<Equal<SourceDailyFactPage['facts'], SourceDailyFact[]>>();
assertType<Equal<SourceDailyFactPage['completedDays'], SourceDailyFactDay[]>>();
assertType<
  Equal<
    Exclude<
      SourceDailyFactPage[Exclude<keyof SourceDailyFactPage, 'facts' | 'completedDays'>],
      Plain
    >,
    never
  >
>();

// ---- 5. The dims keys are exactly the allow-lists of @nexus/shared, no more. ----
type AllowListed = (typeof DAILY_FACT_DIMENSIONS)[keyof typeof DAILY_FACT_DIMENSIONS][number];
assertType<Equal<DailyFactDimensionKey, AllowListed>>();

// ---- 6. What must NOT compile. Each line is an error today; if one ever compiles, typecheck fails. ----
const okFact: SourceDailyFact = {
  siteExternalId: 'syn-site-a',
  day: '2026-01-10',
  metric: 'headcount',
  grain: 'total',
  dims: {},
  value: 5,
  valueOrigin: 'counted',
};
const okPage: SourceDailyFactPage = {
  timeZone: 'Asia/Dubai',
  facts: [okFact],
  completedDays: [{ siteExternalId: 'syn-site-a', day: '2026-01-10' }],
  invalidRows: 0,
  attempts: 1,
};
export const mustNotCompile: unknown[] = [
  // @ts-expect-error a fact has no person id
  { ...okFact, employeeId: 'syn-emp-1' } satisfies SourceDailyFact,
  // @ts-expect-error a fact has no person name
  { ...okFact, workerName: 'Synthetic Person One' } satisfies SourceDailyFact,
  // @ts-expect-error a fact has no vehicle plate
  { ...okFact, plate: 'SYN-0001' } satisfies SourceDailyFact,
  // @ts-expect-error a fact has no driver
  { ...okFact, driver: 'syn-driver-1' } satisfies SourceDailyFact,
  // @ts-expect-error dims takes no plate
  { plate: 'SYN-0001' } satisfies SourceDailyFactDims,
  // @ts-expect-error dims takes no person
  { employee: 'syn-emp-1' } satisfies SourceDailyFactDims,
  // @ts-expect-error a dims value is text, never a list (of people) or an object
  { company: ['syn-emp-1', 'syn-emp-2'] } satisfies SourceDailyFactDims,
  // @ts-expect-error a completion marker has no person list
  { siteExternalId: 'syn-site-a', day: '2026-01-10', people: [] } satisfies SourceDailyFactDay,
  // @ts-expect-error a page has no raw rows beside the facts
  { ...okPage, punches: [] } satisfies SourceDailyFactPage,
  // @ts-expect-error valueOrigin is `source` or `counted`, nothing Nexus worked out
  { ...okFact, valueOrigin: 'estimated' } satisfies SourceDailyFact,
];

// ---- 7. The neighbours: a version names nobody, a stream reference has no address, a model source only reads. ----
assertType<
  Equal<
    keyof SourceModelVersion,
    | 'externalId'
    | 'versionNo'
    | 'sourceCreatedAt'
    | 'sizeBytes'
    | 'authoringVersion'
    | 'hasDerivative'
  >
>();
assertType<
  Equal<KeysLike<SourceModelVersion, 'user' | 'person' | 'email' | 'name' | 'createdby'>, never>
>();
assertType<Equal<keyof SourceCameraStreamRef, 'recorderRef' | 'channel'>>();
assertType<
  Equal<
    keyof ModelSourceConnector,
    'sourceSystem' | 'listProjects' | 'walkFolders' | 'listVersions' | 'downloadVersion' | 'health'
  >
>();
assertType<
  Equal<
    keyof DailyFactConnector,
    'sourceSystem' | 'moduleKey' | 'listSites' | 'readDailyFacts' | 'health'
  >
>();

describe('daily-fact page type guard (ADR 0020 decision 10)', () => {
  it('a fact built from every field has exactly the pinned keys', () => {
    const full: Required<SourceDailyFact> = {
      ...okFact,
      dims: { company: 'Synthetic Contracting' },
      manHours: 8,
      sourceUpdatedAt: new Date('2026-01-10T18:30:00Z'),
    };
    expect(Object.keys(full).sort()).toEqual(
      [
        'day',
        'dims',
        'grain',
        'manHours',
        'metric',
        'siteExternalId',
        'sourceUpdatedAt',
        'value',
        'valueOrigin',
      ].sort(),
    );
    expectTypeOf(full.dims).toEqualTypeOf<SourceDailyFactDims>();
  });

  it('the dims keys of the type are the allow-lists of @nexus/shared', () => {
    const everyKey: Required<SourceDailyFactDims> = {
      vehicleClass: 'truck',
      direction: 'in',
      gate: 'gate-1',
      company: 'Synthetic Contracting',
      trade: 'carpenter',
    };
    const allowed = [...DAILY_FACT_DIMENSIONS.trips, ...DAILY_FACT_DIMENSIONS.manpower];
    expect(Object.keys(everyKey).sort()).toEqual([...allowed].sort());
  });

  it('the lines that must not compile are still in this file', () => {
    // Ten forbidden shapes, each held back by the compiler (see section 6).
    expect(mustNotCompile).toHaveLength(10);
  });
});
