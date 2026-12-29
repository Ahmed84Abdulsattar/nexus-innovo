import { describe, expect, it } from 'vitest';
import {
  formatSummary,
  formatValue,
  markdownTable,
  median,
  p95,
  summarise,
} from '../src/lib/stats.js';

describe('stats', () => {
  it('takes the median of an odd and an even count', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('takes the 95th percentile by nearest rank: with five runs, the slowest', () => {
    expect(p95([10, 20, 30, 40, 50])).toBe(50);
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
    expect(p95([7])).toBe(7);
    expect(p95([])).toBeNull();
  });

  it('leaves out what was not measured, and says so with a dash, never a zero', () => {
    expect(summarise([null, undefined, Number.NaN])).toBeNull();
    expect(summarise([100, null, 300])).toEqual({ n: 2, median: 200, p95: 300 });
    expect(formatSummary(null, 'ms')).toBe('—');
    expect(formatValue(null, 'bytes')).toBe('—');
  });

  it('formats times, sizes and frame rates', () => {
    expect(formatValue(1234.4, 'ms')).toBe('1234 ms');
    expect(formatValue(12_345, 'ms')).toBe('12.3 s');
    expect(formatValue(2048, 'bytes')).toBe('2.0 kB');
    expect(formatValue(3 * 1024 * 1024, 'bytes')).toBe('3.00 MB');
    expect(formatValue(59.94, 'fps')).toBe('59.9');
    expect(formatSummary({ n: 5, median: 100, p95: 250 }, 'ms')).toBe('100 ms / 250 ms');
  });

  it('writes a markdown table', () => {
    expect(markdownTable(['a', 'b'], [['1', '2']])).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
  });
});
