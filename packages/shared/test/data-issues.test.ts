import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
  dataIssueReportedAuditDetailsSchema,
  dataIssueStatusChangedAuditDetailsSchema,
  cleanDataIssueText,
  createDataIssueBodySchema,
  DATA_ISSUE_CONTEXTS,
  dataIssueContextSchema,
  dataIssueItemSchema,
  dataIssueParameterKeySchema,
  dataIssueTextLength,
  dataIssueTextSchema,
  markDataIssuesReadBodySchema,
  myDataIssueItemSchema,
  PERMISSION_KEYS,
  updateDataIssueBodySchema,
} from '../src/index.js';

/** Data issue reports (ADR 0016; plan docs/sprints/Q64-data-issue.md DI-02 "Shared"). */

const P = '0b6f1a52-3f0e-4c38-9f4e-1d2c3b4a5f60';
const A = '7d1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const text = dataIssueTextSchema();

describe('permission keys and audit actions', () => {
  it('has the three data_issue keys', () => {
    for (const k of ['data_issue.report', 'data_issue.read', 'data_issue.resolve']) {
      expect(PERMISSION_KEYS).toContain(k);
    }
  });

  it('has the two audit actions', () => {
    expect(AUDIT_ACTIONS).toContain('data_issue.reported');
    expect(AUDIT_ACTIONS).toContain('data_issue.status_changed');
  });
});

