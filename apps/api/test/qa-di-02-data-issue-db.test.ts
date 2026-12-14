import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrate } from '@nexus/db/admin';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  cleanDataIssueText,
  dataIssueTextLength,
  dataIssueTextSchema,
  ROLE_CODES,
  type RoleCode,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryAccessDirectory } from '../src/common/auth/in-memory-access-directory.js';

/**
 * QA for DI-02 (migration 0021, ADR 0016; plan docs/sprints/Q64-data-issue.md section 3 and section 7 item 2).
 * Adds to db/test/data-issues.test.ts what it does not try:
 *   - a fuzz of cleanDataIssueText output against the real CHECKs (random Unicode with astral characters, lone
 *     surrogates, every Cc / Cf / Zl / Zp code point, combining runs, CRLF, length and line boundaries);
 *   - the resolution trigger as the API role in every transition, multi-row UPDATEs, and concurrent resolves;
 *   - concurrent read inserts (ON CONFLICT DO NOTHING) and read inserts while a resolve holds the row;
 *   - the settings guard with case, Unicode and white-space variants, upserts, DELETE and TRUNCATE;
 *   - the down guard with near-miss values and the documented PGOPTIONS route;
 *   - the role-permission seed against plan section 3 and the API's in-memory directory.
 * Lives in apps/api because it needs both @nexus/shared and a test database.
 */

const FROM_0021 = readdirSync(fileURLToPath(new URL('../../../db/migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0021_data_issue_reports');

/** The characters the 0021 CHECKs refuse (data_issue_description_text_chk), as a JS class. */
// Built from a string: a transformed regex literal may carry a raw U+2028, which ends a regex literal. It matches
// control characters on purpose (the CHECK's own class).
const DB_FORBIDDEN = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0001-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u206F\\uFEFF]',
  'u',
);

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

/** mulberry32: a small seeded PRNG, so a failing sample is reproducible from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const range = (a: number, b: number): string[] =>
  Array.from({ length: b - a + 1 }, (_, i) => String.fromCodePoint(a + i));

/** Every code point of a general category (whole Unicode range). */
function category(re: RegExp): string[] {
  const out: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    if (re.test(ch)) out.push(ch);
  }
  return out;
}

const CC = category(/^\p{Cc}$/u);
const CF = category(/^\p{Cf}$/u);
const ZLZP = ['\u2028', '\u2029'];
const ZS = category(/^\p{Zs}$/u);
const MARKS = [
  ...range(0x300, 0x36f),
  '\u0344', // decomposes to two marks under NFC (composition exclusion)
  '\u0F73',
  '\u0F75',
  '\u0F81',
  '\u0E31',
  '\u20DD',
  '\u{1d165}',
  '\u{1d16d}',
];
const ASTRAL = [
  '\u{1f600}',
  '\u{1f468}',
  '\u{1f3f4}',
  '\u{e0001}',
  '\u{e0041}',
  '\u{e0100}',
  '\u{e01ef}',
  '\u{1d173}',
  '\u{1d400}',
  '\u{10ffff}',
  '\u{f0000}',
  '\u{1bca0}',
  '\u{13430}',
  '\u{110bd}',
  '\u{20000}',
];
const LONE = ['\ud800', '\udbff', '\udc00', '\udfff', '\ud83d'];
const SPECIAL = ['שּׁ', '⫝̸', 'क़', 'གྷ', '\uFFFE', '\uFFFF', '\uFDD0', '�', '\u00AD', '\u034F'];
const PLAIN = [
  ...'abcdefghijklmnopqrstuvwxyz0123456789 .,-',
  '\n',
  '\r\n',
  '\r',
  '\t',
  'ب',
  'ة',
  '漢',
  'é',
  'e\u0301',
];
const DB_RANGES = [
  ...range(0x1, 0x9),
  ...range(0xb, 0x1f),
  ...range(0x7f, 0x9f),
  ...range(0x200b, 0x200f),
  ...range(0x2028, 0x202e),
  ...range(0x2060, 0x206f),
  '\uFEFF',
];

const POOLS: [number, string[]][] = [
  [40, PLAIN],
  [8, CC],
  [8, CF],
  [3, ZLZP],
  [4, ZS],
  [10, MARKS],
  [8, ASTRAL],
  [4, LONE],
  [5, SPECIAL],
  [6, DB_RANGES],
];
const POOL_TOTAL = POOLS.reduce((n, [w]) => n + w, 0);

