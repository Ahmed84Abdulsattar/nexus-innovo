import { runCatalogueSync, type SourceEvent } from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { fakeEvent } from '@nexus/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadCatalogueSettings } from '../src/catalogue/catalogue-settings.js';
import { KyselyCatalogueRepository } from '../src/catalogue/kysely-catalogue.repository.js';
import { loadEventPrivacy } from '../src/events/event-resolver.js';
import type { EventPrivacyLists } from '../src/events/events-rules.js';
import {
  EVENTS_STORE_MAX_TRANSACTION_MS,
  EventsStore,
  type EventPartition,
} from '../src/events/events-store.js';
import { makeDbRig, scalar, setSetting, type DbRig } from './poll-rig.js';

/**
 * D21-03e: the events store on PostgreSQL, as the worker login (nexus_worker): insert-only, fill-once links,
 * redaction before the write, the partition guard, the time-changed check and the resolve pass (ADR 0015 sections 3,
 * 4 and 7). The synthetic fixtures come through the real DATOMS client and connector (fixtures mode).
 */
const FIXTURE_WINDOW = {
  from: new Date('2026-10-18T00:00:00.000Z'),
  to: new Date('2026-10-18T12:00:00.000Z'),
};
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const CAR = '46493'; // category 67 (Car): withheld
const DG = '43512'; // category 18 (DG Set): reviewed
const SITE = '1270';

async function fixtureEvents(): Promise<SourceEvent[][]> {
  const { connector } = createDatomsConnector({
    env: { DATOMS_LIVE: 'false' },
    maxShare: 1,
    maxShareCeiling: 1,
  });
  const pages: SourceEvent[][] = [];
  for await (const p of connector.readEvents!(FIXTURE_WINDOW)) pages.push(p.events);
  return pages;
}

interface StoredRow {
  external_id: string;
  occurred_at: Date;
  asset_id: string | null;
  project_id: string | null;
  category: string | null;
  source_state: string | null;
  severity: string | null;
  cleared_at: Date | null;
  title: string;
  message: string | null;
  payload: {
    entityType: string | null;
    entityExternalId: string | null;
    recordedAt: string | null;
    ruleName: string | null;
    ruleParams: {
      param: string;
      value: unknown;
      operator: unknown;
      threshold: unknown;
      unit: unknown;
    }[];
    redaction?: Record<string, unknown>;
  };
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-03e events store on PostgreSQL (worker login)',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let store: EventsStore;
    let partitions: EventPartition[];
    let privacy: EventPrivacyLists;
    let pages: SourceEvent[][];

    const rows = async (where = 'true', params: unknown[] = []): Promise<StoredRow[]> =>
      (
        await rig.admin.query<StoredRow>(
          `SELECT external_id, occurred_at, asset_id, project_id, category, source_state, severity, cleared_at,
                  title, message, payload
           FROM events.event WHERE ${where} ORDER BY occurred_at DESC, external_id`,
          params,
        )
      ).rows;
    const one = async (externalId: string): Promise<StoredRow> => {
      const r = await rows('external_id = $1', [externalId]);
      expect(r).toHaveLength(1);
      return r[0]!;
    };
    const assetId = (externalId: string) =>
      scalar<string>(rig.admin, `SELECT id FROM core.asset WHERE external_id = $1`, [externalId]);
    const setCategory = (externalId: string, categoryId: string | null) =>
      rig.admin.query(`UPDATE core.asset SET source_type_id = $2 WHERE external_id = $1`, [
        externalId,
        categoryId,
      ]);
    const writeAll = async () => {
      const out = [];
      for (const p of pages) out.push(await store.writePage(p, privacy, partitions));
      return out;
    };