describe('cleanDataIssueText / dataIssueTextSchema (hostile text)', () => {
  it.each([
    ['plain text', 'Fuel level looks wrong', 'Fuel level looks wrong'],
    ['trimmed', '  \n  value is 0 \n ', 'value is 0'],
    ['CRLF and CR become LF', 'a\r\nb\rc', 'a\nb\nc'],
    ['a tab becomes a space', '12.5\t13.0', '12.5 13.0'],
    [
      'C0 controls removed (NUL, BEL, ESC, VT, FF)',
      'a\u0000b\u0007c\u001bd\u000be\u000cf',
      'abcdef',
    ],
    ['DEL and C1 removed (incl. NEL U+0085)', 'a\u007fb\u0085c\u009fd', 'abcd'],
    ['bidi overrides and embeddings removed', 'a\u202Eb\u202Ac\u202Dd', 'abcd'],
    ['bidi isolates removed', 'a\u2066b\u2067c\u2068d\u2069e', 'abcde'],
    [
      'zero-width and marks removed',
      'a\u200Bb\u200Cc\u200Dd\u200Ee\u200Ff\u061Cg\uFEFFh',
      'abcdefgh',
    ],
    ['line and paragraph separators removed', 'a\u2028b\u2029c', 'abc'],
    ['soft hyphen, CGJ, word joiner removed', 'a\u00ADb\u034Fc\u2060d', 'abcd'],
    ['Hangul fillers and Khmer vowels removed', 'a\u115Fb\u3164c\uFFA0d\u17B4e', 'abcde'],
    ['variation selectors removed', 'a\uFE0Fb\uDB40\uDD00c', 'abc'],
    ['tag characters removed', 'ok\uDB40\uDC41\uDB40\uDC7F', 'ok'],
    [
      'musical format and shorthand controls removed',
      'a\uD834\uDD73b\uD82F\uDCA0c\uD80D\uDC30d',
      'abcd',
    ],
    ['interlinear annotation removed', 'a\uFFF9b\uFFFBc', 'abc'],
    ['a lone surrogate becomes U+FFFD', 'a\uD800b', 'a\uFFFDb'],
    ['a removed char between two halves never joins them', '\uDB40\u200B\uDC41', '\uFFFD\uFFFD'],
    ['NFC', 'cafe\u0301', 'caf\u00E9'],
    [
      'emoji and Arabic kept',
      'Pump 3 \u{1F525} \u0645\u0636\u062E\u0629',
      'Pump 3 \u{1F525} \u0645\u0636\u062E\u0629',
    ],
    ['no-break space kept', 'a\u00A0b', 'a\u00A0b'],
    ['newlines kept', 'line 1\nline 2', 'line 1\nline 2'],
    // Security review L3: every other format character (Cf) goes too, and a run of combining marks is cut to 3.
    ['Arabic number sign (Cf) removed', 'a\u{0600}1\u{06DD}2', 'a12'],
    ['Kaithi number sign (Cf, astral) removed', 'a\u{110BD}b', 'ab'],
    ['Mongolian vowel separator and interlinear anchor removed', 'a\u{180E}b\u{FFF9}c', 'abc'],
    ['Zalgo: 10 combining marks keep 3', `x${'\u{0336}'.repeat(10)}y`, `x${'\u{0336}'.repeat(3)}y`],
    ['Zalgo on each letter', `a${'\u{0300}\u{0336}'.repeat(4)}`, `\u{00E0}${'\u{0336}'.repeat(3)}`], // NFC reorders and composes \u{00E0} first, then 3 marks kept
    [
      'Arabic with two diacritics kept (in canonical order)',
      '\u{0645}\u{064E}\u{0651}',
      '\u{0645}\u{064E}\u{0651}',
    ],
  ])('%s', (_name, input, expected) => {
    expect(cleanDataIssueText(input)).toBe(expected);
    const parsed = text.safeParse(input);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['spaces only', '   '],
    ['controls only', '\u0000\u0007\u202E'],
    ['newlines only', '\n\n\r\n'],
    ['invisible only', '\u200B\uFEFF\uDB40\uDC41'],
  ])('refuses text that is empty after cleaning: %s', (_name, input) => {
    expect(text.safeParse(input).success).toBe(false);
  });

  it('counts characters as code points, after cleaning: 1,000 is fine, 1,001 is refused', () => {
    expect(text.safeParse('x'.repeat(1000)).success).toBe(true);
    expect(text.safeParse('x'.repeat(1001)).success).toBe(false);
    // 1,000 emoji are 2,000 UTF-16 code units but 1,000 characters (PostgreSQL char_length).
    const emoji = '\u{1F525}'.repeat(1000);
    expect(dataIssueTextLength(emoji)).toBe(1000);
    expect(text.safeParse(emoji).success).toBe(true);
    // Invisible padding does not count once removed.
    expect(text.safeParse(`${'x'.repeat(1000)}${'\u200B'.repeat(500)}`).success).toBe(true);
  });

  it('refuses raw input over 4 code units per allowed character before cleaning', () => {
    expect(text.safeParse(`x${'\u200B'.repeat(4000)}`).success).toBe(false);
    expect(text.safeParse(`x${'\u200B'.repeat(3999)}`).success).toBe(true);
  });

  it('keeps at most 20 lines', () => {
    const lines = (n: number): string =>
      Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
    expect(text.safeParse(lines(20)).success).toBe(true);
    expect(text.safeParse(lines(21)).success).toBe(false);
    expect(text.safeParse(lines(21).replace(/\n/g, '\r\n')).success).toBe(false);
    // Trailing blank lines are trimmed before counting.
    expect(text.safeParse(`${lines(20)}\n\n\n`).success).toBe(true);
  });

  it('honours a smaller maximum', () => {
    const short = dataIssueTextSchema(10);
    expect(short.safeParse('0123456789').success).toBe(true);
    expect(short.safeParse('0123456789a').success).toBe(false);
  });
});

describe('dataIssueContextSchema', () => {
  it('lists the eight places and matches the database CHECK ^[a-z_]{1,32}$', () => {
    expect(DATA_ISSUE_CONTEXTS).toEqual([
      'device_card',
      'asset_panel',
      'equipment',
      'energy',
      'project',
      'explorer',
      'equipment_box',
      'energy_box',
    ]);
    for (const c of DATA_ISSUE_CONTEXTS) expect(c).toMatch(/^[a-z_]{1,32}$/);
    expect(dataIssueContextSchema.safeParse('portfolio').success).toBe(false);
    expect(dataIssueContextSchema.safeParse('Device_Card').success).toBe(false);
  });
});

