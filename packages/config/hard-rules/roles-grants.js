// The table privileges that remove rows (DELETE, TRUNCATE), read from the text of `db/roles.sql` (P2-26, review M2).
//
// CLAUDE.md hard rule 8 says synced rows are never deleted. `db/roles.sql` is the one place that may let a role
// delete rows, so it is the one list of what may be deleted: every table it gives DELETE or TRUNCATE is a table
// whose rows are not synced, and every other table is a synced one (Q743). Two tests read this list and nothing else:
//   - db/test/hardening.test.ts checks that the migrated database gives exactly these privileges, no more and no
//     fewer, over every schema (so a grant that is not in this file, or one this parser misreads, fails there);
//   - packages/config/test/hard-rules.guard.test.ts checks that no source file deletes rows of another table.
// Apart from partition retention (`core.drop_partitions_before`, docs/06 section 14a), which drops whole old
// partitions as their owner and is no privilege of a role.
//
// The parser fails closed: a GRANT it cannot read and that may remove rows (`ALL`, `ALL TABLES IN SCHEMA`, a GRANT
// inside any dollar-quoted body, such as a DO block) throws, so the list can never be shorter than the file.

/** @param {string} sql */
function withoutComments(sql) {
  return sql.replace(/--[^\n]*/g, '');
}

const REMOVES_ROWS = /\b(DELETE|TRUNCATE|ALL)\b/i;

/**
 * Every (role, table, privilege) of `db/roles.sql` with privilege DELETE or TRUNCATE, sorted.
 * @param {string} sql the text of db/roles.sql
 * @returns {{ role: string, table: string, privilege: 'DELETE' | 'TRUNCATE' }[]}
 */
export function deleteGrants(sql) {
  const text = withoutComments(sql);
  /** @type {{ role: string, table: string, privilege: 'DELETE' | 'TRUNCATE' }[]} */
  const grants = [];
  // A DO block (or any dollar-quoted body, `$$…$$` or tagged `$tag$…$tag$`) runs SQL from strings: a grant there
  // would not be read below.
  const DOLLAR_BODY = /\$(\w*)\$[\s\S]*?\$\1\$/g;
  for (const block of text.matchAll(DOLLAR_BODY)) {
    if (/\bGRANT\b/i.test(block[0])) {
      throw new Error(
        `db/roles.sql grants inside a dollar-quoted body (a DO block or a function), which this parser cannot read: ${block[0].slice(0, 80)}`,
      );
    }
  }
  const outside = text.replace(DOLLAR_BODY, ' ');
  for (const raw of outside.split(';')) {
    const statement = raw.replace(/\s+/g, ' ').trim();
    if (!/^GRANT\b/i.test(statement)) continue;
    const m = /^GRANT (.+?) ON (.+?) TO (.+?)(?: WITH GRANT OPTION)?$/i.exec(statement);
    if (!m) throw new Error(`db/roles.sql: a GRANT this parser cannot read: ${statement}`);
    const privileges = (m[1] ?? '')
      .replace(/\([^)]*\)/g, '')
      .split(',')
      .map((p) => p.trim().toUpperCase());
    const target = (m[2] ?? '').trim();
    if (
      /^(SCHEMA|FUNCTION|ALL FUNCTIONS|SEQUENCE|ALL SEQUENCES|DATABASE|LANGUAGE|TYPE|DOMAIN)\b/i.test(
        target,
      )
    )
      continue;
    if (!privileges.some((p) => REMOVES_ROWS.test(p))) continue;
    if (privileges.some((p) => /^ALL\b/.test(p)) || /^ALL TABLES\b/i.test(target)) {
      throw new Error(
        `db/roles.sql: name the tables and the privileges of a grant that may remove rows: ${statement}`,
      );
    }
    const tables = target
      .replace(/^TABLE /i, '')
      .split(',')
      .map((t) => t.trim().replace(/"/g, ''));
    const roles = (m[3] ?? '').split(',').map((r) => r.trim());
    for (const privilege of /** @type {const} */ (['DELETE', 'TRUNCATE'])) {
      if (!privileges.includes(privilege)) continue;
      for (const table of tables) {
        if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(table)) {
          throw new Error(
            `db/roles.sql: give a grant that may remove rows a schema.table name: ${table}`,
          );
        }
        for (const role of roles) grants.push({ role, table, privilege });
      }
    }
  }
  const key = (/** @type {{ role: string, table: string, privilege: string }} */ g) =>
    `${g.role} ${g.privilege} ${g.table}`;
  return grants.sort((a, b) => key(a).localeCompare(key(b)));
}

/**
 * The tables some role may remove rows of: the tables that hold no synced rows (Q743).
 * @param {string} sql the text of db/roles.sql
 * @returns {Set<string>}
 */
export function deletableTables(sql) {
  return new Set(deleteGrants(sql).map((g) => g.table));
}
