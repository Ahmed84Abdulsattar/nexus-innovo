import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DB_ROOT } from '../src/admin/paths.js';
import { SERVER_WIDE_ALLOW_LIST } from '../src/admin/server-wide-allow-list.js';
import {
  findServerWide,
  findServerWideInTypeScript,
  readFiles,
  repositoryServerWideProblems,
  serverWideProblems,
} from '../src/admin/server-wide.js';

const texts = (sql: string): string[] => findServerWide(sql).map((s) => s.text);

/** What the final stage of db/Dockerfile copies that is not from `db/`: tini and the built package (pnpm deploy). */
const KNOWN_OTHER_SOURCES = ['/usr/bin/tini-static', '/out/package.json', '/out/node_modules', '/out/dist'];

/**
 * The COPY lines of the final stage of a Dockerfile like db/Dockerfile, as `from` (a path below `db/`) and `to`.
 * It fails closed: a line it does not fully understand throws, so that no file can get into the image without
 * `copyAsTheImage` putting it in front of the guard. Every COPY must be `COPY --from=build <sources> <to>`, and every
 * source either a plain path below `/repo/db/` or one of KNOWN_OTHER_SOURCES. ADD is refused: it reads the build context.
 * So are an `# escape=` directive (it changes what ends a line), a final stage built on an earlier stage (its files
 * come without a COPY) and a destination with a `..` part.
 */
function finalStageDbCopies(dockerfileText: string): { from: string; to: string }[] {
  if (/^\s*#\s*escape\s*=/im.test(dockerfileText)) {
    throw new Error('A `# escape=` directive is not allowed: this reader knows only the backslash.');
  }
  // Comment lines go first, as Docker does it: one inside a continued instruction does not end it.
  const text = dockerfileText
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const lines = text.replace(/\\\n/g, ' ').split('\n');
  const start = lines.findLastIndex((l) => /^\s*FROM\s/i.test(l));
  if (start < 0) throw new Error('The Dockerfile has no FROM line.');
  // `FROM [--platform=x] <image> [AS <name>]`. An earlier stage is named by its AS name or by its number.
  const fromWords = (l: string): string[] => l.trim().split(/\s+/).slice(1).filter((w) => !w.startsWith('--'));
  const earlier = lines.slice(0, start).filter((l) => /^\s*FROM\s/i.test(l)).map(fromWords);
  const stageNames = earlier.flatMap((w, i) => [String(i), ...(w[1]?.toUpperCase() === 'AS' && w[2] ? [w[2].toLowerCase()] : [])]);
  const base = fromWords(lines[start]!)[0];
  if (base === undefined || stageNames.includes(base.toLowerCase())) {
    throw new Error(`The final stage must start from an image, not from an earlier stage: ${lines[start]!.trim()}`);
  }
  const copies: { from: string; to: string }[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    const words = line.split(/\s+/);
    const instruction = words[0]!.toUpperCase();
    if (instruction === 'ADD') throw new Error(`ADD is not allowed in the final stage: ${line}`);
    if (instruction !== 'COPY') continue;
    const flags = words.slice(1).filter((w) => w.startsWith('--'));
    const paths = words.slice(1).filter((w) => !w.startsWith('--'));
    if (flags.length !== 1 || flags[0] !== '--from=build') {
      throw new Error(`Every COPY of the final stage must have --from=build and no other flag: ${line}`);
    }
    const to = paths.pop();
    if (to === undefined || paths.length === 0) throw new Error(`COPY without a source and a destination: ${line}`);
    if (to.split(/[\\/]/).includes('..')) throw new Error(`COPY destination with a \`..\` part: ${line}`);
    for (const from of paths) {
      if (KNOWN_OTHER_SOURCES.includes(from)) continue;
      const below = from.startsWith('/repo/db/') ? from.slice('/repo/db/'.length).replace(/\/$/, '') : '';
      // No `.` or `..` part, no pattern, no quotes: the path is exactly what it reads as.
      if (below === '' || !below.split('/').every((part) => /^[\w-][\w.-]*$/.test(part))) {
        throw new Error(
          `COPY source ${from} is neither a plain path below /repo/db/ nor one of ${KNOWN_OTHER_SOURCES.join(', ')}: ${line}`,
        );
      }
      copies.push({ from: below, to });
    }
  }
  return copies;
}

