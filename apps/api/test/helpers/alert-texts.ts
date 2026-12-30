import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What the log alerts of `infra/modules/alerts.bicep` search a console line for (review M1, Q718), read from the file
 * (never copied), so a mark of `POST /v1/client-timings` can be proven unable to set one off. Pure: no database.
 *
 * Only the KQL of the rules is read: the `query: '''…'''` blocks, with their `//` comment lines left out. In it:
 *   - `Log contains "…"` and `Log contains '…'`: a text. KQL `contains` IGNORES CASE, so `alertHits` does too
 *     (P2-26, Q740): a free field of lower-case hex would match a text written in upper case;
 *   - `Log matches regex @"…"`: a pattern, in a KQL verbatim string, where `""` stands for one `"` (P2-26, Nit-2);
 *   - `case(Log contains "…", "…", …)`: each searched text is a text too;
 *   - `X in ("…", …)` on a column taken from the line (`Code in (…)`): each value is a text of the line too.
 *
 * IT IS AN ALLOWLIST OF PIPE STAGES (P2-26-b, L1-bis of the P2-26 re-check). The KQL, with the inside of every string
 * blanked, is split on `|`, and every stage must have one of the shapes of `STAGE_SHAPES`, the shapes the rules of
 * today use: the source table (first stage only), the `__SOURCE__` placeholder, `where Log contains … (or|and Log
 * contains …)*`, `where Log matches regex @"…"`, `extend X = extract(@"…", N, Log), …` (also inside `tolong` or
 * `todouble`, and only after a search stage of the same query), `extend X = case(Log contains …, …)`, `where X in
 * (…)`, `where isnotempty(X)`, `where X > N (and …)*` and `summarize X = count() (by …)`. Any other stage throws, so a
 * new rule can never search for a text the client timing checks do not know; so does, anywhere in a query, a `Log_…`
 * column, a string that is exactly `Log` (`['Log']`, `["Log"]`, `column_ifexists("Log", …)`), `pack_all`,
 * `column_ifexists` and any `*` (they reach `Log` without naming it). A new shape is added here and in the list of
 * `client-timings-unit.test.ts` in the same change. Every query must also choose its lines by a text of `Log`: a
 * `where Log contains` or `where Log matches regex` stage, or an `extend X = case(…, "")` (empty default) followed by
 * `where isnotempty(X)`. And `checkAlertWiring` pins how the Bicep fills the placeholders.
 */

export interface AlertSearches {
  /** The KQL of each rule, comment lines left out. */
  queries: string[];
  /** The operator of every search of `Log` parsed, in order: `contains` or `matches`. */
  operators: string[];
  /** The texts of `Log contains`, then the codes of `Code in (…)`. */
  texts: string[];
  /** The `matches regex` patterns, unescaped, as JavaScript patterns. */
  patterns: RegExp[];
  /** The shape of every stage of each query, in order (the names of `STAGE_SHAPES`). */
  stages: string[][];
  /** How many `extract(@"…", N, Log)` the queries hold. */
  extracts: number;
}

/** The text of `alerts.bicep`. */
export function readAlertsBicep(): string {
  return readFileSync(
    fileURLToPath(new URL('../../../../infra/modules/alerts.bicep', import.meta.url)),
    'utf8',
  );
}

/** The KQL of every `'''…'''` block of a Bicep file, with the KQL `//` comment lines left out. */
export function alertQueries(bicep: string): string[] {
  return [...bicep.matchAll(/'''([\s\S]*?)'''/g)].map((m) =>
    (m[1] as string)
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n'),
  );
}

/** KQL verbatim string: `""` is one `"`. */
const unverbatim = (body: string): string => body.replace(/""/g, '"');

interface Literal {
  start: number;
  end: number;
  body: string;
  verbatim: boolean;
}

/** The string literals of a KQL text, and the text with the inside of each replaced by `_` (same length). */
function scanStrings(kql: string): { code: string; literals: Literal[] } {
  let code = '';
  const literals: Literal[] = [];
  let i = 0;
  while (i < kql.length) {
    const c = kql[i] as string;
    const verbatim = c === '@' && (kql[i + 1] === '"' || kql[i + 1] === "'");
    if (!verbatim && c !== '"' && c !== "'") {
      code += c;
      i++;
      continue;
    }
    const quote = verbatim ? (kql[i + 1] as string) : c;
    const open = verbatim ? 2 : 1;
    let j = i + open;
    for (;;) {
      if (j >= kql.length || kql[j] === '\n') {
        throw new Error(`alerts.bicep has a string that does not end: ${kql.slice(i, i + 40)}`);
      }
      if (verbatim && kql[j] === quote && kql[j + 1] === quote) j += 2;
      else if (!verbatim && kql[j] === '\\') j += 2;
      else if (kql[j] === quote) break;
      else j++;
    }
    literals.push({ start: i, end: j + 1, body: kql.slice(i + open, j), verbatim });
    code += kql.slice(i, i + open) + '_'.repeat(j - i - open) + quote;
    i = j + 1;
  }
  return { code, literals };
}

