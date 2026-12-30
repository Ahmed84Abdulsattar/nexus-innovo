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
 *   - `Code in ("…", …)`: the codes a rule looks for (each is a text of the line too).
 *
 * ANY OTHER WAY OF SEARCHING `Log` IS REFUSED (P2-26, L-a of the P2-36a review): `has`, `startswith`,
 * `contains_cs`, `!contains`, `==`, `=~`, a `contains` text with a backslash escape or in a verbatim string, a
 * pattern not in `@"…"`. `parseAlerts` counts every `Log <operator>` of the queries and throws unless each one is a
 * form above and the parsed texts and patterns add up to that count, so a new rule can never search for a text the
 * client timing checks do not know.
 */

export interface AlertSearches {
  /** The KQL of each rule, comment lines left out. */
  queries: string[];
  /** Every `Log <word>` of the queries: the operator word, `!` included. */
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

/** Parses the searches of the alert rules, and throws on any form of searching `Log` it does not handle. */
export function parseAlerts(bicep: string): AlertSearches {
  const queries = alertQueries(bicep);
  const kql = queries.join('\n');
  const operators = [...kql.matchAll(/\bLog\s+(!?\w+)/g)].map((m) => m[1] as string);
  // A comparison has no word after `Log`: `Log == "x"`, `Log != "x"`, `Log =~ "x"`, `Log in (…)` is a word.
  const comparisons = [...kql.matchAll(/\bLog\s*(?:[=!~<>]=?|=~|!~)/g)].map((m) => m[0]);
  const unknown = operators.filter((o) => o !== 'contains' && o !== 'matches');
  if (unknown.length > 0 || comparisons.length > 0) {
    throw new Error(
      `alerts.bicep searches Log with a form the client timing checks do not parse: ${[...unknown, ...comparisons].join(', ')}`,
    );
  }
  // A text with no backslash (KQL would unescape one) in double or single quotes.
  const containsTexts = [...kql.matchAll(/\bLog\s+contains\s+(?:"([^"\\]*)"|'([^'\\]*)')/g)].map(
    (m) => (m[1] ?? m[2]) as string,
  );
  const patterns = [...kql.matchAll(/\bLog\s+matches\s+regex\s+@"((?:[^"]|"")*)"/g)].map(
    (m) => new RegExp(unverbatim(m[1] as string)),
  );
  const parsed = containsTexts.length + patterns.length;
  if (parsed !== operators.length) {
    throw new Error(
      `alerts.bicep has ${operators.length} Log searches and ${parsed} were parsed: a contains text with an escape, ` +
        'a verbatim contains or a pattern not in @"…" is not handled',
    );
  }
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
