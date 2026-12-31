import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BLOOM_PIN_SIZE,
  PIN_SIZE,
  pinSvg,
  projectPinSvg,
} from '../src/components/map/arcgis/pinSvg';
import { siteBoundarySymbol } from '../src/components/map/arcgis/symbols';
import { BLUR_OPACITY, nowLineStyle, seriesGlow, withAlpha } from '../src/lib/light-layer';

/* The light layer of gate 2 sheet 11 (docs/11 "Light layer"). */
const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8');
const tokens = read('src/styles/tokens.css');
const tailwind = read('src/styles/tailwind.css');

describe('light layer tokens', () => {
  const dark = tokens.slice(
    tokens.indexOf("[data-theme='dark']"),
    tokens.indexOf('.surface-slate {'),
  );
  it.each([
    'neon',
    'neon-line',
    'neon-bloom',
    'neon-bloom-f',
    'edge-light',
    'edge-hi',
    'sweep',
    'sweep-strong',
    'sweep-card',
    'dur-sweep',
    'ease-sweep',
    'white-bloom-f',
    'hover-bloom-f',
    'rim-light-f',
    'hover-wash',
    'hover-edge',
    'aqua-rim',
    'now-bloom-f',
  ])('--%s is set in dark', (name) => {
    expect(dark).toMatch(new RegExp(`--${name}:`));
  });

  it('the inner highlight is at most 4% below the top pixel, where text can sit', () => {
    const edge = /--edge-hi:([^;]+);/.exec(dark)![1]!;
    const alphas = [...edge.matchAll(/\/ ([0-9.]+)\)/g)].map((m) => Number(m[1]));
    expect(alphas[0]).toBeLessThanOrEqual(0.09); // the 1 px hairline
    expect(Math.max(...alphas.slice(1))).toBeLessThanOrEqual(0.04);
  });

  it('is off under forced colours and reduced transparency (every light token a no-op)', () => {
    const off = tokens.slice(
      tokens.indexOf('@media (forced-colors: active), (prefers-reduced-transparency: reduce)'),
    );
    expect(off.length).toBeGreaterThan(0);
    for (const name of [
      'lux',
      'neon-line',
      'neon-bloom',
      'edge-light',
      'edge-hi',
      'sweep',
      'sweep-strong',
      'hover-wash',
      'aqua-rim',
    ]) {
      expect(off, name).toMatch(new RegExp(`--${name}:`));
    }
  });

  it('sweeps stop under reduced motion; the static light stays', () => {
    const reduced = tailwind.slice(tailwind.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.sweep-busy::after/);
    expect(reduced).toMatch(/\.skeleton::after/);
    expect(reduced).not.toMatch(/title-tick|neon-edge|edge-light/);
  });

  it('the skeleton uses the sweep, not a pulse', () => {
    const skeleton = tailwind.slice(
      tailwind.indexOf('@utility skeleton'),
      tailwind.indexOf('@utility sweep-busy'),
    );
    expect(skeleton).toMatch(/var\(\s*--sweep/);
    expect(skeleton).toMatch(/nexus-sheen/);
    expect(skeleton).not.toMatch(/pulse|opacity:/);
  });
});

describe('chart glow (ECharts)', () => {
  it('a line glows in its own colour at 40%, 60% on emphasis, the others dim to .28', () => {
    const glow = seriesGlow('#91a6ff', { color: '#91a6ff', width: 2 }, true);
    expect(glow.lineStyle).toEqual({
      color: '#91a6ff',
      width: 2,
      shadowBlur: 8,
      shadowColor: '#91a6ff66',
    });
    expect(glow.emphasis).toEqual({
      focus: 'series',
      lineStyle: { shadowBlur: 14, shadowColor: '#91a6ff99' },
    });
    expect(BLUR_OPACITY).toBe(0.28);
    expect(glow.blur).toEqual({ lineStyle: { opacity: 0.28 }, itemStyle: { opacity: 0.28 } });
  });

  it('no glow when the layer is off or the colour is not hex', () => {
    expect(seriesGlow('#91a6ff', { width: 2 }, false)).toEqual({ lineStyle: { width: 2 } });
    expect(seriesGlow('var(--x)', { width: 2 }, true)).toEqual({ lineStyle: { width: 2 } });
    expect(withAlpha('red', 0.4)).toBeUndefined();
  });

  it('the "Now" line is near-white with a bloom of 6', () => {
    expect(nowLineStyle('#eef4f3', true)).toMatchObject({ color: '#eef4f3', shadowBlur: 6 });
    expect(nowLineStyle('#eef4f3', false)).not.toHaveProperty('shadowBlur');
  });
});

describe('map light (components/map/arcgis only)', () => {
  const base = { color: '#9ef3ee', contrast: '#122023', selectedColor: '#eef4f3', hollow: false };

  it('the selected marker gets a near-white bloom outside its ring, the same for every status', () => {
    const running = pinSvg({ ...base, icon: 'generic', selected: true, bloom: true });
    const idle = pinSvg({
      ...base,
      color: '#f5f2b8',
      icon: 'generic',
      selected: true,
      bloom: true,
    });
    for (const svg of [running, idle]) {
      expect(svg).toContain(`width="${BLOOM_PIN_SIZE}"`);
      expect(svg).toContain('r="17.5" fill="none" stroke="#eef4f3"');
      expect(svg).toContain('<g transform="translate(4 4)">');
    }
    const bloomOf = (svg: string) => svg.slice(0, svg.indexOf('<g transform="translate(4 4)">'));
    expect(bloomOf(running)).toBe(bloomOf(idle));
    expect(projectPinSvg({ ...base, selected: true, bloom: true })).toContain(
      'filter="url(#bloom)"',
    );
  });

  it('no bloom on an unselected marker, or with the layer off', () => {
    expect(pinSvg({ ...base, icon: 'generic', selected: false, bloom: true })).toContain(
      `width="${PIN_SIZE}"`,
    );
    expect(pinSvg({ ...base, icon: 'generic', selected: true, bloom: false })).not.toContain(
      'bloom',
    );
  });

  it('the site boundary is a dashed neon outline at 60%, with no fill', () => {
    const symbol = siteBoundarySymbol((t) => (t === 'neon' ? '#9ef3ee' : ''));
    expect(symbol.color).toEqual([0, 0, 0, 0]);
    expect(symbol.outline).toMatchObject({ style: 'dash', color: [158, 243, 238, 0.6] });
  });
});