/**
 * The KQL with the inside of every string literal replaced by `_` (same length, quotes kept), so a word inside a
 * text (`"Log in failed"`) is never read as KQL. Verbatim strings (`@"…"`, `@'…'`) double their quote to hold one;
 * other strings escape with a backslash.
 */
export function blankStrings(kql: string): string {
  return scanStrings(kql).code;
}

// The parts of a stage, on the blanked text with its spaces made regular.
const STR = String.raw`(?:"_*"|'_*')`;
const VERBATIM = String.raw`@(?:"_*"|'_*')`;
const COLUMN = String.raw`(?!Log\b)[A-Za-z][A-Za-z0-9]*`;
/** A number, or the one number placeholder the Bicep fills (`__P95_MS__`, see `checkAlertWiring`). */
const NUMBER = String.raw`(?:\d+|__P95_MS__)`;
const EXTRACT = String.raw`extract\(${VERBATIM}, \d+, Log\)`;
const TAKEN = String.raw`(?:${EXTRACT}|(?:tolong|todouble)\(${EXTRACT}\))`;

/** Every stage shape the alert rules may use, by name. The names are what `stages` lists. */
export const STAGE_SHAPES: Record<string, RegExp> = {
  'source table': /^ContainerAppConsoleLogs$/,
  'source placeholder': /^where __SOURCE__$/,
  'where Log contains': new RegExp(
    String.raw`^where Log contains ${STR}(?: (?:or|and) Log contains ${STR})*$`,
  ),
  'where Log matches regex': /^where Log matches regex @"_*"$/,
  'extend extract': new RegExp(
    String.raw`^extend ${COLUMN} = ${TAKEN}(?:, ${COLUMN} = ${TAKEN})*$`,
  ),
  'extend case': new RegExp(
    // The default is the empty string: a line no text names stays empty, and `where isnotempty` drops it.
    String.raw`^extend ${COLUMN} = case\(Log contains ${STR}, ${STR}(?:, Log contains ${STR}, ${STR})*, (?:""|'')\)$`,
  ),
  'where in': new RegExp(String.raw`^where ${COLUMN} in \(${STR}(?:, ${STR})*\)$`),
  'where isnotempty': new RegExp(String.raw`^where isnotempty\(${COLUMN}\)$`),
  'where compare': new RegExp(
    String.raw`^where ${COLUMN} (?:>=|<=|>|<) ${NUMBER}(?: and ${COLUMN} (?:>=|<=|>|<) ${NUMBER})*$`,
  ),
  summarize: new RegExp(
    String.raw`^summarize ${COLUMN} = count\(\)(?: by ${COLUMN}(?:, ${COLUMN})*)?$`,
  ),
};

/** A stage with its spaces made regular: one space between words, none inside brackets, `, ` between items. */
const tidy = (stage: string): string =>
  stage
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*,\s*/g, ', ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');

/** The one call that turns a rule's query into the query Azure runs: its two placeholders, and nothing else. */
export const PINNED_REPLACE =
  "query: replace(replace(rule.query, '__SOURCE__', sources[rule.source]), '__P95_MS__', string(apiResponseTimeMs))";

/**
 * Checks how alerts.bicep fills the placeholders of its queries (Low 1 of the P2-26-b re-check): `__SOURCE__` is a
 * value of `var sources`, and each value is one app or job by its name (`ContainerAppName == "${…}"` or `JobName ==
 * "${…}"`), so no filler can widen or narrow a query; every rule names a source of that list; and the only `replace`
 * of the file is the pinned call, which fills `__SOURCE__` and `__P95_MS__` (a number) and nothing else.
 */
export function checkAlertWiring(bicep: string): void {
  const fail = (what: string): never => {
    throw new Error(
      `alerts.bicep fills its queries in a way the client timing checks do not parse: ${what}`,
    );
  };
  const block = /^var sources = \{\r?\n([\s\S]*?)\r?\n\}/m.exec(bicep);
  if (!block) fail('no `var sources` block');
  const keys = new Set<string>();
  for (const line of block![1]!
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)) {
    const m = /^(\w+): '(?:ContainerAppName|JobName) == "\$\{[A-Za-z][A-Za-z0-9]*\}"'$/.exec(line);
    if (!m) fail(`a source that is not one app or job by its name: ${line}`);
    keys.add(m![1]!);
  }
  if (keys.size === 0) fail('an empty `var sources`');
  const used = [...bicep.matchAll(/^\s*source: '([^']*)'\s*$/gm)].map((m) => m[1] as string);
  if (used.length !== alertQueries(bicep).length)
    fail('a rule with no source, or a source with no rule');
  for (const key of used)
    if (!keys.has(key)) fail(`a rule names the source ${key}, which is not in the list`);
  const replaces = (bicep.match(/\breplace\(/g) ?? []).length;
  if (replaces !== 2 || !bicep.includes(PINNED_REPLACE))
    fail('the replace() of the queries is not the pinned call');
}

