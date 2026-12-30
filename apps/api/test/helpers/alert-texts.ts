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
 *   - `extract(@"…", N, Log)` (a verbatim pattern): it reads a part of a line a search above it in the same query
 *     has already chosen, so it chooses no line itself;
 *   - `Code in ("…", …)`: the codes a rule looks for (each is a text of the line too).
 *
 * IT FAILS CLOSED (P2-26, L-a of the P2-36a review and L1 of the P2-26 review). Every `Log` token of the queries,
 * outside a string, must be one of the three forms above, or `parseAlerts` throws. So `has`, `startswith`,
 * `contains_cs`, `!contains`, `==`, `=~`, `in`, `tolower(Log) contains`, `indexof(Log, …)`, `parse_json(Log).x`, a
 * `contains` text with a backslash escape or in a verbatim string, a pattern not in `@"…"` and an `extract` before
 * any search are all refused. So are the `search` and `find` operators and a `*` column (they search `Log` without
 * naming it). A new rule can therefore never search for a text the client timing checks do not know.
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

/**
 * The KQL with the inside of every string literal replaced by `_` (same length, quotes kept), so a word inside a
 * text (`"Log in failed"`) is never read as KQL. Verbatim strings (`@"…"`, `@'…'`) double their quote to hold one;
 * other strings escape with a backslash.
 */
export function blankStrings(kql: string): string {
  let out = '';
  let i = 0;
  while (i < kql.length) {
    const c = kql[i] as string;
    const verbatim = c === '@' && (kql[i + 1] === '"' || kql[i + 1] === "'");
    if (!verbatim && c !== '"' && c !== "'") {
      out += c;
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
    out += kql.slice(i, i + open) + '_'.repeat(j - i - open) + quote;
    i = j + 1;
  }
  return out;
}

/** The KQL operators that search every column, `Log` among them, without naming it. */
const ALL_COLUMNS = /(^|\|)\s*(search|find)\b|\*\s*(?:!?\w+|[=!~<>]=?|=~|!~)\s*["'@(]/m;

/** Parses the searches of the alert rules, and throws on any use of `Log` it does not handle. */
export function parseAlerts(bicep: string): AlertSearches {
  const queries = alertQueries(bicep);
  const operators: string[] = [];
  const containsTexts: string[] = [];
  const patterns: RegExp[] = [];
  const refuse = (what: string): never => {
    throw new Error(
      `alerts.bicep searches Log with a form the client timing checks do not parse: ${what}`,
    );
  };
  for (const kql of queries) {
    const code = blankStrings(kql);
    const all = ALL_COLUMNS.exec(code);
    if (all) refuse(kql.slice(all.index, all.index + 40).trim());
    let searched = false;
    for (const token of code.matchAll(/\bLog\b/g)) {
      const at = token.index;
      const after = code.slice(at);
      const contains = /^Log\s+contains\s+(["'])/.exec(after);
      if (contains) {
        const from = at + contains[0].length;
        const body = kql.slice(from, from + code.slice(from).indexOf(contains[1] as string));
        if (body.includes('\\')) refuse(`a contains text with an escape: ${body}`);
        containsTexts.push(body);
        operators.push('contains');
        searched = true;
        continue;
      }
      const matches = /^Log\s+matches\s+regex\s+@"/.exec(after);
      if (matches) {
        const from = at + matches[0].length;
        let to = from;
        while (code[to] === '_') to++;
        patterns.push(new RegExp(unverbatim(kql.slice(from, to))));
        operators.push('matches');
        searched = true;
        continue;
      }
      const extract = /extract\(\s*@(["'])_*\1\s*,\s*\d+\s*,\s*$/.test(code.slice(0, at));
      if (extract && /^Log\s*\)/.test(after) && searched) continue;
      refuse(
        kql
          .slice(Math.max(0, at - 20), at + 30)
          .replace(/\s+/g, ' ')
          .trim(),
      );
    }
  }
  const kql = queries.join('\n');
  const codes = [...kql.matchAll(/\bCode in \(([^)]*)\)/g)].flatMap((m) =>
    [...(m[1] as string).matchAll(/"([^"]+)"/g)].map((c) => c[1] as string),
  );
  return { queries, operators, texts: [...containsTexts, ...codes], patterns };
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
