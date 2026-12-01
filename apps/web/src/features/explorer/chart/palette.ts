import { useSyncExternalStore } from 'react';
import type { ChartPalette } from './option';

/** Series colours: the `--chart-N` tokens of styles/tokens.css (no colour is written here). */
export const SERIES_TOKENS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `--chart-${n}`);

/** The CSS `var()` of a series position, for HTML swatches next to the chart. */
export const seriesColorVar = (index: number) =>
  `var(${SERIES_TOKENS[index % SERIES_TOKENS.length]})`;

/** Reads the current theme's token values; the chart draws on a canvas, which cannot read `var()`. */
export function readPalette(): ChartPalette {
  const style = getComputedStyle(document.documentElement);
  const get = (name: string) => style.getPropertyValue(name).trim();
  return {
    series: SERIES_TOKENS.map(get),
    text: get('--fg'),
    muted: get('--fg-muted'),
    grid: get('--border'),
    surface: get('--surface-raised'),
    font: get('--font-sans'),
  };
}

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

/** The current `data-theme`, so the chart re-reads the palette when the theme changes. */
export function useThemeName(): string {
  return useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset['theme'] ?? 'light',
    () => 'light',
  );
}
