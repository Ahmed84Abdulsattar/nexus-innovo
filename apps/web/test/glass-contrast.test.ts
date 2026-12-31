import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/*
 * UI-01: text on a glass panel must pass WCAG AA (4.5:1), and status marks 3:1, over the brightest thing under it.
 * The panel is a tint at an opacity over the map. Two tints (gate 2 design system): `--glass-*` over the dark
 * basemap, whose brightest colour is its label colour (docs/design/system, `--m-label` #93A8A9), and the denser
 * `--glass-satellite-*` over imagery, whose brightest is pure white. The blur only averages what is under it, so
 * the extreme is the bound.
 */
const BASEMAP_BRIGHTEST = '#93a8a9';
const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

function blockAt(selector: string, from = 0): string {
  const start = css.indexOf(selector, from);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
}
const hex = (body: string, name: string) =>
  body.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\b`))?.[1];

const firstRoot = css.indexOf(':root');
const additions = blockAt(':root', css.indexOf(':root', firstRoot + 1));
const light = blockAt(':root');
const dark = blockAt("[data-theme='dark']");
/** A percentage token of a block, as a fraction. */
const percent = (body: string, name: string) =>
  Number(body.match(new RegExp(`--${name}:\\s*(\\d+)%`))?.[1]) / 100;
const themes = {
  dark: {
    text: dark,
    glass: { tint: hex(dark, 'glass-tint')!, opacity: percent(dark, 'glass-opacity') },
    satellite: {
      tint: hex(dark, 'glass-satellite-tint')!,
      opacity: percent(dark, 'glass-satellite-opacity'),
    },
  },
  'parked light': {
    text: light,
    glass: { tint: hex(additions, 'glass-tint')!, opacity: percent(additions, 'glass-opacity') },
    satellite: {
      tint: hex(additions, 'glass-satellite-tint')!,
      opacity: percent(additions, 'glass-satellite-opacity'),
    },
  },
};

/** The tint over the imagery, as the browser composites it (sRGB). */
function composite(tint: string, alpha: number, under: string): string {
  const channel = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(channel(tint, i) * alpha + channel(under, i) * (1 - alpha))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

describe.each(Object.entries(themes))('%s: glass keeps text at AA', (name, t) => {
  it('every glass token is set', () => {
    for (const g of [t.glass, t.satellite]) {
      expect(g.tint).toMatch(/^#[0-9a-f]{6}$/i);
      expect(g.opacity).toBeGreaterThan(0.5);
      expect(g.opacity).toBeLessThanOrEqual(1);
    }
  });

  // Light text needs the brightest imagery as the bound, dark text (the parked light theme) the darkest.
  const lightText = name === 'dark';
  const worst = lightText
    ? { basemap: BASEMAP_BRIGHTEST, imagery: '#ffffff' }
    : { basemap: '#000000', imagery: '#000000' };

  it.each(['fg', 'fg-muted'])('--%s on glass over the basemap', (token) => {
    const panel = composite(t.glass.tint, t.glass.opacity, worst.basemap);
    expect(contrast(hex(t.text, token)!, panel)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['fg', 'fg-muted'])('--%s on satellite glass over the imagery', (token) => {
    const panel = composite(t.satellite.tint, t.satellite.opacity, worst.imagery);
    expect(contrast(hex(t.text, token)!, panel)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('dark: status marks and the focus ring on glass', () => {
  const t = themes.dark;
  it.each([
    ['glass over the basemap', composite(t.glass.tint, t.glass.opacity, BASEMAP_BRIGHTEST)],
    ['satellite glass over white', composite(t.satellite.tint, t.satellite.opacity, '#ffffff')],
  ])('%s: at least 3:1', (_name, panel) => {
    for (const token of [
      'status-running',
      'status-idle',
      'status-maintenance',
      'status-off',
      'status-unknown',
      'focus-ring',
    ]) {
      expect(contrast(hex(dark, token)!, panel), token).toBeGreaterThanOrEqual(3);
    }
  });
});