    beforeAll(async () => {
      rig = await makeDbRig();
      // The 74-asset recording knows the Car 46493, the DG 43512 and the site 1270 (the events fixtures' ids).
      const { connector } = createDatomsConnector({
        env: { DATOMS_LIVE: 'false' },
        maxShare: 1,
        maxShareCeiling: 1,
        fixtures: { assetList: 'assets-list-page1.json' },
      });
      await runCatalogueSync({
        connector,
        repo: new KyselyCatalogueRepository(rig.db),
        settings: (await loadCatalogueSettings(rig.db)).retire,
      });
      // Monthly partitions for the fixture month (the maintenance job creates them in production).
      await rig.admin.query(
        `SELECT core.create_range_partitions('events.event', 'month', '2026-09-01', 3)`,
      );
      store = new EventsStore(rig.db, 'datoms');
      pages = await fixtureEvents();
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query('TRUNCATE events.event');
      await rig.admin.query(`DELETE FROM core.project_source WHERE external_id = $1`, [SITE]);
      await rig.admin.query(`UPDATE core.asset SET retired_at = NULL, source_type_id = NULL`);
      // The categories as DATOMS reports them (the asset-state job writes them in production).
      await setCategory(CAR, '67');
      await setCategory(DG, '18');
      await setSetting(rig.admin, 'privacy.location_reviewed_category_ids', [
        '18',
        '71',
        '79',
        '93',
        '133',
        '135',
      ]);
      await setSetting(rig.admin, 'privacy.location_withheld_category_ids', ['67', '132', '98']);
      privacy = await loadEventPrivacy(rig.db);
      partitions = await store.loadPartitions();
    });

    it('stores every fixture event once, as reported; reading the same window again writes nothing', async () => {
      await setCategory('33899', '79'); // AC Sub-Meter: reviewed, so its message is kept
      const first = await writeAll();
      expect(first.map((r) => r.received)).toEqual([9, 7]);
      const total = first.reduce((n, r) => n + r.inserted, 0);
      // 16 rows over two pages, one duplicated across them.
      expect(total).toBe(15);
      expect(first[1]!.alreadyStored).toBe(1);
      expect(await scalar<string>(rig.admin, 'SELECT count(*)::text FROM events.event')).toBe('15');

      const again = await writeAll();
      expect(again.map((r) => r.inserted)).toEqual([0, 0]);
      expect(again.map((r) => r.linked)).toEqual([0, 0]);
      expect(again.map((r) => r.alreadyStored)).toEqual([9, 7]);
      expect(await scalar<string>(rig.admin, 'SELECT count(*)::text FROM events.event')).toBe('15');

      const all = await rows();
      for (const r of all) {
        expect(r.severity).toBeNull();
        expect(r.cleared_at).toBeNull();
        expect(r.asset_id === null || r.project_id === null).toBe(true);
      }
      // Unknown values kept as reported (hard rule 3).
      expect((await one('8412377')).category).toBe('inspection');
      expect((await one('8412377')).source_state).toBe('escalation');
      // A message with control and bidi characters is stored cleaned by the mapping.
      const hostile = await one('8412544');
      for (const code of [0x00, 0x07, 0x202e, 0x200b, 0x2066]) {
        expect(hostile.message).not.toContain(String.fromCharCode(code));
      }
      expect(hostile.message).toContain('Tower');
    });

    it('the synthetic Car 46493 and DG 43512 `lat` elements are stored redacted (category not shown)', async () => {
      // Right after a catalogue sync the DG's category is not known yet (the asset-state job writes it): unknown
      // counts as withheld (re-check L-a). The Car is withheld (67).
      await setCategory(DG, null);
      await writeAll();
      for (const id of ['8412501', '8412523']) {
        const r = await one(id);
        expect(r.payload.ruleParams.map((p) => p.param)).not.toContain('lat');
        expect(JSON.stringify(r.payload)).not.toMatch(/"lat"/);
        expect(r.payload.redaction).toMatchObject({ positionParamsRemoved: 1 });
        // A position element was removed: the message and the rule name go too (Q87), so the title is ''.
        expect(r.message).toBeNull();
        expect(r.payload.ruleName).toBeNull();
        expect(r.title).toBe('');
      }
      // The Car's other element is kept, numbers as reported, its free text (operator, unit) withheld.
      const car = await one('8412501');
      expect(car.asset_id).toBe(await assetId(CAR));
      expect(car.payload.ruleParams).toEqual([
        { param: 'speed', value: 82, operator: null, threshold: 80, unit: null },
      ]);
      expect(JSON.stringify(car)).not.toContain('25.2');
      expect(JSON.stringify(car)).not.toContain('geofence');
    });

