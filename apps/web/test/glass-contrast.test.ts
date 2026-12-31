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
 * UI-01: text on a glass panel must pass WCAG AA (4.5:1) over the brightest imagery under it. The panel is the glass
 * tint at --glass-opacity over the map; the worst case for light text is pure white imagery (and for dark text,
 * pure black). The blur only averages the imagery, so the extreme is the bound.
 */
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
const opacity = Number(additions.match(/--glass-opacity:\s*(\d+)%/)?.[1]) / 100;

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

describe('glass keeps text at AA over any imagery', () => {
  it('the glass opacity is set', () => {
    expect(opacity).toBeGreaterThan(0.5);
    expect(opacity).toBeLessThanOrEqual(1);
  });

  it.each(['fg', 'fg-muted'])('dark: --%s on glass over white imagery', (name) => {
    const tint = hex(dark, 'glass-tint')!;
    const text = hex(dark, name)!;
    expect(contrast(text, composite(tint, opacity, '#ffffff'))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['fg', 'fg-muted'])('dark: --%s on glass over black imagery', (name) => {
    const tint = hex(dark, 'glass-tint')!;
    const text = hex(dark, name)!;
    expect(contrast(text, composite(tint, opacity, '#000000'))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['fg', 'fg-muted'])('parked light theme: --%s on glass over black imagery', (name) => {
    const tint = hex(additions, 'glass-tint')!;
    const text = hex(light, name)!;
    expect(contrast(text, composite(tint, opacity, '#000000'))).toBeGreaterThanOrEqual(4.5);
  });

  it('dark: the status markers stay at 3:1 on glass over white imagery', () => {
    const tint = hex(dark, 'glass-tint')!;
    const glass = composite(tint, opacity, '#ffffff');
    for (const token of [
      'status-running',
      'status-idle',
      'status-off',
      'status-unknown',
      'focus-ring',
    ]) {
      expect(contrast(hex(dark, token)!, glass), token).toBeGreaterThanOrEqual(3);
    }
  });
});
