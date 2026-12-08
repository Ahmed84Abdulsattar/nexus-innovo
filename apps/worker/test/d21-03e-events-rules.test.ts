import { fakeEvent } from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { buildEventRow, entityLookup, type EventLink } from '../src/events/events-rules.js';

/** D21-03e: the pure row builder (ADR 0015 sections 3.1, 4 and 7). The database tests cover the same rules end to end. */
const privacy = { reviewed: new Set(['18']), withheld: new Set(['67']) };
const asset = (categoryId: string | null): EventLink => ({
  kind: 'asset',
  assetId: '00000000-0000-4000-8000-000000000001',
  categoryId,
});
const site: EventLink = { kind: 'site', projectId: '00000000-0000-4000-8000-000000000002' };
const none: EventLink = { kind: 'none' };

const withPosition = fakeEvent({
  externalId: 'e1',
  ruleName: 'Geofence Exit',
  message: 'left the fence at 25.2, 55.3',
  ruleParams: [
    { param: 'lat', value: 25.2, operator: 'gt', threshold: 25.1, unit: null },
    { param: 'speed', value: 82, operator: 'gt', threshold: 80, unit: 'km/h' },
  ],
});
const plain = fakeEvent({
  externalId: 'e2',
  ruleName: 'Temperature Greater Than Threshold L1',
  message: 'Temperature is 4.8 which is greater than 4',
  ruleParams: [{ param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' }],
});

describe('buildEventRow', () => {
  it('a reviewed category keeps everything, as reported; title = rule name, never the message', () => {
    const { row, positionParamsRemoved, unresolved } = buildEventRow(
      withPosition,
      asset('18'),
      privacy,
    );
    expect(positionParamsRemoved).toBe(0);
    expect(unresolved).toBe(false);
    expect(row.payload.ruleParams.map((p) => p.param)).toEqual(['lat', 'speed']);
    expect(row.message).toBe('left the fence at 25.2, 55.3');
    expect(row.title).toBe('Geofence Exit');
    expect(row.payload.redaction).toBeUndefined();
    expect([row.assetId, row.projectId]).toEqual(['00000000-0000-4000-8000-000000000001', null]);
  });

  it.each([
    ['withheld', asset('67')],
    ['unreviewed', asset('2')],
    ['unknown category', asset(null)],
    ['site', site],
    ['unresolved', none],
  ] as const)(
    '%s: the position element, the message and the rule name never reach the row',
    (_l, link) => {
      const { row, positionParamsRemoved } = buildEventRow(withPosition, link, privacy);
      expect(positionParamsRemoved).toBe(1);
      expect(row.payload.ruleParams.map((p) => p.param)).toEqual(['speed']);
      expect(row.message).toBeNull();
      expect(row.payload.ruleName).toBeNull();
      expect(row.title).toBe('');
      expect(row.payload.redaction).toMatchObject({
        positionParamsRemoved: 1,
        messageWithheld: true,
      });
      expect(JSON.stringify(row)).not.toMatch(/25\.2|55\.3|fence/);
    },
  );

  it('operator and unit: null for a withheld or unknown category and for unresolved events; kept otherwise', () => {
    const params = (link: EventLink) =>
      buildEventRow(plain, link, privacy).row.payload.ruleParams[0]!;
    expect(params(asset('67'))).toEqual({
      param: 'temp',
      value: 4.8,
      operator: null,
      threshold: 4,
      unit: null,
    });
    expect(params(asset(null))).toMatchObject({ operator: null, unit: null });
    expect(params(none)).toMatchObject({ operator: null, unit: null });
    // Not shown, but neither withheld nor unresolved: kept unless they look like a position.
    expect(params(asset('2'))).toMatchObject({ operator: 'gt', unit: '°C' });
    expect(params(site)).toMatchObject({ operator: 'gt', unit: '°C' });
    expect(params(asset('18'))).toMatchObject({ operator: 'gt', unit: '°C' });
  });

  it('a withheld category withholds all free text (title ""), keeps numbers', () => {
    const { row } = buildEventRow(plain, asset('67'), privacy);
    expect(row.message).toBeNull();
    expect(row.title).toBe('');
    expect(row.payload.ruleParams[0]).toMatchObject({ value: 4.8, threshold: 4 });
    expect(row.payload.redaction).toMatchObject({ messageWithheld: true, ruleNameWithheld: true });
  });

  it('an unreadable privacy list fails closed for every asset', () => {
    const { row } = buildEventRow(withPosition, asset('18'), { reviewed: null, withheld: null });
    expect(row.payload.ruleParams.map((p) => p.param)).toEqual(['speed']);
    expect(row.message).toBeNull();
  });

  it('links: asset -> asset only; site -> project only; otherwise none. Absent fields are null, never defaults', () => {
    expect(buildEventRow(plain, site, privacy).row).toMatchObject({
      assetId: null,
      projectId: '00000000-0000-4000-8000-000000000002',
    });
    const bare = fakeEvent({ category: undefined, triggerType: undefined, recordedAt: undefined });
    delete (bare as { category?: string }).category;
    delete (bare as { triggerType?: string }).triggerType;
    delete (bare as { recordedAt?: Date }).recordedAt;
    const { row } = buildEventRow(bare, none, privacy);
    expect([row.category, row.sourceState, row.payload.recordedAt]).toEqual([null, null, null]);
    expect([row.assetId, row.projectId]).toEqual([null, null]);
    // "" stays "" (DATOMS recorded none).
    expect(buildEventRow(fakeEvent({ message: '' }), asset('18'), privacy).row.message).toBe('');
  });

  it('entityLookup: only asset and site ids are looked up', () => {
    expect(entityLookup({ entityType: 'asset', entityExternalId: '1' })).toEqual({
      kind: 'asset',
      externalId: '1',
    });
    expect(entityLookup({ entityType: 'site', entityExternalId: '2' })).toEqual({
      kind: 'site',
      externalId: '2',
    });
    expect(entityLookup({ entityType: 'gateway', entityExternalId: '3' })).toBeUndefined();
    expect(entityLookup({ entityType: 'asset' })).toBeUndefined();
  });
});

describe('security review M2: every unresolved event is stored as withheld (all free text)', () => {
  const text = fakeEvent({
    externalId: 'm2',
    ruleName: 'Driver Ahmed late',
    message: 'Driver Ahmed late at gate 3',
    ruleParams: [
      { param: 'driver', value: 'Ahmed', operator: 'eq', threshold: 'Ahmed', unit: 'name' },
      { param: 'speed', value: 81, operator: 'gt', threshold: 80, unit: 'km/h' },
    ],
  });
  const withheldAll = {
    message: null,
    title: '',
    ruleName: null,
    params: [
      { param: 'driver', value: null, operator: null, threshold: null, unit: null },
      { param: 'speed', value: 81, operator: null, threshold: 80, unit: null },
    ],
  };
  const kept = {
    message: 'Driver Ahmed late at gate 3',
    title: 'Driver Ahmed late',
    ruleName: 'Driver Ahmed late',
    params: text.ruleParams,
  };

  it.each([
    // [label, event overrides, link, expected]
    ['asset, unknown id (unresolved)', {}, none, withheldAll],
    [
      'site, unknown id (unresolved)',
      { entityType: 'site', entityExternalId: 'S9' },
      none,
      withheldAll,
    ],
    [
      'another entity type (unresolved)',
      { entityType: 'gateway', entityExternalId: 'GW-7' },
      none,
      withheldAll,
    ],
    [
      'no entity at all (unresolved)',
      { entityType: undefined, entityExternalId: undefined },
      none,
      withheldAll,
    ],
    ['asset, withheld category', {}, asset('67'), withheldAll],
    ['asset, unknown category', {}, asset(null), withheldAll],
    ['asset, reviewed category (location shown)', {}, asset('18'), kept],
    ['asset, known but not reviewed (location hidden, text kept)', {}, asset('2'), kept],
    [
      'linked site (location hidden, text kept)',
      { entityType: 'site', entityExternalId: '1270' },
      site,
      kept,
    ],
  ] as const)('%s', (_l, over, link, want) => {
    const { row, unresolved } = buildEventRow({ ...text, ...over }, link, privacy);
    expect(unresolved).toBe(link.kind === 'none');
    expect(row.message).toBe(want.message);
    expect(row.title).toBe(want.title);
    expect(row.payload.ruleName).toBe(want.ruleName);
    expect(row.payload.ruleParams).toEqual(want.params);
    if (want === withheldAll) {
      expect(JSON.stringify(row)).not.toMatch(/Ahmed|gate 3|km\/h/);
      expect(row.payload.redaction).toMatchObject({
        messageWithheld: true,
        ruleNameWithheld: true,
      });
    }
  });
});

describe('security review L7: vendor labels that look like a position', () => {
  const labelled = fakeEvent({
    externalId: 'l7',
    category: 'zone 25.2048, 55.2708',
    triggerType: 'at 25.2048,55.2708',
    entityType: 'asset@25.2048,55.2708',
  });

  it.each([
    ['linked site', site],
    ['unreviewed asset', asset('2')],
    ['unresolved', none],
  ] as const)(
    '%s (location hidden): category, source_state and entityType are null',
    (_l, link) => {
      const { row } = buildEventRow(labelled, link, privacy);
      expect([row.category, row.sourceState, row.payload.entityType]).toEqual([null, null, null]);
      expect(JSON.stringify(row)).not.toMatch(/25\.2048|55\.2708/);
      expect(row.payload.redaction?.positionValuesRemoved).toBeGreaterThanOrEqual(3);
    },
  );

  it('reviewed asset (location shown): kept as reported; plain labels are always kept', () => {
    const shown = buildEventRow(labelled, asset('18'), privacy).row;
    expect([shown.category, shown.sourceState, shown.payload.entityType]).toEqual([
      'zone 25.2048, 55.2708',
      'at 25.2048,55.2708',
      'asset@25.2048,55.2708',
    ]);
    const plainRow = buildEventRow(plain, site, privacy).row;
    expect([plainRow.category, plainRow.sourceState, plainRow.payload.entityType]).toEqual([
      'fault',
      'violation',
      'asset',
    ]);
  });
});