    it('a DG whose category is reviewed (18) keeps its position element (ADR 0015 section 7)', async () => {
      await writeAll();
      const dg = await one('8412523');
      expect(dg.asset_id).toBe(await assetId(DG));
      expect(dg.payload.ruleParams.map((p) => p.param)).toEqual(['lat']);
      expect(dg.payload.redaction).toBeUndefined();
      expect(dg.title).toBe('Position Changed');
      // The Car is still redacted with the DG reviewed.
      expect((await one('8412501')).payload.ruleParams.map((p) => p.param)).toEqual(['speed']);
    });

    it('the redaction truth table through the store: position elements reach the table only when shown', async () => {
      const lat = (entityType: string, entityExternalId: string, externalId: string) =>
        fakeEvent({
          externalId,
          occurredAt: new Date('2026-10-18T10:00:00.000Z'),
          entityType,
          entityExternalId,
          ruleName: 'Rule',
          message: 'moved',
          ruleParams: [
            { param: 'lat', value: 25.2, operator: 'gt', threshold: 25.1, unit: 'deg' },
            { param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' },
          ],
        });
      // DG 43512 per case: reviewed (18), withheld (67), unreviewed (2), unknown (null); a site; unresolved; gateway.
      const cases: [string, string | null, SourceEvent, boolean][] = [
        ['reviewed', '18', lat('asset', DG, 'tt-reviewed'), true],
        ['withheld', '67', lat('asset', DG, 'tt-withheld'), false],
        ['unreviewed', '2', lat('asset', DG, 'tt-unreviewed'), false],
        ['unknown category', null, lat('asset', DG, 'tt-unknown'), false],
        ['site', '18', lat('site', SITE, 'tt-site'), false],
        ['unresolved asset', '18', lat('asset', '99999', 'tt-unresolved'), false],
        ['unknown entity type', '18', lat('gateway', 'GW-7', 'tt-gateway'), false],
      ];
      for (const [, category, event, shown] of cases) {
        await setCategory(DG, category);
        await store.writePage([event], privacy, partitions);
        const r = await one(event.externalId);
        expect(r.payload.ruleParams.some((p) => p.param === 'lat')).toBe(shown);
        expect(r.payload.ruleParams.map((p) => p.param)).toContain('temp');
        expect(r.message).toBe(shown ? 'moved' : null);
        expect(r.title).toBe(shown ? 'Rule' : '');
        if (!shown) expect(r.payload.redaction).toMatchObject({ positionParamsRemoved: 1 });
      }
      // Withheld or unknown category, and unresolved: operator and unit of the kept element are null too.
      for (const id of ['tt-withheld', 'tt-unknown', 'tt-unresolved', 'tt-gateway']) {
        const temp = (await one(id)).payload.ruleParams.find((p) => p.param === 'temp')!;
        expect([temp.operator, temp.unit]).toEqual([null, null]);
        expect([temp.value, temp.threshold]).toEqual([4.8, 4]);
      }
      // An unreadable withheld list: every asset counts as withheld (fail closed).
      await setCategory(DG, '18');
      await setSetting(rig.admin, 'privacy.location_withheld_category_ids', 'not a list');
      const invalid: string[] = [];
      const broken = await loadEventPrivacy(rig.db, (k) => invalid.push(k));
      expect(invalid).toEqual(['privacy.location_withheld_category_ids']);
      await store.writePage([lat('asset', DG, 'tt-broken-list')], broken, partitions);
      const b = await one('tt-broken-list');
      expect(b.payload.ruleParams.map((p) => p.param)).toEqual(['temp']);
      expect(b.message).toBeNull();
    });

    it('site events take the active link’s project; unknown sites, assets and entity types are stored unresolved', async () => {
      const project = await scalar<string>(
        rig.admin,
        `INSERT INTO core.project (name) VALUES ('Events site') RETURNING id`,
      );
      const [p1] = await writeAll();
      // The site has no link yet; 99999 is unknown; `gateway` is another entity type.
      expect((await one('8412402')).project_id).toBeNull();
      expect(p1!.unresolved).toBe(2); // the site and the gateway (page 1)
      expect(p1!.unknownEntities).toBe(1); // the site (a catalogue sync may link it); the gateway never resolves
      const unknown = await one('8412612');
      expect([unknown.asset_id, unknown.project_id]).toEqual([null, null]);
      expect(unknown.payload).toMatchObject({ entityType: 'asset', entityExternalId: '99999' });

      // The site gets an active link TODAY, after the event (2026-10-18): the event stays unresolved (security review
      // L4: only events that occurred while the link stood get its project).
      await rig.admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'datoms', $2, 'created')`,
        [project, SITE],
      );
      expect((await writeAll())[0]!.linked).toBe(0);
      expect((await one('8412402')).project_id).toBeNull();
      // A link that stood since 1 October: a re-read fills the link (fill once).
      await rig.admin.query(
        `UPDATE core.project_source SET linked_at = '2026-10-01T00:00:00Z' WHERE external_id = $1`,
        [SITE],
      );
      const again = await writeAll();
      expect(again[0]!.linked).toBe(1);
      const site = await one('8412402');
      expect([site.asset_id, site.project_id]).toEqual([null, project]);

      // The unknown asset appears in the catalogue: the next read (the sweep) fills its link too.
      await rig.admin.query(
        `INSERT INTO core.asset (source_system, external_id, name) VALUES ('datoms', '99999', 'Late asset')`,
      );
      const third = await writeAll();
      expect(third[1]!.linked).toBe(1);
      expect((await one('8412612')).asset_id).toBe(await assetId('99999'));
      await rig.admin.query(`DELETE FROM core.asset WHERE external_id = '99999'`);

      // Unlinked later: the stored event keeps the project it was stored with.
      await rig.admin.query(
        `UPDATE core.project_source SET unlinked_at = now() WHERE external_id = $1`,
        [SITE],
      );
      await writeAll();
      expect((await one('8412402')).project_id).toBe(project);
    });

    it('fill once: a link that is set never changes, whatever a later read says', async () => {
      await writeAll();
      const dg = await assetId(DG);
      // The same event read again as a site event (impossible for DATOMS, which never changes an event): no change.
      const event = pages[1]!.find((e) => e.externalId === '8412523')!;
      const project = await scalar<string>(
        rig.admin,
        `INSERT INTO core.project (name) VALUES ('Other') RETURNING id`,
      );
      await rig.admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'datoms', 'S-other', 'created')`,
        [project],
      );
      const r = await store.writePage(
        [{ ...event, entityType: 'site', entityExternalId: 'S-other' }],
        privacy,
        partitions,
      );
      expect(r).toMatchObject({ inserted: 0, linked: 0, alreadyStored: 1 });
      const stored = await one('8412523');
      expect([stored.asset_id, stored.project_id]).toEqual([dg, null]);
    });

    it('a retired asset still links its events', async () => {
      await rig.admin.query(`UPDATE core.asset SET retired_at = now() WHERE external_id = $1`, [
        DG,
      ]);
      await writeAll();
      expect((await one('8412523')).asset_id).toBe(await assetId(DG));
    });

    it('unresolved, then linked by the resolve pass (bounded, last backfill days only)', async () => {
      const recent = new Date(Date.now() - 3_600_000);
      // 20 days back is still inside the partitions of this test (September to two months ahead).
      const old = new Date(Date.now() - 20 * 86_400_000);
      const events = [
        fakeEvent({ externalId: 'r-new', occurredAt: recent, entityExternalId: 'NEW-1' }),
        fakeEvent({ externalId: 'r-old', occurredAt: old, entityExternalId: 'NEW-1' }),
        fakeEvent({
          externalId: 'r-site',
          occurredAt: recent,
          entityType: 'site',
          entityExternalId: 'S-new',
        }),
      ];
      const w = await store.writePage(events, privacy, partitions);
      expect(w).toMatchObject({ inserted: 3, unresolved: 3, unknownEntities: 3 });
      expect(await store.resolveUnlinked(daysAgo(7))).toBe(0);

      await rig.admin.query(
        `INSERT INTO core.asset (source_system, external_id, name) VALUES ('datoms', 'NEW-1', 'New asset')`,
      );
      const project = await scalar<string>(
        rig.admin,
        `INSERT INTO core.project (name) VALUES ('New site') RETURNING id`,
      );
      // Linked two hours ago: before the site event occurred (L4: only events while the link stood).
      await rig.admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_at)
         VALUES ($1, 'datoms', 'S-new', 'created', now() - interval '2 hours')`,
        [project],
      );
      expect(await store.resolveUnlinked(daysAgo(7))).toBe(2);
      expect((await one('r-new')).asset_id).toBe(await assetId('NEW-1'));
      expect((await one('r-site')).project_id).toBe(project);
      // Older than events.backfill_days: left alone.
      expect((await one('r-old')).asset_id).toBeNull();
      // Nothing left to do: a second pass writes nothing.
      expect(await store.resolveUnlinked(daysAgo(7))).toBe(0);
      // A row stored redacted stays redacted after it is linked (the pass writes only the link).
      expect((await one('r-new')).payload.redaction).toBeUndefined();
    });

    it('the partition guard: an event outside every partition is skipped and counted, never inserted', async () => {
      const r = await store.writePage(
        [
          fakeEvent({ externalId: 'too-old', occurredAt: new Date('2020-01-01T00:00:00Z') }),
          fakeEvent({ externalId: 'fits', occurredAt: new Date('2026-10-18T10:00:00Z') }),
        ],
        privacy,
        partitions,
      );
      expect(r).toMatchObject({ received: 2, historySkipped: 1, inserted: 1 });
      expect(await rows('external_id = $1', ['too-old'])).toHaveLength(0);
    });

    it('L1: an event newer than every partition (or in a gap) is never skipped: the page fails and nothing is stored', async () => {
      const page = [
        fakeEvent({ externalId: 'l1-fits', occurredAt: new Date('2026-10-18T10:00:00Z') }),
        fakeEvent({ externalId: 'l1-future', occurredAt: new Date('2031-01-01T00:00:00Z') }),
      ];
      await expect(store.writePage(page, privacy, partitions)).rejects.toMatchObject({
        name: 'EventsStoreError',
        events: 2,
      });
      // One transaction: the event that fitted is not stored either, so the window is read again whole.
      expect(await rows('external_id LIKE $1', ['l1-%'])).toHaveLength(0);
      // A gap between partitions (here: partitions that do not cover 2031) fails the same way.
      const gap: EventPartition[] = [
        { fromMs: Date.parse('2026-09-01T00:00:00Z'), toMs: Date.parse('2026-10-01T00:00:00Z') },
        { fromMs: Date.parse('2026-11-01T00:00:00Z'), toMs: Date.parse('2026-12-01T00:00:00Z') },
      ];
      const r = await store
        .writePage(
          [fakeEvent({ externalId: 'l1-gap', occurredAt: new Date('2031-01-01T00:00:00Z') })],
          privacy,
          gap,
        )
        .catch((e: unknown) => e);
      expect((r as Error).name).toBe('EventsStoreError');
    });

    it('M2: an unresolved asset event is stored with all its free text withheld, and stays so once linked', async () => {
      const ev = fakeEvent({
        externalId: 'm2-unknown',
        occurredAt: new Date('2026-10-18T10:00:00Z'),
        entityExternalId: 'M2-NEW',
        ruleName: 'Driver Ahmed left yard B',
        message: 'Driver Ahmed left yard B',
        ruleParams: [
          { param: 'driver', value: 'Ahmed', operator: 'eq', threshold: 'Ahmed', unit: 'name' },
          { param: 'speed', value: 81, operator: '>', threshold: 80, unit: 'km/h' },
        ],
      });
      const w = await store.writePage([ev], privacy, partitions);
      expect(w).toMatchObject({ inserted: 1, unresolved: 1, unknownEntities: 1 });
      const row = await one('m2-unknown');
      expect([row.message, row.title, row.payload.ruleName]).toEqual([null, '', null]);
      expect(row.payload.ruleParams).toEqual([
        { param: 'driver', value: null, operator: null, threshold: null, unit: null },
        { param: 'speed', value: 81, operator: null, threshold: 80, unit: null },
      ]);
      await rig.admin.query(
        `INSERT INTO core.asset (source_system, external_id, name, source_type_id)
         VALUES ('datoms', 'M2-NEW', 'Reviewed asset', '18')`,
      );
      expect(await store.resolveUnlinked(new Date('2026-10-01T00:00:00Z'))).toBe(1);
      const linked = await one('m2-unknown');
      expect(linked.asset_id).toBe(await assetId('M2-NEW'));
      expect([linked.message, linked.title]).toEqual([null, '']);
      await rig.admin.query(`DELETE FROM events.event WHERE external_id = 'm2-unknown'`);
      await rig.admin.query(`DELETE FROM core.asset WHERE external_id = 'M2-NEW'`);
    });

    it('one short transaction per page (D21-04h): received_at is the start of each page’s own transaction', async () => {
      const before = await scalar<Date>(rig.admin, 'SELECT clock_timestamp()');
      await store.writePage(
        [fakeEvent({ externalId: 'tx-a', occurredAt: new Date('2026-10-18T10:00:00Z') })],
        privacy,
        partitions,
      );
      // Time passes between pages, as it does while the runner waits for the next DATOMS page.
      await new Promise((r) => setTimeout(r, 50));
      const between = await scalar<Date>(rig.admin, 'SELECT clock_timestamp()');
      await store.writePage(
        [fakeEvent({ externalId: 'tx-b', occurredAt: new Date('2026-10-18T10:00:00Z') })],
        privacy,
        partitions,
      );
      const received = (
        await rig.admin.query<{ external_id: string; received_at: Date }>(
          `SELECT external_id, received_at FROM events.event WHERE external_id IN ('tx-a', 'tx-b')`,
        )
      ).rows;
      const at = new Map(received.map((r) => [r.external_id, r.received_at.getTime()]));
      // Page A's transaction started after the call; page B's after the pause: no transaction spans both pages.
      expect(at.get('tx-a')!).toBeGreaterThanOrEqual(before.getTime());
      expect(at.get('tx-b')!).toBeGreaterThanOrEqual(between.getTime());
      expect(at.get('tx-b')!).toBeGreaterThan(at.get('tx-a')!);
    });

    it('a write transaction past the time limit is rolled back: nothing stored, EventsStoreError too_slow (D21-04h Low-1)', async () => {
      expect(EVENTS_STORE_MAX_TRANSACTION_MS).toBe(90_000);
      // A limit of 0 ms: every transaction has run past it by the time it would commit.
      const slow = new EventsStore(rig.db, 'datoms', 0);
      const err = await slow
        .writePage(
          [fakeEvent({ externalId: 'too-slow', occurredAt: new Date('2026-10-18T10:00:00Z') })],
          privacy,
          partitions,
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ name: 'EventsStoreError', reason: 'too_slow', events: 1 });
      expect(await rows('external_id = $1', ['too-slow'])).toHaveLength(0);
      // The resolve pass is rolled back the same way.
      await expect(slow.resolveUnlinked(new Date('2026-10-01T00:00:00Z'))).rejects.toMatchObject({
        reason: 'too_slow',
      });
      // Within the limit the same page is stored.
      await store.writePage(
        [fakeEvent({ externalId: 'too-slow', occurredAt: new Date('2026-10-18T10:00:00Z') })],
        privacy,
        partitions,
      );
      expect(await rows('external_id = $1', ['too-slow'])).toHaveLength(1);
    });

    it('a known id with another occurrence time: stored as a new row and counted once (event_time_changed)', async () => {
      const at = new Date('2026-10-18T10:00:00Z');
      await store.writePage(
        [fakeEvent({ externalId: 'moved', occurredAt: at })],
        privacy,
        partitions,
      );
      const later = new Date('2026-11-02T10:00:00Z');
      const r = await store.writePage(
        [fakeEvent({ externalId: 'moved', occurredAt: later })],
        privacy,
        partitions,
      );
      expect(r).toMatchObject({ inserted: 1, timeChanged: 1 });
      expect(await rows('external_id = $1', ['moved'])).toHaveLength(2);
      // Read again: already stored, not counted again.
      const again = await store.writePage(
        [fakeEvent({ externalId: 'moved', occurredAt: later })],
        privacy,
        partitions,
      );
      expect(again).toMatchObject({ inserted: 0, timeChanged: 0, alreadyStored: 1 });
    });

    it('a database error leaves as EventsStoreError with the SQLSTATE only, never event text', async () => {
      const secret = 'Vehicle at 25.2048, 55.2708 \u0000 private';
      const err = await store
        .writePage(
          [
            fakeEvent({
              externalId: 'nul',
              occurredAt: new Date('2026-10-18T10:00:00Z'),
              category: secret,
            }),
          ],
          privacy,
          partitions,
        )
        .catch((e: unknown) => e as Error);
      expect(err).toMatchObject({
        name: 'EventsStoreError',
        sqlState: expect.stringMatching(/^[0-9A-Z]{5}$/),
      });
      expect(String((err as Error).message)).toMatch(
        /^events page write failed \(SQLSTATE \w{5}, 1 events\)$/,
      );
      expect(JSON.stringify(err)).not.toContain('Vehicle');
      expect(await rows('external_id = $1', ['nul'])).toHaveLength(0);
    });

    it('a 1,000-event page is one transaction and takes under 1 s', async () => {
      const base = Date.parse('2026-10-18T00:00:00Z');
      const page = Array.from({ length: 1_000 }, (_, i) =>
        fakeEvent({
          externalId: `bulk-${i}`,
          occurredAt: new Date(base + i * 1_000),
          entityExternalId: i % 2 === 0 ? DG : '99999',
          ruleName: 'Bulk',
          message: 'm',
          ruleParams: [{ param: 'temp', value: i, operator: 'gt', threshold: 4, unit: '°C' }],
        }),
      );
      const started = performance.now();
      const r = await store.writePage(page, privacy, partitions);
      const ms = performance.now() - started;
      expect(r).toMatchObject({ received: 1_000, inserted: 1_000, unresolved: 500 });
      expect(ms).toBeLessThan(1_000);
      // Re-read: nothing new.
      expect(await store.writePage(page, privacy, partitions)).toMatchObject({
        inserted: 0,
        alreadyStored: 1_000,
      });
    });

    it('the worker login cannot rewrite a stored event (grant and fill-once trigger)', async () => {
      await writeAll();
      const err = await rig.db
        .updateTable('events.event')
        .set({ message: 'changed' })
        .where('external_id', '=', '8412523')
        .execute()
        .catch((e: unknown) => e as { code?: string });
      expect(err).toMatchObject({ code: '42501' });
    });
  },
);