/**
 * Builds in `target` what the final stage of db/Dockerfile copies from `db/` (its `/app`), by reading the COPY lines.
 * Not a list written here: a change of the Dockerfile that breaks the guard in the image must fail this test.
 */
function copyAsTheImage(target: string): string[] {
  const copies = finalStageDbCopies(readFileSync(join(DB_ROOT, 'Dockerfile'), 'utf8'));
  for (const { from, to } of copies) {
    const source = join(DB_ROOT, from);
    // As Docker does: into a folder when the destination ends with a slash, the content when the source is a folder.
    const destination = join(target, to.endsWith('/') ? join(to, basename(from)) : to);
    mkdirSync(join(destination, '..'), { recursive: true });
    cpSync(source, destination, { recursive: statSync(source).isDirectory() });
  }
  return copies.map((c) => c.from);
}

describe('the reader of db/Dockerfile fails closed', () => {
  const stage = (...copies: string[]): string =>
    ['FROM node AS build', 'COPY . .', 'FROM distroless', 'WORKDIR /app', ...copies, 'USER 65532:65532'].join('\n');

  it('reads the COPY lines of the final stage only, with line continuations', () => {
    expect(
      finalStageDbCopies(
        stage(
          'COPY --from=build /usr/bin/tini-static /usr/bin/tini',
          'COPY --from=build /out/dist ./dist',
          'COPY --from=build /repo/db/migrations ./migrations',
          'COPY --from=build \\\n  /repo/db/seeds/a.sql \\\r\n  /repo/db/seeds/b.sql \\\n  ./seeds/',
          'copy --from=build /repo/db/roles.sql ./roles.sql',
          '# COPY /repo ./',
          'COPY --from=build \\\n  # a comment inside a continued instruction does not end it\n  /repo/db/docker/a.mjs ./docker/a.mjs',
        ),
      ),
    ).toEqual([
      { from: 'migrations', to: './migrations' },
      { from: 'seeds/a.sql', to: './seeds/' },
      { from: 'seeds/b.sql', to: './seeds/' },
      { from: 'roles.sql', to: './roles.sql' },
      { from: 'docker/a.mjs', to: './docker/a.mjs' },
    ]);
  });

  it.each([
    ['the whole of db/', 'COPY --from=build /repo/db ./'],
    ['the whole of db/ with a slash', 'COPY --from=build /repo/db/ ./'],
    ['the whole repository', 'COPY --from=build /repo ./'],
    ['a path with a dot part', 'COPY --from=build /repo/./db/seeds ./seeds'],
    ['a path that climbs', 'COPY --from=build /repo/db/../db/seeds ./seeds'],
    ['a pattern', 'COPY --from=build /repo/db/seeds/*.sql ./seeds/'],
    ['a relative source', 'COPY --from=build db/seeds ./seeds'],
    ['an unknown source beside a known one', 'COPY --from=build /out/dist /out/extra ./'],
    ['the list form', 'COPY --from=build ["/repo/db/seeds", "./seeds"]'],
    ['a line continuation that hides a source', 'COPY --from=build /repo/db/roles.sql \\\n  /repo/db ./'],
    ['no --from (the build context)', 'COPY db/seeds ./seeds'],
    ['no --from with a source below /repo/db/', 'COPY /repo/db/seeds ./seeds'],
    ['another stage', 'COPY --from=other /repo/db/seeds ./seeds'],
    ['an image as the source', 'COPY --from=docker.io/library/busybox /repo/db/seeds ./seeds'],
    ['a second flag', 'COPY --from=build --parents /repo/db/seeds ./seeds'],
    ['a source only', 'COPY --from=build /repo/db/seeds'],
    ['ADD', 'ADD db/seeds ./seeds'],
    ['a source hidden behind a comment line', 'COPY --from=build /repo/db/roles.sql \\\n# note\n  /repo/db ./'],
    ['a destination that climbs', 'COPY --from=build /repo/db/roles.sql ../roles.sql'],
    ['a destination that climbs in the middle', 'COPY --from=build /out/dist ./a/../../dist'],
  ])('refuses %s', (_name, line) => {
    expect(() => finalStageDbCopies(stage('COPY --from=build /repo/db/migrations ./migrations', line))).toThrow(
      /COPY|ADD/,
    );
  });

  it.each([
    ['at the top', '# escape=`\nFROM node AS build\nFROM distroless\nCOPY --from=build /repo/db/roles.sql ./roles.sql'],
    ['spaced and in capitals', '#  ESCAPE = `\nFROM distroless'],
  ])('an escape directive is refused: %s', (_name, text) => {
    expect(() => finalStageDbCopies(text)).toThrow('escape=');
  });

  it.each([
    ['by its name', 'FROM node AS build\nCOPY . .\nFROM build'],
    ['by its name in another case, with a platform', 'FROM node AS Build\nFROM --platform=linux/amd64 build AS final'],
    ['by its number', 'FROM node\nFROM 0'],
    ['a middle stage', 'FROM node AS build\nFROM build AS all\nFROM all'],
  ])('a final stage built on an earlier stage is refused: %s', (_name, text) => {
    expect(() => finalStageDbCopies(`${text}\nCOPY --from=build /repo/db/roles.sql ./roles.sql`)).toThrow(
      'not from an earlier stage',
    );
  });

  it('a final stage from an image whose name is no earlier stage is read', () => {
    expect(finalStageDbCopies('FROM node AS build\nFROM build-base:1\nCOPY --from=build /repo/db/roles.sql ./r.sql')).toEqual([
      { from: 'roles.sql', to: './r.sql' },
    ]);
  });

  it('a Dockerfile without FROM is refused', () => {
    expect(() => finalStageDbCopies('COPY --from=build /repo/db/roles.sql ./roles.sql')).toThrow('no FROM');
  });
});

