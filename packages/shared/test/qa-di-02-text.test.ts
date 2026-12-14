import { describe, expect, it } from 'vitest';
import {
  cleanDataIssueText,
  dataIssueParameterKeySchema,
  dataIssueReportedAuditDetailsSchema,
  dataIssueTextLength,
  dataIssueTextSchema,
} from '../src/index.js';

/**
 * QA for DI-02 (plan docs/sprints/Q64-data-issue.md section 7 item 1): edge cases of cleanDataIssueText that
 * test/data-issues.test.ts does not try. The database side of the fuzz is apps/api/test/qa-di-02-data-issue-db.test.ts.
 */

const text = dataIssueTextSchema();
/** The longest run of combining marks in a text. */
const longestMarkRun = (s: string): number =>
  Math.max(0, ...(s.match(/\p{M}+/gu) ?? []).map((run) => Array.from(run).length));

describe('QA DI-02: combining-mark cap and NFC', () => {
  // cleanDataIssueText used to cut a mark run to 3 BEFORE NFC (fixed: NFC, cap, NFC). NFC can lengthen a run: U+0344 (composition
  // exclusion) becomes U+0308 U+0301, and U+0F73 becomes U+0F71 U+0F72 (then canonical reordering). So the result can
  // carry 5 or 6 marks on one base, and cleaning a cleaned text changes it again. Low: the run was still bounded (at
  // most 2x), and the database has no mark rule.
  it('caps a run at 3 marks even when NFC expands a mark (U+0344, U+0F73)', () => {
    expect(longestMarkRun(cleanDataIssueText(`x${'\u0344'.repeat(3)}`))).toBeLessThanOrEqual(3);
    expect(longestMarkRun(cleanDataIssueText(`x${'\u0F73'.repeat(5)}`))).toBeLessThanOrEqual(3);
  });

  it('is idempotent when NFC expands a mark: clean(clean(x)) === clean(x)', () => {
    const once = cleanDataIssueText(`x${'\u0344'.repeat(3)}`);
    expect(cleanDataIssueText(once)).toBe(once);
  });

  it('shows the output after the fix (before: 1e8d 301 308 301 308 301 and 78 f71 f71 f71 f72 f72 f72)', () => {
    const hex = (s: string) => Array.from(s, (c) => c.codePointAt(0)!.toString(16)).join(' ');
    expect(hex(cleanDataIssueText(`x${'\u0344'.repeat(3)}`))).toBe('1e8d 301 308 301');
    expect(hex(cleanDataIssueText(`x${'\u0F73'.repeat(5)}`))).toBe('78 f71 f71 f71');
  });

  it('is idempotent on ordinary hostile text (bidi, zero-width, tags, CRLF, ordinary Zalgo)', () => {
    for (const raw of [
      'a\u202Eb\u200Bc\u2066d\u{E0041}e',
      'one\r\ntwo\rthree\n\n',
      `z${'\u0336'.repeat(30)}`,
      `a${'\u0300\u0336'.repeat(10)}`,
      '\uFEFF  padded\u00A0 ',
      'e\u0301\u0301\u0301\u0301',
    ]) {
      const once = cleanDataIssueText(raw);
      expect(cleanDataIssueText(once), JSON.stringify(raw)).toBe(once);
    }
  });
});

describe('QA DI-02: length and line boundaries', () => {
  it('1,000 astral characters pass and 1,001 are refused (code points, not UTF-16 units)', () => {
    expect(text.safeParse('\u{1F600}'.repeat(1_000)).success).toBe(true);
    expect(text.safeParse('\u{1F600}'.repeat(1_001)).success).toBe(false);
  });

  it('counts after cleaning: 1,000 characters padded with 500 removed ones pass', () => {
    expect(
      text.safeParse(`${'\u200B'.repeat(250)}${'a'.repeat(1_000)}${'\u202E'.repeat(250)}`).success,
    ).toBe(true);
  });

  it('refuses raw input over 4,000 UTF-16 units before cleaning, even if it would clean down to one character', () => {
    expect(text.safeParse(`a${'\u200B'.repeat(3_999)}`).success).toBe(true);
    expect(text.safeParse(`a${'\u200B'.repeat(4_000)}`).success).toBe(false);
  });

  it('NFC can lengthen a text past the limit: 400 U+FB2C (one each) become 1,200 code points and are refused', () => {
    // Info: the dialog's live count (raw code points) would show 400 / 1,000. Hebrew presentation forms only.
    expect(dataIssueTextLength(cleanDataIssueText('שּׁ'.repeat(400)))).toBe(1_200);
    expect(text.safeParse('שּׁ'.repeat(400)).success).toBe(false);
  });

  it.each([
    ['20 lines, CRLF', Array(20).fill('a').join('\r\n'), true],
    ['21 lines, CRLF', Array(21).fill('a').join('\r\n'), false],
    ['21 lines, lone CR', Array(21).fill('a').join('\r'), false],
    [
      '21 lines, mixed',
      `${Array(10).fill('a').join('\r\n')}\n${Array(11).fill('b').join('\r')}`,
      false,
    ],
    [
      '20 lines plus trailing blank lines (trimmed)',
      `${Array(20).fill('a').join('\n')}\r\n\r\n \n`,
      true,
    ],
    [
      '20 lines plus leading blank lines (trimmed)',
      `\n\n\r\n${Array(20).fill('a').join('\n')}`,
      true,
    ],
    [
      '21 lines where one is blank',
      Array(21).fill('a').join('\n').replace('a\na\n', 'a\n\n'),
      false,
    ],
    ['U+2028 is not a line (removed)', Array(30).fill('a').join('\u2028'), true],
    ['VT / FF / NEL are not lines (removed)', Array(30).fill('a').join('\u000B\u000C\u0085'), true],
  ])('%s', (_, raw, ok) => {
    expect(text.safeParse(raw).success).toBe(ok);
  });

  it('lone surrogates become U+FFFD and never join into a new character after stripping', () => {
    expect(cleanDataIssueText('a\uD83D\u200B\uDE00b')).toBe('a��b');
    expect(cleanDataIssueText('\uDFFF\uD800')).toBe('��');
  });

  it('removes joiners and tags from emoji sequences (by design: they are in the docs/07 list) (Info)', () => {
    expect(cleanDataIssueText('\u{1F468}\u200D\u{1F469}')).toBe('\u{1F468}\u{1F469}');
    expect(
      cleanDataIssueText('\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'),
    ).toBe('\u{1F3F4}');
  });

  it('a text of only Unicode spaces (U+3000, U+00A0, U+2007) is empty after cleaning and refused', () => {
    expect(text.safeParse('\u3000\u00A0\u2007').success).toBe(false);
  });
});

describe('QA DI-02: parameter key length agrees across zod, the audit schema and the database (code points)', () => {
  it('128 astral characters pass and 129 are refused in both schemas', () => {
    const key = (n: number) => '\u{1D400}'.repeat(n);
    expect(dataIssueParameterKeySchema.safeParse(key(128)).success).toBe(true);
    expect(dataIssueParameterKeySchema.safeParse(key(129)).success).toBe(false);
    const base = {
      projectId: '7d1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
      assetId: null,
      context: 'project',
    };
    expect(
      dataIssueReportedAuditDetailsSchema.safeParse({ ...base, parameterKey: key(128) }).success,
    ).toBe(true);
    expect(
      dataIssueReportedAuditDetailsSchema.safeParse({ ...base, parameterKey: key(129) }).success,
    ).toBe(false);
  });
});
