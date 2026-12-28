import { describe, expect, it } from 'vitest';
import { CSV_BOM, csvNumber, csvRow, csvText, dubaiLocal } from '../src/modules/explorer/csv.js';
import { ExportLimiter } from '../src/modules/explorer/export-limiter.js';

describe('explorer CSV writing (R-50)', () => {
  it('the byte order mark is the three bytes EF BB BF in UTF-8', () => {
    expect([...Buffer.from(CSV_BOM, 'utf8')]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1'])(
    'prefixes %j with an apostrophe so a spreadsheet shows it as text',
    (value) => {
      expect(csvText(value).startsWith(`"'`)).toBe(true);
    },
  );

  it('always quotes text and doubles quotes (also for ; separator locales)', () => {
    expect(csvText('DG north')).toBe('"DG north"');
    expect(csvText('a;b')).toBe('"a;b"');
    expect(csvText('a,b')).toBe('"a,b"');
    expect(csvText('say "hi"')).toBe('"say ""hi"""');
    expect(csvText('two\nlines')).toBe('"two\nlines"');
    expect(csvText('x=1')).toBe('"x=1"');
  });

  it('writes null as an empty cell, never 0', () => {
    expect(csvText(null)).toBe('');
    expect(csvNumber(null)).toBe('');
    expect(csvNumber(Number.NaN)).toBe('');
    expect(csvNumber(0)).toBe('0');
    expect(csvNumber(-5.25)).toBe('-5.25');
  });

  it('ends a row with CRLF', () => {
    expect(csvRow(['a', 'b'])).toBe('a,b\r\n');
  });

  it('shows the local time in Asia/Dubai', () => {
    expect(dubaiLocal('2026-11-29T20:00:00.000Z')).toBe('2026-11-30 00:00:00');
  });
});

describe('export limiter (A-M2b)', () => {
  it('allows one export per user and two per instance, and releases once', () => {
    const l = new ExportLimiter();
    const a = l.acquire('u1');
    expect(() => l.acquire('u1')).toThrow();
    const b = l.acquire('u2');
    expect(() => l.acquire('u3')).toThrow();
    a();
    a(); // a second release changes nothing
    expect(() => l.acquire('u3')).not.toThrow();
    b();
  });
});
