import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTIONS,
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
    ['bidi overrides and embeddings removed', 'a‮b‪c‭d', 'abcd'],
    ['bidi isolates removed', 'a⁦b⁧c⁨d⁩e', 'abcde'],
    ['zero-width and marks removed', 'a​b‌c‍d‎e‏f؜g﻿h', 'abcdefgh'],
    ['line and paragraph separators removed', 'a b c', 'abc'],
    ['soft hyphen, CGJ, word joiner removed', 'a­b͏c⁠d', 'abcd'],
    ['Hangul fillers and Khmer vowels removed', 'aᅟbㅤcﾠd឴e', 'abcde'],
    ['variation selectors removed', 'a️b󠄀c', 'abc'],
    ['tag characters removed', 'ok󠁁󠁿', 'ok'],
    ['musical format and shorthand controls removed', 'a𝅳b𛲠c𓐰d', 'abcd'],
    ['interlinear annotation removed', 'a￹b￻c', 'abc'],
    ['a lone surrogate becomes U+FFFD', 'a\uD800b', 'a�b'],
    ['a removed char between two halves never joins them', '\uDB40​\uDC41', '��'],
    ['NFC', 'café', 'café'],
    ['emoji and Arabic kept', 'Pump 3 \u{1F525} مضخة', 'Pump 3 \u{1F525} مضخة'],
    ['no-break space kept', 'a b', 'a b'],
    ['newlines kept', 'line 1\nline 2', 'line 1\nline 2'],
  ])('%s', (_name, input, expected) => {
    expect(cleanDataIssueText(input)).toBe(expected);
    const parsed = text.safeParse(input);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toBe(expected);
  });

  it.each([
    ['empty', ''],
    ['spaces only', '   '],
    ['controls only', '\u0000\u0007‮'],
    ['newlines only', '\n\n\r\n'],
    ['invisible only', '​﻿󠁁'],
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
    expect(text.safeParse(`${'x'.repeat(1000)}${'​'.repeat(500)}`).success).toBe(true);
  });

  it('refuses raw input over 4 code units per allowed character before cleaning', () => {
    expect(text.safeParse(`x${'​'.repeat(4000)}`).success).toBe(false);
    expect(text.safeParse(`x${'​'.repeat(3999)}`).success).toBe(true);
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
  it('lists the six places and matches the database CHECK ^[a-z_]{1,32}$', () => {
    expect(DATA_ISSUE_CONTEXTS).toEqual([
      'device_card',
      'asset_panel',
      'equipment',
      'energy',
      'project',
      'explorer',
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

  it.each(['a\u0000b', 'a\nb', 'a\tb', 'a‮b', 'a​b', 'a󠁁', 'a\uD800'])(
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
    const r = createDataIssueBodySchema.parse({ ...base, description: ' ‮Wrong​ value ' });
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
    ['empty description', { description: '​' }],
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
      updateDataIssueBodySchema.parse({ status: 'resolved', note: ' Checked‮ on site ' }),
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
