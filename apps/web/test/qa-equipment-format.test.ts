import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { ReportedValue } from '../src/components/data/ReportedValue';
import { formatNumber, formatReported } from '../src/features/equipment/format';
import { formatReported as formatProjectReported } from '../src/features/project/format';
import { exactReportedNumber } from '../src/lib/format-reported';

// QA S6-06/S6-07: docs/11 rule 5 caps display at 2 decimals, but hard rule 1 says a value is shown as
// DATOMS reports it and "no data" / zero is never invented. A non-zero value must never read as a zero.
describe('equipment format keeps the meaning of a reported number (hard rule 1)', () => {
  it('a reported 0 stays 0', () => {
    expect(formatReported(0)).toBe('0');
  });

  it('a tiny positive value is not shown as a zero', () => {
    expect(formatReported(0.004)).not.toBe('0');
    expect(formatReported(0.004)).not.toBe('0.00');
  });

  it('a tiny negative value is not shown as "-0"', () => {
    expect(formatReported(-0.004)).not.toBe('-0');
    expect(formatReported(-0.004)).not.toBe('0');
  });

  it('a tiny rated kVA is not shown as a zero', () => {
    expect(formatNumber(0.004)).not.toBe('0');
  });

  it('ordinary values keep at most 2 decimals', () => {
    expect(formatReported(250.5)).toBe('250.5');
    expect(formatReported(12.345)).toBe('12.35');
    expect(formatReported(123456789.126)).toBe('123,456,789.13');
  });

  // The format chosen for S6-06/S6-07 (lib/format-reported, docs/11 rule 5).
  it('shows a value that 2 decimals would round to zero with 2 significant digits', () => {
    expect(formatReported(0.004)).toBe('0.004');
    expect(formatReported(-0.004)).toBe('-0.004');
    expect(formatReported(0.0041234)).toBe('0.0041');
    expect(formatNumber(0.004)).toBe('0.004');
    expect(formatReported(0.005)).toBe('0.01'); // 2 decimals already show it
  });

  it('never shows "-0"', () => {
    expect(formatReported(-0)).toBe('0');
    expect(formatReported(-0.001)).not.toMatch(/^-0$/);
  });

  it('shows 1e15 and more in scientific form, with the exact value available', () => {
    expect(formatReported(1e21)).toBe('1E21');
    expect(formatReported(-1.234e18)).toBe('-1.23E18');
    expect(formatReported(999_999_999_999_999)).toBe('999,999,999,999,999');
    expect(exactReportedNumber(1e21)).toBe('1,000,000,000,000,000,000,000');
    expect(exactReportedNumber(250.5)).toBeUndefined();
  });

  it('keeps text and booleans exactly as sent', () => {
    expect(formatReported('0.004 bar')).toBe('0.004 bar');
    expect(formatReported(false)).toBe('false');
  });

  it('the project page uses the same rules', () => {
    expect(formatProjectReported(0.004)).toBe('0.004');
    expect(formatProjectReported(-0.004)).toBe('-0.004');
    expect(formatProjectReported(1e21)).toBe('1E21');
  });
});

describe('ReportedValue', () => {
  it('puts the exact value of a scientific number in a title and in screen-reader text', () => {
    render(createElement(ReportedValue, { value: 1e21, unit: 'kWh' }));
    const shown = screen.getByText('1E21 kWh');
    expect(shown).toHaveAttribute('title', '1,000,000,000,000,000,000,000 kWh');
    expect(shown).toHaveTextContent('(exact value 1,000,000,000,000,000,000,000)');
  });

  it('adds nothing for an ordinary number', () => {
    render(createElement(ReportedValue, { value: 0.004, unit: 'bar' }));
    const shown = screen.getByText('0.004 bar');
    expect(shown).not.toHaveAttribute('title');
  });
});
