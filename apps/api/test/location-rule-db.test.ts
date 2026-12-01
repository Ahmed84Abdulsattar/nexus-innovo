import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LiveSettings } from '../src/modules/project-summary/live-settings.js';
import { locationShownSql } from '../src/modules/project-summary/project-summary.repository.js';
import { locationShown } from '../src/modules/trends/history-reader.js';

/**
 * The location rule (Q55) exists twice in the API: `locationShownSql` (the live screens and the device card) and its
 * TypeScript copy `locationShown` (the history reads, `HistoryReader.visibleAssets`). This truth table runs every case
 * through both, so they cannot drift. It pins the behaviour AS BUILT: with nothing withheld (`[]`) an asset with no
 * category id is shown, which docs/10 words differently (open question Q71; not changed here).
 */
const WITHHELD = ['67', 'ab'];
const CASES: [label: string, withheld: string[] | null, typeId: string | null, shown: boolean][] = [
  // Unreadable setting: fail closed.
  ['setting unreadable, no category', null, null, false],
  ['setting unreadable, a category', null, '5', false],
  ['setting unreadable, a listed category', null, '67', false],
  // Nothing withheld: every position is shown, also without a category id (Q71).
  ['nothing withheld, no category', [], null, true],
  ['nothing withheld, a category', [], '5', true],
  // A list: the category id must be known and not listed.
  ['list, no category (unknown)', WITHHELD, null, false],
  ['list, an unlisted id', WITHHELD, '999', true],
  ['list, a listed id', WITHHELD, '67', false],
  ['list, another listed id', WITHHELD, 'ab', false],
  // Ids match exactly: a case variant of a listed id is another id.
  ['list, a case variant of a listed id', WITHHELD, 'AB', true],
  ['list, an id with a space', WITHHELD, ' 67', true],
];

describe('locationShown (TypeScript copy)', () => {
  it.each(CASES)('%s', (_label, withheld, typeId, shown) => {
    expect(locationShown(withheld, typeId)).toBe(shown);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'locationShownSql agrees with locationShown on every case (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let db: Database;

    beforeAll(async () => {
      testDb = await createTestDatabase();
      db = createDatabase({ url: testDb.adminUrl, applicationName: 'test', poolMax: 1 });
    }, 120_000);
    afterAll(async () => {
      await db?.destroy();
      await testDb?.drop();
    });

    it.each(CASES)('%s', async (_label, withheld, typeId, shown) => {
      const settings = { withheldCategoryIds: withheld } as LiveSettings;
      const { rows } = await sql<{ shown: boolean }>`
        SELECT ${locationShownSql(settings, sql`${typeId}::text`)} AS shown`.execute(db);
      expect(rows[0]?.shown).toBe(shown);
      expect(rows[0]?.shown).toBe(locationShown(withheld, typeId));
    });
  },
);
