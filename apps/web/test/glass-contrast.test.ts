import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASEMAP_TINT_TOKENS } from '../src/components/map/arcgis/basemapTint';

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
 * UI-01: text on a glass panel must pass WCAG AA (4.5:1), and status marks and the focus ring 3:1, over the
 * brightest thing a panel can sit on. The panel is a tint at an opacity over the map; the blur only averages what is
 * under it, so the brightest colour is the bound.
 * - 2D: the dark basemap, tinted to the `--map-*` tokens (components/map/arcgis/basemapTint.ts). Its brightest
 *   colour is the brightest of those tokens (the label colour, #93A8A9). A layer the tint cannot classify keeps
 *   Esri's own dark value; Esri's Dark Gray Canvas has brighter city labels (#E1E3DE, read from its reference style
 *   on 2026-12-31), which is why text on glass is `fg` or `fg-secondary` and never `fg-muted`.
 * - Satellite and 3D: imagery, whose brightest is pure white.
 */
const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** Every block with this exact selector, merged in file order. */
function block(selector: string): string {
  const escaped = selector.replace(/[[\]'.]/g, '\\$&');
  return [...css.matchAll(new RegExp(`^${escaped} \\{([\\s\\S]*?)^\\}`, 'gm'))]
    .map((m) => m[1]!)
    .join('\n');
}
const value = (body: string, name: string) =>
  [...body.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, 'g'))].at(-1)?.[1]?.trim();
const hex = (body: string, name: string) => {
  const v = value(body, name);
  return v && /^#[0-9a-f]{6}$/i.test(v) ? v : undefined;
};
const percent = (body: string, name: string) => Number(value(body, name)?.replace('%', '')) / 100;

const light = block(':root');
const dark = `${light}\n${block("[data-theme='dark']")}`;

/** The tint over what is under it, as the browser composites it (sRGB). */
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

const glass = (body: string) => ({
  basemap: { tint: hex(body, 'glass-tint')!, opacity: percent(body, 'glass-opacity') },
  imagery: {
    tint: hex(body, 'glass-satellite-tint')!,
    opacity: percent(body, 'glass-satellite-opacity'),
  },
  pan: { tint: hex(body, 'glass-tint')!, opacity: percent(body, 'glass-pan-opacity') },
});

/** The brightest colour of the tinted dark basemap: the brightest `--map-*` token. */
const tinted = Object.values(BASEMAP_TINT_TOKENS).map((token) => hex(dark, token)!);
const BASEMAP_BRIGHTEST = tinted.reduce((a, b) => (luminance(b) > luminance(a) ? b : a));

describe('the glass tokens (gate 2)', () => {
  it('dark: 78% over 2D, 88% over satellite and 3D, 92% while the map moves', () => {
    const g = glass(dark);
    expect(g.basemap.opacity).toBe(0.78);
    expect(g.imagery.opacity).toBe(0.88);
    expect(g.pan.opacity).toBe(0.92);
    for (const t of [g.basemap.tint, g.imagery.tint]) expect(t).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('every --map-* token of the basemap tint is set in dark; the brightest is the label', () => {
    expect(tinted.every(Boolean)).toBe(true);
    expect(BASEMAP_BRIGHTEST).toBe(hex(dark, 'map-label'));
  });
});

describe('dark: text on glass is AA over the brightest thing under it', () => {
  const g = glass(dark);
  const cases = [
    [
      '2D glass over the tinted basemap',
      composite(g.basemap.tint, g.basemap.opacity, BASEMAP_BRIGHTEST),
    ],
    [
      'panning glass over the tinted basemap',
      composite(g.pan.tint, g.pan.opacity, BASEMAP_BRIGHTEST),
    ],
    ['imagery glass over white', composite(g.imagery.tint, g.imagery.opacity, '#ffffff')],
  ] as const;

  it.each(cases)('%s: fg and fg-secondary at least 4.5:1', (_name, panel) => {
    for (const token of ['fg', 'fg-secondary']) {
      expect(contrast(hex(dark, token)!, panel), token).toBeGreaterThanOrEqual(4.5);
    }
  });

  // The light layer's inner highlight (--edge-hi) adds at most 4% white where text can sit (sheet 11).
  it.each(cases)(
    '%s: fg and fg-secondary still AA under the 4%% edge highlight',
    (_name, panel) => {
      const lit = composite('#ffffff', 0.04, panel);
      for (const token of ['fg', 'fg-secondary']) {
        expect(contrast(hex(dark, token)!, lit), token).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(cases)('%s: status marks and the focus ring at least 3:1', (_name, panel) => {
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

describe('the parked light theme: dark text on glass over the darkest thing under it', () => {
  const g = glass(light);
  it.each([
    ['basemap glass', composite(g.basemap.tint, g.basemap.opacity, '#000000')],
    ['imagery glass', composite(g.imagery.tint, g.imagery.opacity, '#000000')],
  ])('%s: fg and fg-secondary at least 4.5:1', (_name, panel) => {
    for (const token of ['fg', 'fg-secondary']) {
      expect(contrast(hex(light, token)!, panel), token).toBeGreaterThanOrEqual(4.5);
    }
  });
});
