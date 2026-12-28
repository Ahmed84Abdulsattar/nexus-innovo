import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DB_ROOT, readSql } from './paths.js';
import { SERVER_WIDE_ALLOW_LIST, type AllowedStatement } from './server-wide-allow-list.js';

/**
 * Finds SQL that changes the whole PostgreSQL server, not one database (Q73): roles and role memberships, everything a
 * role owns, default privileges of another role, server settings, databases and tablespaces and the rights on them. Every e2e run and every test database applies
 * these files to the developer's server, so such a statement would reach `nexus` before anyone reviewed it.
 *
 * It reads words, not text: comments and strings are skipped, so case, line breaks and comments between two words make
 * no difference. A string is read as SQL where PostgreSQL runs it: the body of a DO block or a function, and the
 * strings of a body that uses EXECUTE. It guards against mistakes in review, not against an author who hides a
 * statement on purpose (for example one built from chr() codes).
 */
export interface ServerWideStatement {
  line: number;
  /** The statement in lower case, one space between words, without comments. What the allow-list names. */
  text: string;
}

interface Token {
  kind: 'word' | 'ident' | 'string' | 'symbol';
  /** A word in upper case, the content of a string, or the text as written. */
  text: string;
  line: number;
}

const TOKEN =
  /(?<comment>--[^\r\n]*)|(?<block>\/\*)|[eE]'(?<escaped>(?:\\[\s\S]|''|[^'\\])*)'|'(?<plain>(?:''|[^'])*)'|(?<tag>\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$)|(?<ident>"(?:""|[^"])*")|(?<word>(?:%(?:\d+\$)?)?[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(?<space>\s+)|(?<symbol>[\s\S])/y;

function tokenize(sql: string, firstLine: number): Token[] {
  const out: Token[] = [];
  let line = firstLine;
  let at = 0;
  while (at < sql.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(sql)!;
    const g = m.groups!;
    let end = TOKEN.lastIndex;
    const start = line;
    if (g['block'] !== undefined) {
      // Block comments nest in PostgreSQL.
      for (let depth = 1; depth > 0 && end < sql.length; end++) {
        const two = sql.slice(end, end + 2);
        if (two === '/*') depth++;
        else if (two === '*/') depth--;
        if (two === '/*' || two === '*/') end++;
      }
    } else if (g['tag'] !== undefined) {
      const close = sql.indexOf(g['tag'], end);
      out.push({ kind: 'string', text: sql.slice(end, close < 0 ? undefined : close), line: start });
      end = close < 0 ? sql.length : close + g['tag'].length;
    } else if (g['plain'] !== undefined || g['escaped'] !== undefined) {
      const text = (g['plain'] ?? g['escaped'] ?? '').replaceAll("''", "'");
      out.push({ kind: 'string', text: g['escaped'] === undefined ? text : unescape(text), line: start });
    } else if (g['ident'] !== undefined) out.push({ kind: 'ident', text: g['ident'], line: start });
    else if (g['word'] !== undefined) out.push({ kind: 'word', text: g['word'].toUpperCase(), line: start });
    else if (g['symbol'] !== undefined) out.push({ kind: 'symbol', text: g['symbol'], line: start });
    for (let i = at; i < end; i++) if (sql[i] === '\n') line++;
    at = end;
  }
  return out;
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };

/** The escapes of an E'' string that can hide a space or a letter. */
const unescape = (s: string): string =>
  s.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{4})|([0-7]{1,3})|([\s\S]))/g,
    (_all: string, hex?: string, uni?: string, oct?: string, char?: string) => {
      if (char !== undefined) return ESCAPES[char] ?? char;
      return String.fromCharCode(oct === undefined ? parseInt(hex ?? uni ?? '', 16) : parseInt(oct, 8));
    },
  );

const OBJECTS: Record<string, readonly string[]> = {
  CREATE: ['ROLE', 'USER', 'GROUP', 'DATABASE', 'TABLESPACE'],
  ALTER: ['ROLE', 'USER', 'GROUP', 'DATABASE', 'TABLESPACE', 'SYSTEM'],
  DROP: ['ROLE', 'USER', 'GROUP', 'DATABASE', 'TABLESPACE'],
};
/** What a GRANT can name that is not inside one database. */
const SERVER_OBJECTS = ['DATABASE', 'TABLESPACE', 'PARAMETER'];
/** A statement starts after nothing, or after one of these in a body. */
const BEFORE_STATEMENT = ['BEGIN', 'THEN', 'ELSE', 'LOOP'];

const STARTS = new Set([...Object.keys(OBJECTS), 'REASSIGN', 'GRANT', 'REVOKE']);

