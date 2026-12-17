import { describe, expect, it } from 'vitest';
import { SERVER_WIDE_ALLOW_LIST } from '../src/admin/server-wide-allow-list.js';
import {
  findServerWide,
  findServerWideInTypeScript,
  serverWideProblems,
} from '../src/admin/server-wide.js';

const texts = (sql: string): string[] => findServerWide(sql).map((s) => s.text);

describe('db:check refuses server-wide statements (Q73)', () => {
  it('the files in db/ have only allowed ones, and every allow-list entry is still needed', () => {
    expect(serverWideProblems()).toEqual([]);
    for (const a of SERVER_WIDE_ALLOW_LIST) expect(a.reason.length).toBeGreaterThan(20);
  });

  it.each([
    'CREATE ROLE x',
    'ALTER ROLE nexus_api SUPERUSER',
    'DROP ROLE IF EXISTS x',
    'CREATE USER x',
    'ALTER USER x PASSWORD NULL',
    'DROP USER x',
    'ALTER GROUP g ADD USER x',
    'GRANT nexus_migrator TO nexus_api',
    'GRANT a, "b" TO c WITH ADMIN OPTION',
    'REVOKE nexus_api FROM nexus_api_local',
    'REVOKE ADMIN OPTION FOR a FROM b',
    'ALTER DEFAULT PRIVILEGES FOR ROLE nexus_api GRANT SELECT ON TABLES TO x',
    'ALTER DEFAULT PRIVILEGES FOR USER nexus_api GRANT SELECT ON TABLES TO x',
    "ALTER SYSTEM SET work_mem = '1GB'",
    'CREATE DATABASE x',
    'ALTER DATABASE nexus SET work_mem = 1',
    'DROP DATABASE nexus',
    "CREATE TABLESPACE t LOCATION '/x'",
    'DROP TABLESPACE t',
    'DROP OWNED BY nexus_api CASCADE',
    'REASSIGN OWNED BY nexus_api TO x',
    'GRANT CONNECT, TEMPORARY ON DATABASE nexus TO x',
    'REVOKE ALL ON DATABASE nexus FROM PUBLIC',
    'REVOKE GRANT OPTION FOR CREATE ON DATABASE nexus FROM x',
    'GRANT CREATE ON TABLESPACE t TO x',
    'GRANT SET ON PARAMETER work_mem TO x',
    'CREATE USER mapping',
    'CREATE USER mapping SUPERUSER',
    'DROP USER mapping',
  ])('finds: %s', (sql) => {
    expect(findServerWide(`SELECT 1;\n\n  ${sql};\nSELECT 2`)).toHaveLength(1);
    expect(findServerWide(`SELECT 1;\n\n  ${sql};`)[0]!.line).toBe(3);
  });

  it.each([
    ['case', 'cReAtE rOlE x'],
    ['line breaks', 'CREATE\r\n\n\tROLE\n  x'],
    ['a comment between the words', 'CREATE /* not a /* nested */ role */ ROLE -- really\n x'],
    ['a line comment between the words', 'CREATE -- TABLE\nROLE x'],
    ['no space after a comment', 'CREATE/**/ROLE/**/x'],
    ['a carriage return that ends a line comment', '-- harmless\rCREATE ROLE x'],
  ])('evasion by %s', (_name, sql) => {
    expect(texts(sql)).toEqual(['create role x']);
  });

  it.each([
    ['a DO block', 'DO $$ BEGIN IF true THEN CREATE ROLE x; END IF; END $$;'],
    ['a DO block with a tag and a language', 'DO LANGUAGE plpgsql $do$ BEGIN CREATE ROLE x; END $do$'],
    ['a DO block in plain quotes', "DO 'BEGIN CREATE ROLE x; END'"],
    ['a function body', 'CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN CREATE ROLE x; END $f$'],
    ['EXECUTE', "DO $$ BEGIN EXECUTE 'CREATE ROLE x'; END $$"],
    ['EXECUTE of a dollar string', 'DO $$ BEGIN EXECUTE $q$CREATE ROLE x$q$; END $$'],
    ['EXECUTE of joined strings', "DO $$ BEGIN EXECUTE 'CREATE RO' || 'LE x'; END $$"],
    ['EXECUTE of an escape string', "DO $$ BEGIN EXECUTE E'CREATE\\nROLE\\x20x'; END $$"],
    ['a variable', "DO $$ DECLARE s text; BEGIN s := 'CREATE ROLE x'; EXECUTE s; END $$"],
    ['a DO block inside EXECUTE', "DO $$ BEGIN EXECUTE 'DO $x$ BEGIN CREATE ROLE x; END $x$'; END $$"],
  ])('dynamic SQL: %s', (_name, sql) => {
    expect(texts(sql)).toEqual(['create role x']);
  });

  it('EXECUTE format(), with the words in the format or in its arguments', () => {
    const body = (s: string) => `DO $$\nBEGIN\n  ${s};\nEND $$;`;
    expect(findServerWide(body("EXECUTE format('GRANT %I TO %I', a, b)"))).toEqual([
      { line: 3, text: 'grant %i to %i' },
    ]);
    expect(texts(body("EXECUTE format('%s %s', 'DROP', 'ROLE x')"))).toEqual(['drop role x']);
    expect(texts(body("EXECUTE format('DROP %s x', kind)"))).toEqual(['drop %s x']);
    expect(texts(body("EXECUTE format('DROP %1$s x', kind)"))).toEqual(['drop %1$s x']);
    expect(texts(body("EXECUTE format('GRANT ALL ON DATABASE %I TO x', d)"))).toHaveLength(1);
    expect(texts(body("EXECUTE format('ALTER SYSTEM SET %I = %L', a, b)"))).toHaveLength(1);
  });

  it.each([
    ['comments', '-- CREATE ROLE x;\n/* DROP ROLE x; /* GRANT a TO b; */ */ SELECT 1'],
    ['strings', "INSERT INTO t VALUES ('CREATE ROLE x', $$DROP DATABASE y$$, 'it''s; GRANT a TO b')"],
    ['a COMMENT', "COMMENT ON TABLE t IS 'GRANT a TO b'"],
    ['strings of a body without EXECUTE', "DO $$ BEGIN PERFORM f('CREATE ROLE x'); END $$"],
    ['the text of an error', "DO $$ BEGIN EXECUTE 'SELECT 1'; RAISE EXCEPTION 'CREATE ROLE x first'; END $$"],
    ['grants on objects', 'GRANT SELECT, UPDATE (a) ON t TO nexus_api; REVOKE ALL ON SCHEMA s FROM PUBLIC'],
    ['grant options', 'REVOKE GRANT OPTION FOR SELECT ON t FROM x; GRANT SELECT ON t TO x WITH GRANT OPTION'],
    ['default privileges of the current role', 'ALTER DEFAULT PRIVILEGES IN SCHEMA s REVOKE ALL ON TABLES FROM x'],
    ['tables with such names', 'CREATE TABLE access.role (a int); ALTER TABLE access.role ADD b int; DROP TABLE "user"'],
    ['quoted names', 'ALTER TABLE t DROP "role"'],
    [
      'user mappings',
      'CREATE USER MAPPING IF NOT EXISTS FOR x SERVER s; ALTER USER MAPPING FOR x SERVER s OPTIONS (a $$1$$); DROP USER MAPPING FOR x SERVER s',
    ],
    ['a column named owned', 'ALTER TABLE t DROP owned'],
    ['changes of the session role, when they are not asked for', 'SET ROLE x; RESET ROLE'],
  ])('ignores %s', (_name, sql) => {
    expect(texts(sql)).toEqual([]);
  });

  it.each([
    ['RESET ROLE', 'reset role'],
    ['set local role NONE', 'set local role none'],
    ['SET SESSION ROLE x', 'set session role x'],
    ["SET SESSION AUTHORIZATION 'x'", "set session authorization 'x'"],
    ['SET LOCAL SESSION AUTHORIZATION x', 'set local session authorization x'],
    ['RESET SESSION AUTHORIZATION', 'reset session authorization'],
    ['DO $$ BEGIN RESET ROLE; END $$', 'reset role'],
    ["DO $$ BEGIN EXECUTE 'SET ROLE x'; END $$", 'set role x'],
  ])('migrations, roles.sql and schema.sql may not change the session role: %s', (sql, text) => {
    for (const file of ['migrations/0099_x.sql', 'roles.sql', 'schema.sql']) {
      expect(serverWideProblems({ [file]: `SELECT 1;\n${sql};` }, [])[0]).toBe(
        `db/${file}:2: server-wide statement not on the allow-list: ${text}`,
      );
    }
    expect(serverWideProblems({ 'seeds/x.sql': sql }, [])).toEqual([]); // a seed may go back to the administrator
  });

  it('a column named role and other settings are no change of the session role', () => {
    const sql =
      "UPDATE t SET role = 'x'; INSERT INTO t VALUES (1) ON CONFLICT (a) DO UPDATE SET role = 'x'; SET LOCAL lock_timeout = '5s'; RESET ALL";
    expect(findServerWide(sql, true)).toEqual([]);
  });

  it('a file of another type in migrations/ or seeds/ is refused: it could run and is not read', () => {
    const files = Object.fromEntries(
      ['migrations/1.sql', 'migrations/2.ts', 'migrations/3.js', 'seeds/a.sql', 'seeds/b.ts', 'seeds/c.psql', 'seeds/d'].map(
        (f) => [f, ''],
      ),
    );
    expect(serverWideProblems(files, []).map((p) => p.slice(0, p.indexOf(',')))).toEqual([
      'db/migrations/2.ts: not a .sql file',
      'db/migrations/3.js: not a .sql file',
      'db/seeds/c.psql: not a .sql or .ts file',
      'db/seeds/d: not a .sql or .ts file',
    ]);
  });

  it('reads the strings of a TypeScript seed, not its comments', () => {
    const source =
      "// `CREATE ROLE a`\nconst x = 'plain';\nawait c.query(`SELECT 1;\n  DROP ROLE ${name}`);\nawait c.query('CREATE DATABASE d');";
    expect(findServerWideInTypeScript(source).map((s) => [s.line, s.text.slice(0, 15)])).toEqual([
      [4, 'drop role $ { n'],
      [5, 'create database'],
    ]);
  });

  it('the report names the file and the line; an entry covers one exact statement in one file', () => {
    const allowed = [{ file: 'roles.sql', statement: 'create role x', reason: 'test' }];
    const ok = { 'roles.sql': 'CREATE ROLE x;' };
    expect(serverWideProblems(ok, allowed)).toEqual([]);
    const bad = serverWideProblems(
      { ...ok, 'migrations/0099_x.sql': 'SELECT 1;\nCREATE ROLE x;', 'seeds/a.sql': 'ALTER ROLE x LOGIN' },
      allowed,
    );
    expect(bad[0]).toBe(
      'db/migrations/0099_x.sql:2: server-wide statement not on the allow-list: create role x',
    );
    expect(bad[1]).toBe('db/seeds/a.sql:1: server-wide statement not on the allow-list: alter role x login');
    expect(bad.join('\n')).toContain('db/src/admin/server-wide-allow-list.ts');
    // A changed statement needs a new look, and its old entry goes.
    const changed = serverWideProblems({ 'roles.sql': 'CREATE ROLE x SUPERUSER;' }, allowed);
    expect(changed[0]).toContain('create role x superuser');
    expect(changed.at(-1)).toContain('remove the entry: create role x');
  });
});
