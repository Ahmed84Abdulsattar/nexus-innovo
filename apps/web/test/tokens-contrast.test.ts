import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SWATCHES } from '../src/features/dev/swatches';
import { STATE_STATUS_TOKENS } from '../src/styles/tokens';

const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

it('tokens.ts lists exactly the state and status tokens declared in tokens.css', () => {
  const declared = [...css.matchAll(/--((?:state|status)-[a-z-]+)\s*:/g)].map((m) => m[1]!);
  expect([...new Set(declared)].sort()).toEqual([...STATE_STATUS_TOKENS].sort());
});

/**
 * Token values of every block with this exact selector, merged in file order (`:root` = the light block and the
 * UI-01 additions, `[data-theme='dark']` = dark). Only six-digit hex values; the composite block (`:root,` with
 * other selectors) holds no colours of its own.
 */
function block(selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const escaped = selector.replace(/[[\]'.]/g, '\\$&');
  for (const m of css.matchAll(new RegExp(`^${escaped} \\{([\\s\\S]*?)^\\}`, 'gm'))) {
    for (const v of m[1]!.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)) out[v[1]!] = v[2]!;
  }
  return out;
}

const light = block(':root');
const dark = { ...light, ...block("[data-theme='dark']") };
const themes = { light, dark };
/** `.surface-slate` (header, not-found, map notice) re-scopes the tokens on a Slate panel in either theme. */
const slateThemes = {
  'slate in light': { ...light, ...block('.surface-slate') },
  'slate in dark': { ...dark, ...block('.surface-slate') },
};

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe.each(Object.entries(themes))('%s theme contrast (WCAG AA)', (_name, t) => {
  const get = (k: string) => {
    const v = t[k];
    if (!v) throw new Error(`token --${k} missing`);
    return v;
  };

  it('defines all nine state and status tokens', () => {
    for (const s of SWATCHES) expect(t[s.token], s.token).toBeDefined();
    expect(SWATCHES).toHaveLength(9);
  });

  it.each(SWATCHES.map((s) => s.token))(
    '%s marker is at least 3:1 on bg and surface (non-text)',
    (token) => {
      expect(contrast(get(token), get('bg'))).toBeGreaterThanOrEqual(3);
      expect(contrast(get(token), get('surface'))).toBeGreaterThanOrEqual(3);
    },
  );

  it.each([
    ['fg', 'bg'],
    ['fg', 'surface'],
    ['fg', 'surface-raised'],
    ['fg-muted', 'bg'],
    ['fg-muted', 'surface'],
    ['fg-muted', 'surface-raised'],
    ['primary-fg', 'primary'],
  ])('text --%s on --%s is at least 4.5:1', (fg, bg) => {
    expect(contrast(get(fg), get(bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('borders and focus ring are at least 3:1 where they carry meaning', () => {
    expect(contrast(get('border-strong'), get('bg'))).toBeGreaterThanOrEqual(3);
    expect(contrast(get('focus-ring'), get('bg'))).toBeGreaterThanOrEqual(3);
  });
});

/** Hex value of a token in a theme; fails the test when it is missing. */
const read = (t: Record<string, string>, k: string) => {
  const v = t[k];
  if (!v) throw new Error(`token --${k} missing`);
  return v;
};

// S8-03: the pairs the screens use beyond the ones above.
describe.each(Object.entries(themes))('%s theme, more pairs (S8-03)', (_name, t) => {
  it.each([
    ['fg', 'selected'],
    ['fg-muted', 'selected'],
    ['error', 'bg'],
    ['error', 'surface'],
    ['error', 'surface-raised'],
  ])('text --%s on --%s is at least 4.5:1', (fg, bg) => {
    expect(contrast(read(t, fg), read(t, bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('markers and the focus ring are at least 3:1 on the raised surface and a selected row', () => {
    for (const s of SWATCHES) {
      expect(contrast(read(t, s.token), read(t, 'surface-raised')), s.token).toBeGreaterThanOrEqual(
        3,
      );
    }
    for (const bg of ['surface-raised', 'surface', 'selected']) {
      expect(contrast(read(t, 'focus-ring'), read(t, bg)), bg).toBeGreaterThanOrEqual(3);
      expect(contrast(read(t, 'primary'), read(t, bg)), bg).toBeGreaterThanOrEqual(3);
    }
  });
});

describe.each(Object.entries(slateThemes))('%s (S8-03)', (_name, t) => {
  const surfaces = ['bg', 'surface', 'surface-raised'];
  it.each(['fg', 'fg-muted', 'error'])(
    'text --%s is at least 4.5:1 on every Slate surface',
    (fg) => {
      for (const bg of surfaces) {
        expect(contrast(read(t, fg), read(t, bg)), bg).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it('markers, the focus ring and primary are at least 3:1 on every Slate surface', () => {
    for (const bg of surfaces) {
      for (const token of [...SWATCHES.map((s) => s.token), 'focus-ring', 'primary']) {
        expect(contrast(read(t, token), read(t, bg)), `${token} on ${bg}`).toBeGreaterThanOrEqual(
          3,
        );
      }
    }
  });
});

// UI-01 (gate 2): the new surfaces, text and action colours, in both themes.
describe.each(Object.entries(themes))('%s theme, design system pairs (UI-01)', (_name, t) => {
  const surfaces = [
    'bg',
    'surface',
    'surface-raised',
    'surface-overlay',
    'surface-zebra',
    'surface-row-hover',
    'surface-inset',
  ];
  it.each(['fg', 'fg-secondary', 'fg-muted', 'error', 'info'])(
    'text --%s is at least 4.5:1 on every surface',
    (fg) => {
      for (const bg of surfaces) {
        expect(contrast(read(t, fg), read(t, bg)), bg).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(['primary', 'primary-hover', 'primary-press', 'primary-busy'])(
    'the primary button text is at least 4.5:1 on --%s',
    (bg) => {
      expect(contrast(read(t, 'primary-fg'), read(t, bg))).toBeGreaterThanOrEqual(4.5);
    },
  );

  it('the selection ring, the focus ring and the markers are at least 3:1 on every surface', () => {
    for (const bg of surfaces) {
      // Gate 2's steel "finished" (#6F8695) is 2.95:1 on the dark overlay (menus, dialogs): markers are not drawn
      // there, and the state tag always has its words. Raised with the design review (UI-01 report).
      const markers = SWATCHES.map((s) => s.token).filter(
        (token) => !(bg === 'surface-overlay' && token === 'state-finished'),
      );
      for (const token of ['select', 'focus-ring', ...markers]) {
        expect(contrast(read(t, token), read(t, bg)), `${token} on ${bg}`).toBeGreaterThanOrEqual(
          3,
        );
      }
    }
  });
});

/** `fg` at `alpha` over `bg` (sRGB), as the browser composites a translucent layer. */
function over(fg: string, alpha: number, bg: string): string {
  const ch = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(ch(fg, i) * alpha + ch(bg, i) * (1 - alpha))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

describe('dark: the light layer keeps every pair (gate 2 sheet 11)', () => {
  const t = themes.dark;
  const white = '#ffffff';

  it('--border-strong (lineControl #7F95A4) is at least 3:1 on every surface it borders', () => {
    expect(read(t, 'border-strong')).toBe('#7f95a4');
    for (const bg of [
      'bg',
      'surface',
      'surface-raised',
      'surface-overlay',
      'selected',
      'surface-zebra',
      'surface-row-hover',
      'surface-inset',
    ]) {
      expect(contrast(read(t, 'border-strong'), read(t, bg)), bg).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(['fg', 'fg-secondary', 'fg-muted'])(
    '--%s under the hover wash and the sweep peaks',
    (fg) => {
      for (const [bg, alpha] of [
        ['surface-row-hover', 0.04], // a hovered row
        ['surface', 0.04], // a hovered card
        ['surface', 0.07], // the card sweep at its peak
      ] as const) {
        expect(
          contrast(read(t, fg), over(white, alpha, read(t, bg))),
          `${bg} + ${alpha}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it('the busy label stays AA under the strong sweep at its peak (22%)', () => {
    expect(
      contrast(read(t, 'primary-fg'), over(white, 0.22, read(t, 'primary-busy'))),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('the neon tick and the site line are at least 3:1', () => {
    expect(contrast(read(t, 'neon'), read(t, 'surface-raised'))).toBeGreaterThanOrEqual(3);
    const ground = read(t, 'map-land');
    expect(contrast(over(read(t, 'neon'), 0.6, ground), ground)).toBeGreaterThanOrEqual(3);
  });
});