describe('db:check refuses server-wide statements (Q73)', () => {
  it('the files in db/ have only allowed ones, and every allow-list entry is still needed', () => {
    expect(repositoryServerWideProblems()).toEqual([]);
    expect(serverWideProblems()).toEqual([]);
    for (const a of SERVER_WIDE_ALLOW_LIST) expect(a.reason.length).toBeGreaterThan(20);
  });

  it('the migrate job image passes the guard with the files db/Dockerfile copies', () => {
    const app = mkdtempSync(join(tmpdir(), 'nexus-migrate-image-'));
    try {
      const copied = copyAsTheImage(app);
      // The parser found the COPY lines, and the image is still the part of db/ this test is about.
      expect(copied).toEqual(expect.arrayContaining(['migrations', 'roles.sql']));
      expect(copied.filter((f) => f.startsWith('seeds/')).length).toBeGreaterThan(0);
      const files = readFiles(app);
      expect(Object.keys(files)).toContain('roles.sql');
      expect(Object.keys(files).filter((f) => f.startsWith('migrations/')).length).toBeGreaterThan(20);
      // Logins without a password are for a local machine only (db/Dockerfile).
      expect(Object.keys(files)).not.toContain('seeds/dev-login-roles.sql');
      expect(serverWideProblems(files)).toEqual([]);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it('an allow-list entry is judged only when its file is there; db:check wants every file', () => {
    const allowed = [
      { file: 'roles.sql', statement: 'create role x', reason: 'test' },
      { file: 'seeds/local.sql', statement: 'create role y', reason: 'test' },
    ];
    const image = { 'roles.sql': 'CREATE ROLE x;' };
    expect(serverWideProblems(image, allowed)).toEqual([]);
    expect(repositoryServerWideProblems(image, allowed)).toEqual([
      'db/schema.sql: the file is missing, so it is not checked.',
      'db/src/admin/server-wide-allow-list.ts: db/seeds/local.sql does not exist, remove the entry: create role y',
    ]);
    // The file is there without the statement: both report it.
    const stale = { ...image, 'schema.sql': '', 'seeds/local.sql': 'SELECT 1;' };
    const problem = 'db/src/admin/server-wide-allow-list.ts: no longer in db/seeds/local.sql, remove the entry: create role y';
    expect(serverWideProblems(stale, allowed)).toEqual([problem]);
    expect(repositoryServerWideProblems(stale, allowed)).toEqual([problem]);
    // A statement that is not allowed is refused in the image too.
    expect(serverWideProblems({ ...image, 'seeds/a.sql': 'CREATE ROLE z' }, allowed)[0]).toContain('create role z');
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
