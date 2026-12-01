/** Number and label helpers of the explorer (docs/11 Data display rule 5). */
const numbers = new Intl.NumberFormat('en-AE', { maximumFractionDigits: 2 });
const integers = new Intl.NumberFormat('en-AE', { maximumFractionDigits: 0 });

/** A reported value as text: numbers with at most 2 decimals, text and booleans exactly as sent. */
export function formatValue(value: string | number | boolean): string {
  return typeof value === 'number' ? numbers.format(value) : String(value);
}

export function formatNumber(value: number): string {
  return numbers.format(value);
}

export function formatCount(value: number): string {
  return integers.format(value);
}

/** "kW" or "" (no unit: the raw key is shown without one). */
export function unitSuffix(unit: string | null | undefined): string {
  return unit ? ` ${unit}` : '';
}
