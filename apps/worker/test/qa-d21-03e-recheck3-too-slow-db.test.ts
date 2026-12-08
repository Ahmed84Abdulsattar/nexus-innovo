import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { fakeEvent } from '@nexus/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadEventPrivacy } from '../src/events/event-resolver.js';
import type { EventPrivacyLists } from '../src/events/events-rules.js';
import { EventsStore, type EventPartition } from '../src/events/events-store.js';
import { makeDbRig, type DbRig } from './poll-rig.js';

/**
 * QA of the events write time limit (52a31d7, D21-04h security re-check Low-1) on PostgreSQL, with a transaction that
 * is REALLY slow (it waits on a lock another session holds), not only the 0 ms limit of the builder's test: a page
 * whose transaction ran past the limit is rolled back whole (`EventsStoreError` reason `too_slow`), and one that
 * stayed under it is committed.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-03e re-check 3: the events write time limit on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let partitions: EventPartition[];
    let privacy: EventPrivacyLists;
    const at = new Date(Date.now() - 60 * 60_000);

    const stored = async (id: string) =>
      (
        await rig.admin.query<{ n: string }>(
          `SELECT count(*) AS n FROM events.event WHERE external_id = $1`,
          [id],
        )
      ).rows[0]!.n;

    /** Runs `write` while another session holds a lock on events.event for `holdMs`. */
    const withLockHeld = async <T>(holdMs: number, write: () => Promise<T>) => {
      await rig.admin.query('BEGIN');
      await rig.admin.query('LOCK TABLE events.event IN SHARE MODE');
      const started = Date.now();
      const release = new Promise<void>((resolve) =>
        setTimeout(() => {
          void rig.admin.query('COMMIT').then(() => resolve());
        }, holdMs),
      );
      const out = await write().catch((e: unknown) => e);
      await release;
      return { out, waitedMs: Date.now() - started };
    };

    beforeAll(async () => {
      rig = await makeDbRig();
      const first = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1));
      await rig.admin.query(`SELECT core.create_range_partitions('events.event', 'month', $1, 3)`, [
        first.toISOString().slice(0, 10),
      ]);
      privacy = await loadEventPrivacy(rig.db);
      partitions = await new EventsStore(rig.db, 'datoms').loadPartitions();
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query('TRUNCATE events.event');
    });

    it('a page that waited 2 s on a lock with a 1 s limit: rolled back whole, too_slow, nothing stored', async () => {
      const store = new EventsStore(rig.db, 'datoms', 1_000);
      const page = [
        fakeEvent({ externalId: 'slow-a', occurredAt: at }),
        fakeEvent({ externalId: 'slow-b', occurredAt: new Date(at.getTime() - 1_000) }),
      ];
      const { out, waitedMs } = await withLockHeld(2_000, () =>
        store.writePage(page, privacy, partitions),
      );
      expect(waitedMs).toBeGreaterThanOrEqual(1_900);
      expect(out).toMatchObject({ name: 'EventsStoreError', reason: 'too_slow', events: 2 });
      expect(await stored('slow-a')).toBe('0');
      expect(await stored('slow-b')).toBe('0');
      // The same page, no lock: stored.
      await store.writePage(page, privacy, partitions);
      expect(await stored('slow-a')).toBe('1');
    });

    it('a page that waited 0.3 s on a lock with a 5 s limit: committed', async () => {
      const store = new EventsStore(rig.db, 'datoms', 5_000);
      const { out } = await withLockHeld(300, () =>
        store.writePage([fakeEvent({ externalId: 'quick', occurredAt: at })], privacy, partitions),
      );
      expect(out).toMatchObject({ inserted: 1 });
      expect(await stored('quick')).toBe('1');
    });

    it('the resolve pass that waited past the limit is rolled back too (too_slow)', async () => {
      const store = new EventsStore(rig.db, 'datoms', 1_000);
      const { out } = await withLockHeld(2_000, () =>
        store.resolveUnlinked(new Date(at.getTime() - 86_400_000)),
      );
      // SHARE MODE blocks the UPDATE of the pass; nothing to link here, but the transaction still ran past 1 s.
      expect(out).toMatchObject({ name: 'EventsStoreError', reason: 'too_slow' });
    });
  },
);
