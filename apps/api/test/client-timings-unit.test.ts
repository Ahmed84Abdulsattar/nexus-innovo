import { Logger } from '@nestjs/common';
import {
  CLIENT_TIMING_APP_PATTERN,
  CLIENT_TIMING_CACHES,
  CLIENT_TIMING_DEVICES,
  CLIENT_TIMING_MARKS,
  CLIENT_TIMING_MAX_BYTES,
  CLIENT_TIMING_MAX_FPS,
  CLIENT_TIMING_MAX_MEMORY_MB,
  CLIENT_TIMING_MAX_MS,
  CLIENT_TIMING_MAX_RESOURCE_VERSION,
  CLIENT_TIMING_NETWORKS,
  CLIENT_TIMINGS_MAX_LINES_PER_MINUTE,
  MODEL_DELIVERIES,
  type ClientTimingMark,
} from '@nexus/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_TIMING_DROPPED_METRIC,
  CLIENT_TIMING_METRIC,
  LineCap,
  LogClientTimingsSink,
  metricLine,
} from '../src/modules/client-timings/client-timings.sink.js';
import {
  alertHits,
  blankStrings,
  parseAlerts,
  readAlertsBicep,
  checkAlertWiring,
  PINNED_REPLACE,
  STAGE_SHAPES,
} from './helpers/alert-texts.js';

/**
 * P2-36a review L3: the cap of the whole process on the timing lines. The per-user limit (10 calls of 20 marks a
 * minute) bounds one user; this bounds them all: at most 2,000 metric lines a minute, the rest dropped and counted,
 * and one line a minute with the count.
 */
const MARK: ClientTimingMark = {
  mark: 'model.first_visible',
  ms: 2_400,
  delivery: 'aps_viewable',
  cache: 'cold',
  network: '4g',
  device: 'desktop',
  app: '0.0.0',
};

describe('LineCap', () => {
  it('takes up to the cap a window, drops and counts the rest, and gives the count once the window has ended', () => {
    let now = 1_000_000;
    const cap = new LineCap(3, () => now);
    expect([cap.take(), cap.take(), cap.take(), cap.take(), cap.take()]).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    // The window has not ended: no count yet.
    expect(cap.drainDropped()).toBe(0);
    now += 59_999;
    expect(cap.take()).toBe(false);
    expect(cap.drainDropped()).toBe(0);
    now += 1;
    // A new window: the 3 drops of the last one, once; and lines pass again.
    expect(cap.drainDropped()).toBe(3);
    expect(cap.drainDropped()).toBe(0);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(true);
    expect(cap.take()).toBe(false);
    // At shutdown the open window counts too.
    expect(cap.drainDropped()).toBe(0);
    expect(cap.drainDropped(true)).toBe(1);
    expect(cap.drainDropped(true)).toBe(0);
  });
});