/** Is the statement that starts at `t[0]` one of the server-wide ones? */
function isServerWide(t: Token[]): boolean {
  const word = (i: number): string => (t[i]?.kind === 'word' ? t[i].text : '');
  // `DROP %s x` in a format(): what it drops is not known, so it counts.
  if (word(0) in OBJECTS && word(1).startsWith('%')) return true;
  if (OBJECTS[word(0)]?.includes(word(1))) {
    // A user mapping belongs to a foreign server, but `CREATE USER mapping` makes a user with that name.
    return !(word(1) === 'USER' && word(2) === 'MAPPING' && ['FOR', 'IF'].includes(word(3)));
  }
  // Everything a role owns or was granted, shared objects too. `ALTER TABLE t DROP owned` has no BY.
  if ((word(0) === 'DROP' || word(0) === 'REASSIGN') && word(1) === 'OWNED') return word(2) === 'BY';
  if (word(0) === 'ALTER' && word(1) === 'DEFAULT' && word(2) === 'PRIVILEGES') {
    // FOR ROLE and IN SCHEMA may come in either order, both before the GRANT or REVOKE.
    const action = t.findIndex((_x, i) => ['GRANT', 'REVOKE'].includes(word(i)));
    const options = action < 0 ? t : t.slice(0, action);
    return options.some((_x, i) => word(i) === 'FOR' && ['ROLE', 'USER'].includes(word(i + 1)));
  }
  if ((word(0) === 'GRANT' || word(0) === 'REVOKE') && word(1) !== 'OPTION') {
    // A grant on an object always has ON before TO or FROM; a role membership never has it.
    const next = t.findIndex((x) => x.kind === 'word' && ['ON', 'TO', 'FROM'].includes(x.text));
    if (next < 0) return false;
    return t[next]!.text !== 'ON' || SERVER_OBJECTS.includes(word(next + 1));
  }
  return false;
}

/**
 * Does the statement at `i` change the role the rest of the file runs as? Migrations and roles.sql run as
 * nexus_migrator on an administrator's connection, so RESET ROLE (or any SET ROLE, also NONE) gives them its rights.
 */
function changesSessionRole(t: Token[], i: number): boolean {
  const before = t[i - 1];
  if (before && !(before.kind === 'word' && BEFORE_STATEMENT.includes(before.text))) return false;
  const words = t.slice(i, i + 4).map((x) => (x.kind === 'word' ? x.text : ''));
  if (words[0] !== 'SET' && words[0] !== 'RESET') return false;
  if (words[0] === 'SET' && (words[1] === 'LOCAL' || (words[1] === 'SESSION' && words[2] !== 'AUTHORIZATION'))) {
    words.splice(1, 1);
  }
  return words[1] === 'ROLE' || (words[1] === 'SESSION' && words[2] === 'AUTHORIZATION');
}

interface Found {
  statements: ServerWideStatement[];
  /** Whether statements that change the session's role count too. */
  sessionRole: boolean;
}

function scan(tokens: Token[], found: Found, inBody: boolean): void {
  const dynamic = inBody && tokens.some((t) => t.kind === 'word' && t.text === 'EXECUTE');
  let start = 0;
  for (let end = 0; end <= tokens.length; end++) {
    if (end < tokens.length && !(tokens[end]!.kind === 'symbol' && tokens[end]!.text === ';')) continue;
    const statement = tokens.slice(start, end);
    start = end + 1;
    // Anywhere in the statement: in a body it can follow THEN, ELSE, BEGIN or LOOP. The rest belongs to it.
    const at = statement.findIndex(
      (t, i) =>
        (STARTS.has(t.text) && isServerWide(statement.slice(i))) ||
        (found.sessionRole && changesSessionRole(statement, i)),
    );
    if (at >= 0) {
      found.statements.push({ line: statement[at]!.line, text: statement.slice(at).map(show).join(' ') });
    }
    scanStrings(statement, found, dynamic);
  }
}

/** Strings PostgreSQL runs as SQL: a DO body, a function body (after AS), and the strings a body may EXECUTE. */
function scanStrings(statement: Token[], found: Found, dynamic: boolean): void {
  const words = statement.filter((t) => t.kind === 'word').map((t) => t.text);
  const isDo = words[0] === 'DO';
  const isFunction = words[0] === 'CREATE' && words.some((w) => w === 'FUNCTION' || w === 'PROCEDURE');
  const strings = statement.filter((t) => t.kind === 'string');
  if (isDo || isFunction) {
    statement.forEach((t, i) => {
      const before = statement[i - 1];
      if (t.kind === 'string' && (isDo || (before?.kind === 'word' && before.text === 'AS'))) {
        scan(tokenize(t.text, t.line), found, true);
      }
    });
  } else if (dynamic && strings.length > 0 && !words.includes('RAISE')) {
    // Joined without and with a space: 'CREATE RO' || 'LE x', and format('%s %s', 'DROP', 'ROLE x').
    const before = found.statements.length;
    for (const glue of ['', ' ']) {
      if (found.statements.length === before) {
        scan(tokenize(strings.map((s) => s.text).join(glue), strings[0]!.line), found, true);
      }
    }
  }
}

const show = (t: Token): string =>
  t.kind === 'word' ? t.text.toLowerCase() : t.kind === 'string' ? `'${t.text}'` : t.text;

/** The server-wide statements of one SQL text, in order; with `sessionRole` also those that change the session's role. */
export function findServerWide(sql: string, sessionRole = false): ServerWideStatement[] {
  const found: Found = { statements: [], sessionRole };
  scan(tokenize(sql, 1), found, false);
  return found.statements;
}