/**
 * Parses the searches of the alert rules, and throws on any stage or any use of `Log` it does not allow. With
 * `wiring` (the default), also `checkAlertWiring`; a test of a lone query block turns it off.
 */
export function parseAlerts(bicep: string, options: { wiring?: boolean } = {}): AlertSearches {
  if (options.wiring !== false) checkAlertWiring(bicep);
  const queries = alertQueries(bicep);
  const operators: string[] = [];
  const texts: string[] = [];
  const codes: string[] = [];
  const patterns: RegExp[] = [];
  const stages: string[][] = [];
  let extracts = 0;
  const refuse = (what: string): never => {
    throw new Error(
      `alerts.bicep searches Log with a form the client timing checks do not parse: ${what}`,
    );
  };
  const plainText = (literal: Literal): string => {
    if (literal.verbatim || literal.body.includes('\\'))
      refuse(`a text with an escape or in a verbatim string: ${literal.body}`);
    return literal.body;
  };
  for (const kql of queries) {
    const { code, literals } = scanStrings(kql);
    // What reaches Log without naming it the way a stage below does.
    const reach = /\bLog_\w+|\bpack_all\b|\bcolumn_ifexists\b|\*/.exec(code);
    if (reach) refuse(kql.slice(Math.max(0, reach.index - 10), reach.index + 30).trim());
    const named = literals.find((l) => l.body.trim().toLowerCase() === 'log');
    if (named) refuse(`a string that names the column: ${kql.slice(named.start, named.end)}`);
    for (const m of code.matchAll(/__[A-Za-z][A-Za-z0-9_]*__/g)) {
      if (m[0] !== '__SOURCE__' && m[0] !== '__P95_MS__')
        refuse(`a placeholder the Bicep does not fill: ${m[0]}`);
    }
    const kinds: string[] = [];
    let searched = false;
    /** The columns a `case` named lines into, and whether one was then required to be not empty. */
    const caseColumns = new Set<string>();
    let caseKept = false;
    let from = 0;
    for (const to of [...[...code.matchAll(/\|/g)].map((m) => m.index), code.length]) {
      const stage = tidy(code.slice(from, to));
      const own = literals.filter((l) => l.start >= from && l.end <= to);
      from = to + 1;
      if (stage === '' && kinds.length === 0) continue;
      const kind = Object.keys(STAGE_SHAPES).find((name) => STAGE_SHAPES[name]!.test(stage));
      if (kind === undefined) refuse(`a stage of no allowed shape: | ${stage}`);
      if ((kind === 'source table') !== (kinds.length === 0))
        refuse(`the source table is the first stage only: ${stage}`);
      if (kind === 'where Log contains') {
        for (const l of own) texts.push(plainText(l));
        operators.push(...own.map(() => 'contains'));
        searched = true;
      } else if (kind === 'where Log matches regex') {
        patterns.push(new RegExp(unverbatim(own[0]!.body)));
        operators.push('matches');
        searched = true;
      } else if (kind === 'extend case') {
        // case(Log contains A, a, Log contains B, b, …, default): the searched texts are A, B, …
        const searchedTexts = own.filter((_, i) => i % 2 === 0 && i < own.length - 1);
        for (const l of searchedTexts) texts.push(plainText(l));
        operators.push(...searchedTexts.map(() => 'contains'));
        // A case names lines and keeps every one: it is no search an extract may follow. Its column must then be
        // required not to be empty, which keeps only the lines it named.
        caseColumns.add(/^extend (\w+) =/.exec(stage)![1]!);
      } else if (kind === 'extend extract') {
        if (!searched) refuse(`an extract before any search of the query: ${stage}`);
        extracts += (stage.match(/\bextract\(/g) ?? []).length;
      } else if (kind === 'where in') {
        for (const l of own) codes.push(plainText(l));
      } else if (kind === 'where isnotempty') {
        if (caseColumns.has(/^where isnotempty\((\w+)\)$/.exec(stage)![1]!)) caseKept = true;
      }
      kinds.push(kind!);
    }
    // Every rule chooses its lines by a text or a pattern of `Log`: a search, or a case and its not-empty filter.
    if (!searched && !caseKept)
      refuse(`a query that searches no text of Log: ${tidy(code).slice(0, 80)}`);
    stages.push(kinds);
  }
  return { queries, operators, texts: [...texts, ...codes], patterns, stages, extracts };
}

/**
 * Every alert text or pattern a line holds: a text in any case, as KQL `contains` matches it; a pattern as written
 * (KQL `matches regex` is case-sensitive).
 */
export function alertHits(
  searches: Pick<AlertSearches, 'texts' | 'patterns'>,
  line: string,
): string[] {
  const lower = line.toLowerCase();
  return [
    ...searches.texts.filter((text) => lower.includes(text.toLowerCase())),
    ...searches.patterns.filter((pattern) => pattern.test(line)).map(String),
  ];
}