describe('LogClientTimingsSink, the cap of the whole process', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(`writes at most ${CLIENT_TIMINGS_MAX_LINES_PER_MINUTE} lines a minute, then one line with the count of the drops`, () => {
    let now = 5_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lines: string[] = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
      lines.push(String(message));
    });
    const sink = new LogClientTimingsSink();
    try {
      // 101 users' worth of full calls: 2,020 marks in the same minute.
      for (let call = 0; call < 101; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);
      expect(lines.every((l) => JSON.parse(l).metric === CLIENT_TIMING_METRIC)).toBe(true);

      // Still the same minute: no count yet.
      sink.reportDropped();
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);

      // The next minute: one line with the count, then the mark itself.
      now += 60_000;
      sink.write([MARK]);
      expect(lines.slice(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE).map((l) => JSON.parse(l))).toEqual([
        { metric: CLIENT_TIMING_DROPPED_METRIC, dropped: 20 },
        expect.objectContaining({ metric: CLIENT_TIMING_METRIC, mark: 'model.first_visible' }),
      ]);

      // The count is given once; with no drops there is no count line.
      now += 60_000;
      sink.reportDropped();
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE + 2);
    } finally {
      sink.onModuleDestroy();
    }
  });

  it('gives the count at the minute even when no mark comes after (the timer), and on shutdown', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const lines: string[] = [];
      vi.spyOn(Logger.prototype, 'log').mockImplementation((message: unknown) => {
        lines.push(String(message));
      });
      const sink = new LogClientTimingsSink();
      for (let call = 0; call < 100; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      sink.write([MARK, MARK, MARK]);
      expect(lines).toHaveLength(CLIENT_TIMINGS_MAX_LINES_PER_MINUTE);
      vi.advanceTimersByTime(60_000);
      expect(JSON.parse(lines.at(-1) as string)).toEqual({
        metric: CLIENT_TIMING_DROPPED_METRIC,
        dropped: 3,
      });

      // Drops of the window still open at shutdown are not lost.
      for (let call = 0; call < 101; call++) sink.write(Array.from({ length: 20 }, () => MARK));
      vi.advanceTimersByTime(30_000);
      const before = lines.length;
      sink.onModuleDestroy();
      expect(lines.length).toBe(before + 1);
      expect(JSON.parse(lines.at(-1) as string)).toEqual({
        metric: CLIENT_TIMING_DROPPED_METRIC,
        dropped: 20,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * No mark can set off a log alert (P2-36a review M1, Q718), the checks that need no database (P2-26, Nit-1 of the
 * P2-36a review). `client-timings-db.test.ts` sends every text below in a mark and gets a 422.
 */
describe('the texts and patterns of the log alerts (alerts.bicep)', () => {
  const bicep = readAlertsBicep();
  const alerts = parseAlerts(bicep);

  it('reads the texts of the alerts from alerts.bicep', () => {
    expect(alerts.queries.length).toBe((bicep.match(/'''/g) ?? []).length / 2);
    expect(alerts.queries.length).toBeGreaterThanOrEqual(10);
    expect(alerts.texts).toEqual(
      expect.arrayContaining([
        'audit.write_failed',
        'nexus.migrate.failed',
        'nexus.worker.heartbeat',
      ]),
    );
    expect(alerts.texts.length).toBeGreaterThanOrEqual(15);
    expect(alerts.patterns.length).toBeGreaterThanOrEqual(2);
  });

  it('accounts for every Log of the queries: a parsed search, or an extract after one (L-a, L1)', () => {
    // Counted here on their own: every `Log` token outside a string, and every `extract(@"…", N, Log)`.
    const tokens = alerts.queries.flatMap((q) => [...blankStrings(q).matchAll(/\bLog\b/g)]);
    const extracts = alerts.queries.flatMap((q) => [
      ...blankStrings(q).matchAll(/extract\(\s*@(["'])_*\1\s*,\s*\d+\s*,\s*Log\s*\)/g),
    ]);
    expect(extracts.length).toBeGreaterThan(0);
    expect(alerts.extracts).toBe(extracts.length);
    expect(alerts.operators.length + extracts.length).toBe(tokens.length);
    expect([...new Set(alerts.operators)].sort()).toEqual(['contains', 'matches']);
    const containsCount = alerts.operators.filter((o) => o === 'contains').length;
    expect(alerts.patterns).toHaveLength(alerts.operators.length - containsCount);
    // The codes of `Code in (…)` are texts too.
    expect(alerts.texts.length - containsCount).toBeGreaterThan(0);
    // The comments of the file are not queries: "Log Analytics" and "Log rules" are not read.
    expect([...bicep.matchAll(/\bLog\b/g)].length).toBeGreaterThan(tokens.length);
  });

  it('allows exactly the stage shapes alerts.bicep uses today, each one used (L1-bis)', () => {
    // The list of the shapes: a new one is added to STAGE_SHAPES and here in the same change, never by itself.
    expect(Object.keys(STAGE_SHAPES).sort()).toEqual(
      [
        'source table', // ContainerAppConsoleLogs, the first stage only
        'source placeholder', // where __SOURCE__ (the container app, set by the Bicep)
        'where Log contains', // where Log contains "…" (or|and Log contains "…")*
        'where Log matches regex', // where Log matches regex @"…"
        'extend extract', // extend X = extract(@"…", N, Log), Y = tolong(extract(…)), after a search
        'extend case', // extend Problem = case(Log contains "…", "…", …, "")
        'where in', // where Code in ("…", …)
        'where isnotempty', // where isnotempty(Problem)
        'where compare', // where DurationMs > 30000, where Requests >= 20 and P95Ms > __P95_MS__
        'summarize', // summarize Hits = count() (by X)
      ].sort(),
    );
    // Every shape is used by a rule, and every query starts at the table.
    expect([...new Set(alerts.stages.flat())].sort()).toEqual(Object.keys(STAGE_SHAPES).sort());
    for (const stages of alerts.stages) expect(stages[0]).toBe('source table');
  });

  it.each([
    ['has', `| where Log has "x"`],
    ['startswith', `| where Log startswith "x"`],
    ['contains_cs', `| where Log contains_cs "x"`],
    ['!contains', `| where Log !contains "x"`],
    ['==', `| where Log == "x"`],
    ['=~', `| where Log =~ "x"`],
    ['a backslash escape', `| where Log contains "a\\"b"`],
    ['a verbatim contains', `| where Log contains @"x"`],
    ['a pattern not verbatim', `| where Log matches regex "x+"`],
    ['in', `| where Log in ("x")`],
    ['tolower(Log) contains', `| where tolower(Log) contains "x"`],
    ['indexof(Log, …)', `| where indexof(Log, "x") >= 0`],
    ['parse_json(Log).x ==', `| where parse_json(Log).x == "y"`],
    ['| search', `| search "x"`],
    ['find', `find "x"`],
    ['a * column', `| where * contains "x"`],
    ['an extract before any search', `| extend C = extract(@"(x)", 1, Log)`],
    ['an extract not verbatim', `| where Log contains "a"\n| extend C = extract("(x)", 1, Log)`],
    // L1-bis of the P2-26 re-check: the forms of the review, and other stages.
    ['a Log_ column', `| where Log_s contains "x"`],
    ["['Log']", `| where ['Log'] contains "x"`],
    ['["Log"]', `| where ["Log"] contains "x"`],
    ['column_ifexists("Log", …)', `| where column_ifexists("Log", "") contains "x"`],
    ['pack_all', `| where tostring(pack_all()) contains "x"`],
    ['* with has', `| where * has "x"`],
    ['* with ==', `| where * == "x"`],
    [
      'an extract inside where … or …',
      `| where Log contains "a" or extract(@"(x)", 1, Log) == "y"`,
    ],
    [
      'an extract after a case only',
      `| extend P = case(Log contains "a", "a", "")\n| extend C = extract(@"(x)", 1, Log)`,
    ],
    ['project', `| project Log`],
    ['extend L = Log', `| extend L = Log`],
    ['take', `| take 10`],
    ['parse', `| parse Log with * "x" Rest`],
    ['an empty stage', `| where Log contains "a" |`],
  ])('refuses %s', (_name, line) => {
    const rule = `query: '''\nContainerAppConsoleLogs\n${line}\n| summarize Hits = count()\n'''`;
    expect(() => parseAlerts(rule, { wiring: false })).toThrow(/alerts\.bicep/);
  });

  it('reads a verbatim pattern with its "" escape as one " (Nit-2), and skips comment lines', () => {
    const rule = [
      "query: '''",
      'ContainerAppConsoleLogs',
      '// | where Log has "not a query"',
      '| where Log matches regex @"say ""hi"" \\d+"',
      '| where Log contains \'"leader":"true"\'',
      '| summarize Hits = count()',
      "'''",
    ].join('\n');
    const parsed = parseAlerts(rule, { wiring: false });
    expect(parsed.operators).toEqual(['matches', 'contains']);
    expect(parsed.patterns.map(String)).toEqual([String(/say "hi" \d+/)]);
    expect(parsed.texts).toEqual(['"leader":"true"']);
    expect(alertHits(parsed, 'they say "hi" 42')).toEqual([String(/say "hi" \d+/)]);
  });

  it('takes an extract after a search, the values of an in as texts, and reads no Log inside a text (L1)', () => {
    const rule = [
      "query: '''",
      'ContainerAppConsoleLogs',
      '| where Log contains "Log in failed"',
      `| extend Code = extract(@'"code":"([a-z_]+)"', 1, Log)`,
      '| where Code in ("a_b", "c_d")',
      '| summarize Hits = count() by Code',
      "'''",
    ].join('\n');
    const parsed = parseAlerts(rule, { wiring: false });
    expect(parsed.operators).toEqual(['contains']);
    expect(parsed.texts).toEqual(['Log in failed', 'a_b', 'c_d']);
    expect(parsed.stages).toEqual([
      ['source table', 'where Log contains', 'extend extract', 'where in', 'summarize'],
    ]);
    expect(blankStrings(`x "a b" @"c ""d" 'e\\'f'`)).toBe(`x "___" @"_____" '____'`);
    // A query that does not start at the table is refused.
    expect(() =>
      parseAlerts(`query: '''\n| where Log contains "x"\n'''`, { wiring: false }),
    ).toThrow(/alerts\.bicep/);
  });

  // Low 1 of the P2-26-b re-check: every query chooses its lines by a text of Log, and the Bicep fills only the two
  // placeholders, with a source that is one app or job.
  it.each([
    ['a query with no search of Log', '| where __SOURCE__\n| summarize Hits = count()'],
    [
      'a case whose default is not empty',
      '| extend P = case(Log contains "a", "a", "other")\n| where isnotempty(P)\n| summarize Hits = count()',
    ],
    [
      'a case with no isnotempty',
      '| extend P = case(Log contains "a", "a", "")\n| summarize Hits = count()',
    ],
    [
      'an isnotempty of another column',
      '| extend P = case(Log contains "a", "a", "")\n| where isnotempty(Q)\n| summarize Hits = count()',
    ],
    [
      'a placeholder the Bicep does not fill',
      '| where Log contains "a"\n| where X > __OTHER__\n| summarize Hits = count()',
    ],
  ])('refuses %s (Low 1)', (_name, body) => {
    expect(() =>
      parseAlerts(`query: '''\nContainerAppConsoleLogs\n${body}\n'''`, { wiring: false }),
    ).toThrow(/alerts\.bicep/);
  });

  it('takes a case with an empty default and its not-empty filter as the search of a query (Low 1)', () => {
    const rule = `query: '''\nContainerAppConsoleLogs\n| extend P = case(Log contains "a", "a", "")\n| where isnotempty(P)\n| summarize Hits = count() by P\n'''`;
    expect(parseAlerts(rule, { wiring: false }).texts).toEqual(['a']);
  });

  it('pins how alerts.bicep fills its queries: one app or job per source, and the one replace() (Low 1)', () => {
    expect(() => checkAlertWiring(bicep)).not.toThrow();
    expect(bicep).toContain(PINNED_REPLACE);
    const api = `api: 'ContainerAppName == "\${apiAppName}"'`;
    expect(bicep).toContain(api);
    for (const [name, changed] of [
      ['a source that matches every app', bicep.replace(api, `api: 'ContainerAppName != ""'`)],
      [
        'a source with an or',
        bicep.replace(api, `api: 'ContainerAppName == "\${apiAppName}" or true'`),
      ],
      [
        'another replace()',
        bicep.replace(PINNED_REPLACE, `${PINNED_REPLACE}\n x: replace('a', 'b', 'c')`),
      ],
      [
        'a placeholder filled with another value',
        bicep.replace("'__P95_MS__', string(apiResponseTimeMs)", "'__P95_MS__', 'Log'"),
      ],
      ['a rule naming no listed source', bicep.replace("source: 'worker'", "source: 'other'")],
    ] as const) {
      expect(changed, name).not.toBe(bicep);
      expect(() => parseAlerts(changed), name).toThrow(/alerts\.bicep/);
    }
  });

  it('matches a text in any case, as KQL contains does (Q740)', () => {
    expect(alertHits({ texts: ['ABC.def'], patterns: [] }, 'x abc.DEF y')).toEqual(['ABC.def']);
  });

  it('no field of a metric line can hold one', () => {
    // The fields a caller chooses freely are digits, dots, `+`, `-` and lower-case hex (app, resourceId, the
    // numbers); every alert text has a character outside that set, in any case (KQL contains ignores case), so no
    // free field can hold a whole one.
    for (const text of alerts.texts)
      expect(/[^0-9a-f.+-]/.test(text.toLowerCase()), text).toBe(true);
    expect(CLIENT_TIMING_APP_PATTERN.test('99999.99999.99999+' + 'f'.repeat(40))).toBe(true);
    // Every fixed value, with every free field at its widest, in the line as it is written.
    const widest = {
      bytes: CLIENT_TIMING_MAX_BYTES,
      fps: CLIENT_TIMING_MAX_FPS,
      usedMemoryMb: CLIENT_TIMING_MAX_MEMORY_MB,
      quality: 0.999999,
      resourceId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      resourceVersion: CLIENT_TIMING_MAX_RESOURCE_VERSION,
      app: `99999.99999.99999+${'f'.repeat(40)}`,
    };
    let lines = 0;
    for (const name of CLIENT_TIMING_MARKS)
      for (const delivery of MODEL_DELIVERIES)
        for (const cache of CLIENT_TIMING_CACHES)
          for (const network of CLIENT_TIMING_NETWORKS)
            for (const device of CLIENT_TIMING_DEVICES) {
              const line = JSON.stringify(
                metricLine({
                  mark: name,
                  ms: CLIENT_TIMING_MAX_MS,
                  delivery,
                  cache,
                  network,
                  device,
                  ...widest,
                }),
              );
              expect(alertHits(alerts, line), line).toEqual([]);
              lines++;
            }
    expect(lines).toBeGreaterThan(500);
    expect(
      alertHits(
        alerts,
        JSON.stringify({ metric: CLIENT_TIMING_DROPPED_METRIC, dropped: 1_000_000 }),
      ),
    ).toEqual([]);
  });
});