/** The string and template literals of a TypeScript seed, each read as SQL. */
export function findServerWideInTypeScript(source: string): ServerWideStatement[] {
  const found: ServerWideStatement[] = [];
  const literal = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`((?:\\[\s\S]|[^`\\])*)`|'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"/g;
  for (const m of source.matchAll(literal)) {
    const text = m[1] ?? m[2] ?? m[3];
    if (text === undefined) continue; // a comment
    const line = source.slice(0, m.index).split('\n').length;
    for (const s of findServerWide(text)) found.push({ ...s, line: line + s.line - 1 });
  }
  return found;
}

/** What a folder may hold: anything else could run (node-pg-migrate also runs .js and .ts) and would not be read here. */
const EXTENSIONS: Record<string, readonly string[]> = { migrations: ['.sql'], seeds: ['.sql', '.ts'] };
const isReadable = (file: string): boolean =>
  EXTENSIONS[file.split('/')[0]!]?.some((end) => file.endsWith(end)) ?? true;

/**
 * Every file a test run or a deploy applies to a server: `db/`-relative name and text (empty when it is refused).
 * `root` is the `db/` folder: the repository's, or `/app` in the migrate job image. The image has no `schema.sql` and
 * only some of the seeds (db/Dockerfile), so `schema.sql` is read only where it exists.
 */
export function readFiles(root: string = DB_ROOT): Record<string, string> {
  const files: Record<string, string> = { 'roles.sql': readSql(join(root, 'roles.sql')) };
  if (existsSync(join(root, 'schema.sql'))) files['schema.sql'] = readSql(join(root, 'schema.sql'));
  for (const name of ['migrations', 'seeds']) {
    for (const f of readdirSync(join(root, name)).sort()) {
      files[`${name}/${f}`] = isReadable(`${name}/${f}`) ? readSql(join(root, name, f)) : '';
    }
  }
  return files;
}

/**
 * The check that runs before anything is applied (`migrate()` up, a new test template): one problem for each
 * server-wide statement that is not on the allow-list, for each file of another type than the folder may hold, and
 * for each allow-list entry that no longer matches a statement of its file. Empty when all is well.
 *
 * It judges the files that are there. An entry for a file that is not in `files` is left alone: the migrate job image
 * holds only part of `db/`, and what is not there cannot be applied. `repositoryServerWideProblems` is the strict one.
 */
export function serverWideProblems(
  files: Record<string, string> = readFiles(),
  allowed: readonly AllowedStatement[] = SERVER_WIDE_ALLOW_LIST,
): string[] {
  const problems: string[] = [];
  const unused = new Set(allowed);
  for (const [file, text] of Object.entries(files)) {
    const statements = file.endsWith('.ts')
      ? findServerWideInTypeScript(text)
      : findServerWide(text, !file.startsWith('seeds/'));
    for (const s of statements) {
      const entry = allowed.find((a) => a.file === file && a.statement === s.text);
      if (entry) unused.delete(entry);
      else problems.push(`db/${file}:${s.line}: server-wide statement not on the allow-list: ${s.text}`);
    }
  }
  if (problems.length > 0) {
    problems.push(
      'These change roles, databases or settings of the whole PostgreSQL server, so of every database on it (docs/14).',
      'Remove the statement, or add it with its reason to db/src/admin/server-wide-allow-list.ts (the reviewer decides).',
    );
  }
  for (const file of Object.keys(files).filter((f) => !isReadable(f))) {
    const allowedEnds = EXTENSIONS[file.split('/')[0]!]!.join(' or ');
    problems.push(`db/${file}: not a ${allowedEnds} file, so it is not checked. Remove it or move it out of this folder.`);
  }
  for (const a of unused) {
    if (!(a.file in files)) continue;
    problems.push(`db/src/admin/server-wide-allow-list.ts: no longer in db/${a.file}, remove the entry: ${a.statement}`);
  }
  return problems;
}

/**
 * `pnpm db:check`: `serverWideProblems`, and the repository must be whole. It also fails when `db/schema.sql` is
 * missing, and for each allow-list entry whose file is not there, so an entry cannot outlive its file.
 */
export function repositoryServerWideProblems(
  files: Record<string, string> = readFiles(),
  allowed: readonly AllowedStatement[] = SERVER_WIDE_ALLOW_LIST,
): string[] {
  const problems = serverWideProblems(files, allowed);
  if (!('schema.sql' in files)) problems.push('db/schema.sql: the file is missing, so it is not checked.');
  for (const a of allowed) {
    if (a.file in files) continue;
    problems.push(
      `db/src/admin/server-wide-allow-list.ts: db/${a.file} does not exist, remove the entry: ${a.statement}`,
    );
  }
  return problems;
}

/** Throws when `serverWideProblems` finds something. Called before SQL of `db/` is applied to a server. */
export function assertNoServerWide(): void {
  const problems = serverWideProblems();
  if (problems.length > 0) throw new Error(problems.join('\n'));
}