describe('dataIssueParameterKeySchema', () => {
  it('accepts a key exactly as stored, 1 to 128 characters', () => {
    expect(dataIssueParameterKeySchema.parse('fuel_level')).toBe('fuel_level');
    expect(dataIssueParameterKeySchema.parse(' odd key ')).toBe(' odd key ');
    expect(dataIssueParameterKeySchema.safeParse('k'.repeat(128)).success).toBe(true);
    expect(dataIssueParameterKeySchema.safeParse('k'.repeat(129)).success).toBe(false);
    expect(dataIssueParameterKeySchema.safeParse('').success).toBe(false);
  });

  it.each(['a\u0000b', 'a\nb', 'a\tb', 'a\u202Eb', 'a\u200Bb', 'a\uDB40\uDC41', 'a\uD800'])(
    'refuses an unsafe key %j',
    (key) => {
      expect(dataIssueParameterKeySchema.safeParse(key).success).toBe(false);
    },
  );
});

describe('createDataIssueBodySchema', () => {
  const base = { projectId: P, context: 'device_card', description: 'Looks wrong' };
  const now = Date.now();
  const iso = (ms: number): string => new Date(ms).toISOString();

  it('accepts a project-only report and cleans the description', () => {
    const r = createDataIssueBodySchema.parse({
      ...base,
      description: ' \u202EWrong\u200B value ',
    });
    expect(r).toEqual({ ...base, description: 'Wrong value' });
  });

  it('accepts a full report', () => {
    const body = {
      ...base,
      assetId: A,
      parameterKey: 'fuel_level',
      dataFrom: iso(now - 86_400_000),
      dataTo: iso(now - 3_600_000),
      context: 'explorer',
    };
    expect(createDataIssueBodySchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ['unknown field (reportedBy from the body)', { reportedBy: A }],
    ['parameterKey without assetId', { parameterKey: 'fuel_level' }],
    ['dataTo without dataFrom', { dataTo: new Date(Date.now() - 1000).toISOString() }],
    [
      'dataTo not after dataFrom',
      { dataFrom: '2026-01-02T00:00:00Z', dataTo: '2026-01-02T00:00:00Z' },
    ],
    ['range over 400 days', { dataFrom: '2024-01-01T00:00:00Z', dataTo: '2025-02-05T00:00:00Z' }],
    ['dataFrom before 2000', { dataFrom: '1999-12-31T23:59:59Z' }],
    ['dataFrom in the future', { dataFrom: new Date(Date.now() + 3_600_000).toISOString() }],
    ['unknown context', { context: 'portfolio' }],
    ['bad project id', { projectId: 'not-a-uuid' }],
    ['empty description', { description: '\u200B' }],
    ['description over 1,000', { description: 'x'.repeat(1001) }],
  ])('refuses %s', (_name, patch) => {
    expect(createDataIssueBodySchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });

  it('allows a reading time a few minutes ahead (clock skew)', () => {
    expect(
      createDataIssueBodySchema.safeParse({ ...base, dataFrom: iso(Date.now() + 5 * 60_000) })
        .success,
    ).toBe(true);
  });
});

describe('read and resolve bodies', () => {
  it('mark read: ids or all, not both', () => {
    expect(markDataIssuesReadBodySchema.safeParse({ ids: [P] }).success).toBe(true);
    expect(markDataIssuesReadBodySchema.safeParse({ all: true }).success).toBe(true);
    expect(markDataIssuesReadBodySchema.safeParse({ all: true, projectId: P }).success).toBe(true);
    expect(markDataIssuesReadBodySchema.safeParse({ ids: [P], all: true }).success).toBe(false);
    expect(markDataIssuesReadBodySchema.safeParse({ ids: [P], projectId: P }).success).toBe(false);
    expect(markDataIssuesReadBodySchema.safeParse({ ids: [] }).success).toBe(false);
    expect(markDataIssuesReadBodySchema.safeParse({ ids: Array(201).fill(P) }).success).toBe(false);
    expect(markDataIssuesReadBodySchema.safeParse({}).success).toBe(false);
  });

  it('resolve with an optional cleaned note, or open with nothing else', () => {
    expect(updateDataIssueBodySchema.parse({ status: 'resolved' })).toEqual({ status: 'resolved' });
    expect(
      updateDataIssueBodySchema.parse({ status: 'resolved', note: ' Checked\u202E on site ' }),
    ).toEqual({
      status: 'resolved',
      note: 'Checked on site',
    });
    expect(updateDataIssueBodySchema.parse({ status: 'open' })).toEqual({ status: 'open' });
    expect(updateDataIssueBodySchema.safeParse({ status: 'open', note: 'x' }).success).toBe(false);
    expect(
      updateDataIssueBodySchema.safeParse({ status: 'resolved', note: 'x'.repeat(1001) }).success,
    ).toBe(false);
    expect(updateDataIssueBodySchema.safeParse({ status: 'closed' }).success).toBe(false);
  });
});

describe('response items', () => {
  const mine = {
    id: P,
    reportedAt: '2026-12-10T08:00:00.000Z',
    project: { id: P, name: 'Project A' },
    asset: { id: A, name: 'DG 1' },
    parameter: { key: 'fuel_level', displayName: null },
    dataFrom: null,
    dataTo: null,
    context: 'device_card',
    description: 'Looks wrong',
    status: 'open',
    resolvedAt: null,
    resolutionNote: null,
  };

  it('the reporter never gets the resolver', () => {
    expect(myDataIssueItemSchema.parse(mine)).toEqual(mine);
    expect(Object.keys(myDataIssueItemSchema.shape)).not.toContain('resolvedBy');
    expect(Object.keys(myDataIssueItemSchema.shape)).not.toContain('reporter');
  });

  it('a recipient gets the reporter, the resolver and the read state', () => {
    const item = {
      ...mine,
      asset: { id: A, name: 'DG 1', externalId: '36390' },
      reporter: { id: A, displayName: null },
      resolvedBy: null,
      read: false,
    };
    expect(dataIssueItemSchema.parse(item)).toEqual(item);
  });
});

describe('audit details (security review L4: never the description or the note)', () => {
  const reported = { projectId: P, assetId: A, parameterKey: 'fuel_level', context: 'device_card' };
  const changed = { projectId: P, before: 'open', after: 'resolved', noteLength: 12 };

  it('accept the planned keys', () => {
    expect(dataIssueReportedAuditDetailsSchema.parse(reported)).toEqual(reported);
    expect(
      dataIssueReportedAuditDetailsSchema.parse({ ...reported, assetId: null, parameterKey: null }),
    ).toMatchObject({ assetId: null, parameterKey: null });
    expect(dataIssueStatusChangedAuditDetailsSchema.parse(changed)).toEqual(changed);
    expect(
      dataIssueStatusChangedAuditDetailsSchema.parse({ ...changed, noteLength: 0 }),
    ).toBeTruthy();
  });

  it.each(['description', 'note', 'resolutionNote', 'text'])('throw on an extra key: %s', (key) => {
    expect(() =>
      dataIssueReportedAuditDetailsSchema.parse({ ...reported, [key]: 'free text' }),
    ).toThrow();
    expect(() =>
      dataIssueStatusChangedAuditDetailsSchema.parse({ ...changed, [key]: 'free text' }),
    ).toThrow();
  });

  it('refuse out-of-range values', () => {
    expect(() =>
      dataIssueReportedAuditDetailsSchema.parse({ ...reported, parameterKey: 'k'.repeat(129) }),
    ).toThrow();
    expect(() =>
      dataIssueReportedAuditDetailsSchema.parse({ ...reported, context: 'x'.repeat(33) }),
    ).toThrow();
    expect(() =>
      dataIssueReportedAuditDetailsSchema.parse({ ...reported, context: 'Device card' }),
    ).toThrow();
    expect(() =>
      dataIssueReportedAuditDetailsSchema.parse({ projectId: P, context: 'project' }),
    ).toThrow();
    expect(() =>
      dataIssueStatusChangedAuditDetailsSchema.parse({ ...changed, noteLength: 1001 }),
    ).toThrow();
    expect(() =>
      dataIssueStatusChangedAuditDetailsSchema.parse({ ...changed, noteLength: -1 }),
    ).toThrow();
    expect(() =>
      dataIssueStatusChangedAuditDetailsSchema.parse({ ...changed, after: 'closed' }),
    ).toThrow();
  });
});