function sample(r: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const shape = r();
  // Mostly short, some near the 1,000 code point and 4,000 code unit limits.
  const len =
    shape < 0.6
      ? Math.floor(r() * 60)
      : shape < 0.85
        ? Math.floor(r() * 400)
        : 900 + Math.floor(r() * 250);
  let s = '';
  for (let i = 0; i < len; i++) {
    let w = r() * POOL_TOTAL;
    let pool = POOLS[0]![1];
    for (const [weight, xs] of POOLS) {
      if (w < weight) {
        pool = xs;
        break;
      }
      w -= weight;
    }
    if (pool === MARKS && r() < 0.3) s += pick(MARKS).repeat(1 + Math.floor(r() * 12));
    else s += pick(pool);
  }
  return s;
}

describe.skipIf(testDatabaseAdminUrl === undefined)('QA DI-02: migration 0021 (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const suffix = randomBytes(4).toString('hex');
  const entraApi = `nexus_test_qadi_api_${suffix}`;
  const entraWorker = `nexus_test_qadi_wrk_${suffix}`;
  const roles = [entraApi, entraWorker];
  const projectA = randomUUID();
  const reporter = randomUUID();
  const resolver1 = randomUUID();
  const resolver2 = randomUUID();
  const reader = randomUUID();
  const open: pg.Client[] = [];

  const connect = async (role?: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    open.push(c);
    if (role) await c.query(`SET ROLE "${role}"`);
    return c;
  };
  const as = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = await connect(role);
    try {
      return await fn(c);
    } finally {
      await c.end();
      open.splice(open.indexOf(c), 1);
    }
  };
  const insertIssue = async (description = 'Fuel level looks wrong'): Promise<string> => {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO events.data_issue (project_id, context, description, reported_by)
       VALUES ($1, 'project', $2, $3) RETURNING id`,
      [projectA, description, reporter],
    );
    return r.rows[0]!.id;
  };
  const row = async (id: string) =>
    (
      await admin.query<{
        status: string;
        resolved_at: Date | null;
        resolved_by: string | null;
        resolution_note: string | null;
      }>(
        `SELECT status, resolved_at, resolved_by, resolution_note FROM events.data_issue WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${entraWorker}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`INSERT INTO core.project (id, name) VALUES ($1, 'QA DI project')`, [
      projectA,
    ]);
    const tenant = randomUUID();
    for (const u of [reporter, resolver1, resolver2, reader]) {
      await admin.query(
        `INSERT INTO access.app_user (id, entra_oid, tenant_id) VALUES ($1, $2, $3)`,
        [u, randomUUID(), tenant],
      );
    }
  });

  afterAll(async () => {
    for (const c of open) await c.end().catch(() => undefined);
    for (const r of roles) await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of roles)
        await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('cleanDataIssueText output against the database CHECKs (fuzz)', () => {
    /**
     * Inserts every text as a description AND resolves it with the same text as the note, as the Entra API member.
     * One statement per batch; on failure, bisects to the offending text and reports its code points.
     */
    const store = async (c: pg.Client, texts: string[]): Promise<void> => {
      const run = async (batch: string[]): Promise<void> => {
        await c.query('BEGIN');
        try {
          const ins = await c.query<{ id: string; description: string }>(
            `INSERT INTO events.data_issue (project_id, context, description, reported_by)
             SELECT $1, 'project', d, $2 FROM unnest($3::text[]) d RETURNING id, description`,
            [projectA, reporter, batch],
          );
          await c.query(
            `UPDATE events.data_issue SET status = 'resolved', resolved_by = $1, resolution_note = description
              WHERE id = ANY($2::uuid[])`,
            [resolver1, ins.rows.map((x) => x.id)],
          );
          // Round trip: the database keeps exactly what was sent.
          expect(ins.rows.map((x) => x.description).sort()).toEqual([...batch].sort());
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        }
      };
      const bisect = async (batch: string[]): Promise<void> => {
        try {
          await run(batch);
        } catch (e) {
          if (batch.length === 1) {
            const cps = [...batch[0]!].map((ch) => ch.codePointAt(0)!.toString(16)).join(' ');
            throw new Error(`refused by the database: [${cps}]: ${(e as Error).message}`);
          }
          const mid = batch.length >> 1;
          await bisect(batch.slice(0, mid));
          await bisect(batch.slice(mid));
        }
      };
      for (let i = 0; i < texts.length; i += 250) await bisect(texts.slice(i, i + 250));
    };

    it('every text the schema accepts (4,000 random samples) is accepted by both CHECKs, unchanged', async () => {
      const r = rng(0xd1_02);
      const accepted: string[] = [];
      let refused = 0;
      for (let i = 0; i < 4_000; i++) {
        const raw = sample(r);
        const parsed = dataIssueTextSchema().safeParse(raw);
        if (!parsed.success) {
          refused++;
          continue;
        }
        const v = parsed.data;
        expect(v, JSON.stringify(raw)).toBe(cleanDataIssueText(raw));
        expect(DB_FORBIDDEN.test(v), JSON.stringify(v)).toBe(false);
        // No lone surrogate: every UTF-16 unit is part of a whole code point.
        expect(
          Array.from(v).every((ch) => {
            const u = ch.charCodeAt(0);
            return ch.length === 2 || u < 0xd800 || u > 0xdfff;
          }),
          'lone surrogate',
        ).toBe(true);
        expect(dataIssueTextLength(v)).toBeGreaterThanOrEqual(1);
        expect(dataIssueTextLength(v)).toBeLessThanOrEqual(1_000);
        expect(v.split('\n').length).toBeLessThanOrEqual(20);
        accepted.push(v);
      }
      // The corpus exercises both outcomes.
      expect(accepted.length).toBeGreaterThan(1_000);
      expect(refused).toBeGreaterThan(100);
      await as(entraApi, (c) => store(c, accepted));
    }, 120_000);

    it('any non-empty cleaned text of at most 1,000 code points passes the CHECKs, whatever its line count', async () => {
      const r = rng(0xc1ea);
      const texts: string[] = [];
      for (let i = 0; i < 2_000; i++) {
        const v = cleanDataIssueText(sample(r));
        if (v !== '' && dataIssueTextLength(v) <= 1_000) texts.push(v);
      }
      expect(texts.length).toBeGreaterThan(1_000);
      await as(entraApi, (c) => store(c, texts));
    }, 120_000);

    it('every Cc, Cf, Zl and Zp code point is removed (LF kept, TAB a space, CR a LF), and the result is stored', async () => {
      const all = [...CC, ...CF, ...ZLZP];
      expect(CF.length).toBeGreaterThan(150);
      const texts: string[] = [];
      for (const ch of all) {
        const v = cleanDataIssueText(`a${ch}b`);
        const expected = ch === '\n' || ch === '\r' ? 'a\nb' : ch === '\t' ? 'a b' : 'ab';
        expect(v, ch.codePointAt(0)!.toString(16)).toBe(expected);
        texts.push(v);
      }
      await as(entraApi, (c) => store(c, texts));
    });

    it('every character the CHECK refuses is refused raw (23514) and removed by cleaning', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        for (const ch of DB_RANGES) {
          const raw = `a${ch}b`;
          const hex = ch.codePointAt(0)!.toString(16);
          expect(
            await sqlState(
              c.query(
                `INSERT INTO events.data_issue (project_id, context, description, reported_by) VALUES ($1, 'project', $2, $3)`,
                [projectA, raw, reporter],
              ),
            ),
            hex,
          ).toBe('23514');
          expect(
            await sqlState(
              c.query(
                `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = $3 WHERE id = $1`,
                [id, resolver1, raw],
              ),
            ),
            hex,
          ).toBe('23514');
          expect(DB_FORBIDDEN.test(cleanDataIssueText(raw)), hex).toBe(false);
        }
      });
    });

    it('boundaries: 1,000 and 1,001 code points (astral), 20 and 21 lines (CRLF), stored or refused alike', async () => {
      const schema = dataIssueTextSchema();
      const astral1000 = '\u{1f600}'.repeat(1_000);
      const astral1001 = '\u{1f600}'.repeat(1_001);
      const crlf20 = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\r\n');
      const crlf21 = Array.from({ length: 21 }, (_, i) => `line ${i}`).join('\r\n');
      const marks1000 = 'x\u0301\u0302\u0303'.repeat(250); // 1,000 code points, 1,000 UTF-16 units
      expect(schema.safeParse(astral1000).success).toBe(true);
      expect(schema.safeParse(astral1001).success).toBe(false);
      expect(schema.safeParse(crlf20).success).toBe(true);
      expect(schema.safeParse(crlf21).success).toBe(false);
      expect(schema.safeParse(`${crlf20}\r\n\r\n  `).success).toBe(true); // trailing blank lines are trimmed
      expect(schema.safeParse(marks1000).success).toBe(true);
      await as(entraApi, (c) =>
        store(c, [
          schema.parse(astral1000),
          schema.parse(crlf20),
          schema.parse(marks1000),
          cleanDataIssueText(crlf21), // the line rule is the API's alone: the database accepts 21 lines
        ]),
      );
      await as(entraApi, async (c) => {
        // char_length counts code points like the schema: 1,001 astral characters are refused by the database too.
        expect(
          await sqlState(
            c.query(
              `INSERT INTO events.data_issue (project_id, context, description, reported_by) VALUES ($1, 'project', $2, $3)`,
              [projectA, astral1001, reporter],
            ),
          ),
        ).toBe('23514');
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('resolution trigger as the API role', () => {
    it('open -> open: a no-op passes; adding a resolver or a note without the status is 42501', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        await c.query(`UPDATE events.data_issue SET status = 'open' WHERE id = $1`, [id]);
        await c.query(
          `UPDATE events.data_issue SET status = 'open', resolution_note = NULL, resolved_by = NULL WHERE id = $1`,
          [id],
        );
        expect(
          await sqlState(
            c.query(
              `UPDATE events.data_issue SET status = 'open', resolved_by = $2 WHERE id = $1`,
              [id, resolver1],
            ),
          ),
        ).toBe('42501');
        expect(
          await sqlState(
            c.query(`UPDATE events.data_issue SET resolution_note = 'x' WHERE id = $1`, [id]),
          ),
        ).toBe('42501');
      });
      expect(await row(id)).toEqual({
        status: 'open',
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      });
    });

    it('open -> resolved stamps the transaction time; without resolved_by, or with a note only, is 23514', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        expect(
          await sqlState(
            c.query(`UPDATE events.data_issue SET status = 'resolved' WHERE id = $1`, [id]),
          ),
        ).toBe('23514');
        expect(
          await sqlState(
            c.query(
              `UPDATE events.data_issue SET status = 'resolved', resolution_note = 'n' WHERE id = $1`,
              [id],
            ),
          ),
        ).toBe('23514');
        await c.query('BEGIN');
        const t = await c.query<{ t: Date }>(`SELECT now() AS t`);
        const u = await c.query<{ resolved_at: Date }>(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1 RETURNING resolved_at`,
          [id, resolver1],
        );
        await c.query('COMMIT');
        expect(u.rows[0]!.resolved_at.getTime()).toBe(t.rows[0]!.t.getTime());
      });
      expect(await row(id)).toMatchObject({
        status: 'resolved',
        resolved_by: resolver1,
        resolution_note: null,
      });
    });

    it('resolved -> resolved: identical values pass and keep resolved_at; a new resolver or note is 42501', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'Checked' WHERE id = $1`,
          [id, resolver1],
        );
        const before = await row(id);
        await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'Checked' WHERE id = $1`,
          [id, resolver1],
        );
        expect(await row(id)).toEqual(before);
        for (const [set, args] of [
          [`status = 'resolved', resolved_by = $2`, [id, resolver2]],
          [`resolution_note = 'Rewritten'`, [id]],
          [`status = 'resolved', resolution_note = NULL`, [id]],
          [`status = 'resolved', resolved_by = $2, resolution_note = 'Checked'`, [id, resolver2]],
        ] as const) {
          expect(
            await sqlState(c.query(`UPDATE events.data_issue SET ${set} WHERE id = $1`, [...args])),
            set,
          ).toBe('42501');
        }
        expect(await row(id)).toEqual(before);
      });
    });

    it('resolved -> open clears all three even when the same statement sends a resolver and a note', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'n' WHERE id = $1`,
          [id, resolver1],
        );
        await c.query(
          `UPDATE events.data_issue SET status = 'open', resolved_by = $2, resolution_note = 'kept?' WHERE id = $1`,
          [id, resolver2],
        );
      });
      expect(await row(id)).toEqual({
        status: 'open',
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      });
    });

    it('an unknown status is refused by the CHECK (23514), whatever the resolution columns say', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        for (const s of ['closed', 'RESOLVED', 'Open', ' open', '']) {
          expect(
            await sqlState(
              c.query(`UPDATE events.data_issue SET status = $2 WHERE id = $1`, [id, s]),
            ),
            s,
          ).toBe('23514');
        }
      });
    });

    it('multi-row: resolving a mix fails as a whole (42501) when one row was resolved by someone else', async () => {
      const a = await insertIssue();
      const b = await insertIssue();
      const c2 = await insertIssue();
      await admin.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
        [c2, resolver2],
      );
      const before = await Promise.all([a, b, c2].map(row));
      await as(entraApi, async (c) => {
        expect(
          await sqlState(
            c.query(
              `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = ANY($1::uuid[])`,
              [[a, b, c2], resolver1],
            ),
          ),
        ).toBe('42501');
        expect(await Promise.all([a, b, c2].map(row))).toEqual(before);
        // Compare-and-set (WHERE status = 'open') resolves only the open ones.
        const u = await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = ANY($1::uuid[]) AND status = 'open'`,
          [[a, b, c2], resolver1],
        );
        expect(u.rowCount).toBe(2);
        // A multi-row reopen clears every row, whoever resolved it.
        await c.query(`UPDATE events.data_issue SET status = 'open' WHERE id = ANY($1::uuid[])`, [
          [a, b, c2],
        ]);
      });
      for (const id of [a, b, c2])
        expect(await row(id)).toEqual({
          status: 'open',
          resolved_at: null,
          resolved_by: null,
          resolution_note: null,
        });
    });

    it('a CASE update that resolves one row and reopens another in one statement follows each row', async () => {
      const a = await insertIssue();
      const b = await insertIssue();
      await admin.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2, resolution_note = 'x' WHERE id = $1`,
        [b, resolver2],
      );
      await as(entraApi, (c) =>
        c.query(
          `UPDATE events.data_issue
              SET status = CASE WHEN id = $1 THEN 'resolved' ELSE 'open' END,
                  resolved_by = CASE WHEN id = $1 THEN $3::uuid ELSE resolved_by END
            WHERE id IN ($1, $2)`,
          [a, b, resolver1],
        ),
      );
      expect(await row(a)).toMatchObject({ status: 'resolved', resolved_by: resolver1 });
      expect(await row(b)).toEqual({
        status: 'open',
        resolved_at: null,
        resolved_by: null,
        resolution_note: null,
      });
    });

    it('two resolvers at once: the loser re-checks the committed row and gets 42501 (DI-04 must use compare-and-set)', async () => {
      const id = await insertIssue();
      const c1 = await connect(entraApi);
      const c2 = await connect(entraApi);
      await c1.query('BEGIN');
      await c1.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
        [id, resolver1],
      );
      const second = sqlState(
        c2.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
          [id, resolver2],
        ),
      );
      await new Promise((r) => setTimeout(r, 300)); // c2 now waits on c1's row lock
      await c1.query('COMMIT');
      expect(await second).toBe('42501');
      // With WHERE status = 'open' the second resolver updates nothing instead of failing.
      const id2 = await insertIssue();
      await c1.query('BEGIN');
      await c1.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
        [id2, resolver1],
      );
      const cas = c2.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1 AND status = 'open'`,
        [id2, resolver2],
      );
      await new Promise((r) => setTimeout(r, 300));
      await c1.query('COMMIT');
      expect((await cas).rowCount).toBe(0);
      expect(await row(id2)).toMatchObject({ resolved_by: resolver1 });
    });

    it('a resolve whose transaction began before the report was inserted fails resolved_after_report (23514)', async () => {
      // resolved_at = now() is the resolving transaction's start, reported_at the inserting one's. A long API
      // transaction that resolves a report inserted after it began is refused. Documented behaviour (Info).
      const c1 = await connect(entraApi);
      await c1.query('BEGIN');
      await c1.query('SELECT now()');
      await new Promise((r) => setTimeout(r, 20));
      const id = await insertIssue();
      expect(
        await sqlState(
          c1.query(
            `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
            [id, resolver1],
          ),
        ),
      ).toBe('23514');
      await c1.query('ROLLBACK');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('read rows under concurrency', () => {
    it('20 concurrent ON CONFLICT DO NOTHING inserts of one (user, report) store exactly one row, none fails', async () => {
      const id = await insertIssue();
      const clients = await Promise.all(Array.from({ length: 20 }, () => connect(entraApi)));
      const results = await Promise.all(
        clients.map((c) =>
          c.query(
            `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)
             ON CONFLICT (user_id, data_issue_id) DO NOTHING RETURNING read_at`,
            [reader, id],
          ),
        ),
      );
      expect(results.reduce((n, r) => n + (r.rowCount ?? 0), 0)).toBe(1);
      const n = await admin.query(
        `SELECT count(*)::int AS n FROM events.data_issue_read WHERE data_issue_id = $1`,
        [id],
      );
      expect(n.rows[0].n).toBe(1);
      for (const c of clients) await c.end();
      for (const c of clients) open.splice(open.indexOf(c), 1);
    });

    const bulk = async (n: number): Promise<string[]> => {
      const r = await admin.query<{ id: string }>(
        `INSERT INTO events.data_issue (project_id, context, description, reported_by)
         SELECT $1, 'project', 'bulk ' || g, $2 FROM generate_series(1, $3::int) g RETURNING id`,
        [projectA, reporter, n],
      );
      return r.rows.map((x) => x.id);
    };
    const markAll = (c: pg.Client, ids: string[], order: 'ASC' | 'DESC') =>
      c.query(
        `INSERT INTO events.data_issue_read (user_id, data_issue_id)
         SELECT $1, id FROM unnest($2::uuid[]) id ORDER BY id ${order}
         ON CONFLICT DO NOTHING`,
        [reader, ids],
      );

    it('two concurrent "mark all" inserts in the same order over 300 reports mark each once (sum = 300)', async () => {
      const ids = await bulk(300);
      const [c1, c2] = await Promise.all([connect(entraApi), connect(entraApi)]);
      const [r1, r2] = await Promise.all([markAll(c1!, ids, 'ASC'), markAll(c2!, ids, 'ASC')]);
      expect((r1.rowCount ?? 0) + (r2.rowCount ?? 0)).toBe(300);
    });

    it('in opposite orders they can deadlock (40P01): DI-04 must insert read rows in one fixed order (Info)', async () => {
      // Seen on the first QA run (2026-12-14). Not a 0021 defect: the primary key is the only arbiter, and two
      // speculative inserts that meet in opposite orders deadlock. A retry completes the work.
      const ids = await bulk(300);
      const [c1, c2] = await Promise.all([connect(entraApi), connect(entraApi)]);
      const results = await Promise.allSettled([
        markAll(c1!, ids, 'ASC'),
        markAll(c2!, ids, 'DESC'),
      ]);
      const failed = results.filter((r) => r.status === 'rejected');
      for (const f of failed) expect((f as PromiseRejectedResult).reason.code).toBe('40P01');
      if (failed.length > 0) await markAll(c1!, ids, 'ASC');
      const n = await admin.query(
        `SELECT count(*)::int AS n FROM events.data_issue_read WHERE user_id = $1 AND data_issue_id = ANY($2::uuid[])`,
        [reader, ids],
      );
      expect(n.rows[0].n).toBe(300);
    });

    it('ON CONFLICT DO UPDATE (re-stamping read_at) is refused to the API (42501)', async () => {
      const id = await insertIssue();
      await as(entraApi, async (c) => {
        await c.query(
          `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)`,
          [reader, id],
        );
        expect(
          await sqlState(
            c.query(
              `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)
               ON CONFLICT (user_id, data_issue_id) DO UPDATE SET read_at = now()`,
              [reader, id],
            ),
          ),
        ).toBe('42501');
        expect(
          await sqlState(
            c.query(
              `INSERT INTO events.data_issue (project_id, context, description, reported_by) VALUES ($1, 'project', 'x', $2)
               ON CONFLICT (id) DO UPDATE SET description = 'rewritten'`,
              [projectA, reporter],
            ),
          ),
        ).toBe('42501');
      });
    });

    it('a read insert does not wait for a resolve that holds the report row (FK KEY SHARE vs NO KEY UPDATE)', async () => {
      const id = await insertIssue();
      const [c1, c2] = await Promise.all([connect(entraApi), connect(entraApi)]);
      await c1!.query('BEGIN');
      await c1!.query(
        `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
        [id, resolver1],
      );
      await c2!.query(`SET lock_timeout = '2s'`);
      await c2!.query(
        `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)`,
        [reader, id],
      );
      await c1!.query('COMMIT');
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('settings guard variants (data_issue.*)', () => {
    const KEYS = [
      'DATA_ISSUE.MAX_PER_USER_PER_HOUR',
      'Data_Issue.max_per_user_per_day',
      'data_issue.max_per_user_per_hour\u00A0',
      '\u3000data_issue.max_per_user_per_hour',
      'data_issue.max_per_user_per_hour\n',
      'data_issue\u200B.max_per_user_per_hour',
      'data\u200D_issue.max_per_user_per_hour',
      '\uFEFFdata_issue.unread_window_days',
      'ｄａｔａ_issue.max_per_user_per_hour',
      'data_İssue.max_per_user_per_hour',
      'data_ıssue.max_per_user_per_hour',
      'data-issue.max_per_user_per_hour',
      'dataissue.max_per_user_per_hour',
      'data%issue.x',
      'data_issue.',
      'data_issue',
      'data_issue.max_per_user_per_hour\u0301',
      'data_issue.max_per_user_per_hour'.normalize('NFD'),
    ];

    it.each(['nexus_api', 'entra api member'])(
      'refuses %s every variant key on INSERT (42501)',
      async (who) => {
        const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
        await as(role, async (c) => {
          for (const key of KEYS) {
            expect(
              await sqlState(
                c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '1000')`, [key]),
              ),
              JSON.stringify(key),
            ).toBe('42501');
          }
        });
        const n = await admin.query(
          `SELECT count(*)::int AS n FROM core.setting WHERE key ILIKE '%issue%'`,
        );
        expect(n.rows[0].n).toBe(3);
      },
    );

    it.each(['nexus_api', 'entra api member'])(
      'refuses %s an upsert, a no-op UPDATE, DELETE and TRUNCATE (42501)',
      async (who) => {
        const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
        await as(role, async (c) => {
          for (const sql of [
            `INSERT INTO core.setting (key, value) VALUES ('data_issue.max_per_user_per_hour', '100')
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            `INSERT INTO core.setting (key, value) VALUES ('data_issue.max_per_user_per_hour', '100') ON CONFLICT DO NOTHING`,
            `UPDATE core.setting SET value = value WHERE key = 'data_issue.max_per_user_per_hour'`,
            `UPDATE core.setting SET value = '100', updated_at = now() WHERE key LIKE 'data_issue.%'`,
            `UPDATE core.setting SET key = 'x' WHERE key = 'data_issue.max_per_user_per_hour'`,
            `DELETE FROM core.setting WHERE key LIKE 'data_issue.%'`,
            `TRUNCATE core.setting`,
          ]) {
            expect(await sqlState(c.query(sql)), sql).toBe('42501');
          }
        });
        const r = await admin.query<{ key: string; value: number }>(
          `SELECT key, value FROM core.setting WHERE key LIKE 'data\\_issue.%' ORDER BY key`,
        );
        expect(r.rows).toEqual([
          { key: 'data_issue.max_per_user_per_day', value: 30 },
          { key: 'data_issue.max_per_user_per_hour', value: 10 },
          { key: 'data_issue.unread_window_days', value: 30 },
        ]);
      },
    );

    it('a key that only looks like data_issue (Unicode) still falls to the allowlist and is refused', async () => {
      await as(entraApi, async (c) => {
        await expect(
          c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '5')`, [
            'data_issue\u200B.max_per_user_per_hour',
          ]),
        ).rejects.toThrow(/deploy-only: the API role may not write it \(docs\/06 section 8, Q53\)/);
        await expect(
          c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '5')`, ['\u3000DATA_issue.x']),
        ).rejects.toThrow(/deploy-only/);
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('worker', () => {
    it('has no table or column privilege on either table, and cannot reach them through a function', async () => {
      const r = await admin.query(
        `SELECT count(*)::int AS n FROM information_schema.column_privileges
          WHERE grantee IN ('nexus_worker', $1) AND table_schema = 'events' AND table_name IN ('data_issue', 'data_issue_read')`,
        [entraWorker],
      );
      expect(r.rows[0].n).toBe(0);
      await as(entraWorker, async (c) => {
        for (const sql of [
          `SELECT id FROM events.data_issue LIMIT 1`,
          `SELECT 1 FROM events.data_issue_read LIMIT 1`,
          `SELECT count(*) FROM ONLY events.data_issue`,
          `COPY events.data_issue TO STDOUT`,
          `SELECT * FROM events.data_issue FOR KEY SHARE`,
        ]) {
          expect(await sqlState(c.query(sql)), sql).toBe('42501');
        }
      });
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('role-permission seed', () => {
    const PLAN: Record<string, RoleCode[]> = {
      'data_issue.report': ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'],
      'data_issue.read': ['admin', 'leadership', 'project_manager'],
      'data_issue.resolve': ['admin', 'leadership', 'project_manager'],
    };

    it('matches plan section 3 exactly', async () => {
      const r = await admin.query<{ permission_key: string; roles: string[] }>(
        `SELECT permission_key, array_agg(role_code::text ORDER BY role_code) AS roles FROM access.role_permission
          WHERE permission_key LIKE 'data\\_issue.%' GROUP BY 1 ORDER BY 1`,
      );
      expect(Object.fromEntries(r.rows.map((x) => [x.permission_key, x.roles]))).toEqual(
        Object.fromEntries(Object.entries(PLAN).map(([k, v]) => [k, [...v].sort()])),
      );
    });

    it('the API in-memory directory (tests) grants exactly what the database grants, for every role', async () => {
      const r = await admin.query<{ role_code: RoleCode; keys: string[] }>(
        `SELECT role_code, array_agg(permission_key ORDER BY permission_key) AS keys FROM access.role_permission GROUP BY 1`,
      );
      const fromDb = Object.fromEntries(r.rows.map((x) => [x.role_code, x.keys]));
      const dir = new InMemoryAccessDirectory();
      for (const role of ROLE_CODES) {
        const oid = randomUUID();
        dir.assignUserRole(oid, role);
        const ctx = await dir.loadAccess(dir.ensureUser(oid).id, []);
        expect([...ctx.permissions].sort(), role).toEqual(fromDb[role]);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  describe('down guard', () => {
    it('refuses near-miss values, accepts the documented PGOPTIONS route, and up restores the grants', async () => {
      const fresh = await createTestDatabase();
      const c = new pg.Client({ connectionString: fresh.adminUrl });
      const tableExists = async (): Promise<boolean> =>
        (await c.query(`SELECT to_regclass('events.data_issue') IS NOT NULL AS x`)).rows[0].x;
      const down = (url = fresh.adminUrl): Promise<unknown> =>
        migrate({ url, direction: 'down', count: FROM_0021.length, confirmDatabase: fresh.name });
      try {
        await c.connect();
        const p = randomUUID();
        const u = randomUUID();
        await c.query(`INSERT INTO core.project (id, name) VALUES ($1, 'Lossy down QA')`, [p]);
        await c.query(
          `INSERT INTO access.app_user (id, entra_oid, tenant_id) VALUES ($1, $2, $3)`,
          [u, randomUUID(), randomUUID()],
        );
        const id = (
          await c.query<{ id: string }>(
            `INSERT INTO events.data_issue (project_id, context, description, reported_by)
             VALUES ($1, 'project', 'Keep me', $2) RETURNING id`,
            [p, u],
          )
        ).rows[0]!.id;
        // A resolved report counts too.
        await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_by = $2 WHERE id = $1`,
          [id, u],
        );
        for (const v of ['21', '0021 ', ' 0021', 'true', 'on', '0022', '00210', '*']) {
          await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '${v}'`);
          await expect(down(), v).rejects.toThrow(/would drop every data issue report/);
          expect(await tableExists(), v).toBe(true);
        }
        await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.allow_lossy_down`);
        // The header's PGOPTIONS route, as a connection option.
        const url = new URL(fresh.adminUrl);
        url.searchParams.set('options', '-c nexus.allow_lossy_down=0021');
        await down(url.toString());
        expect(await tableExists()).toBe(false);
        const perms = await c.query(
          `SELECT count(*)::int AS n FROM access.permission WHERE key LIKE 'data\\_issue.%'`,
        );
        expect(perms.rows[0].n).toBe(0);
        await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
        expect(await tableExists()).toBe(true);
        const g = await c.query(
          `SELECT has_table_privilege('nexus_worker', 'events.data_issue', 'SELECT') AS w,
                  has_column_privilege('nexus_api', 'events.data_issue', 'description', 'UPDATE') AS d,
                  has_column_privilege('nexus_api', 'events.data_issue', 'status', 'UPDATE') AS s`,
        );
        expect(g.rows[0]).toEqual({ w: false, d: false, s: true });
      } finally {
        await c.end();
        await fresh.drop();
      }
    }, 180_000);
  });
});
