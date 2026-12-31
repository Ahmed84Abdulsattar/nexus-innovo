import { describe, expect, it } from 'vitest';
import { symbolKey, toFeatureSpec } from '../src/components/map/arcgis/features';
import { BLOOM_PIN_SIZE, PIN_SIZE, SITE_GLYPH } from '../src/components/map/arcgis/pinSvg';
import {
  PROJECT_TOKENS,
  clusterReduction,
  markerRenderer,
  pinKey,
  pinSymbol,
  projectKey,
} from '../src/components/map/arcgis/symbols';
import { markerToken } from '../src/components/map/colors';
import { ASSET_ICON_KEYS } from '../src/components/map/icons';
import type { MapMarker } from '../src/components/map/types';
import { STATE_STATUS_TOKENS } from '../src/styles/tokens';

// A token reader with a distinct colour per token, so a symbol shows which token it used.
const COLOURS: Record<string, string> = {
  'status-running': '#157a6e',
  'status-idle': '#a15c00',
  'status-maintenance': '#d03e3e',
  'status-off': '#75807f',
  'status-unknown': '#44585c',
  'state-active': '#157a6f',
  'state-central-store': '#208aae',
  'state-finished': '#6f8695',
  'state-in-bid': '#857a5e',
  bg: '#f4f7f7',
  fg: '#122023',
  'surface-raised': '#ffffff',
  'border-strong': '#6f8695',
};
const tok = (token: string) =>
  COLOURS[token] ?? `#0000${token.length.toString(16).padStart(2, '0')}`;

const svgOf = (url: string) => decodeURIComponent(url.slice(url.indexOf(',') + 1));

type Info = { value: string; symbol: { type: string; url?: string; width?: unknown } };
const infos = () => markerRenderer(tok).uniqueValueInfos as Info[];
const byValue = (value: string) => infos().find((i) => i.value === value)!;

describe('cluster settings (S4-05 fix: every pin was the same white circle)', () => {
  it('styles clusters with a symbol, never a renderer that would replace every pin symbol', () => {
    const reduction = clusterReduction(tok) as Record<string, unknown>;
    expect(reduction).not.toHaveProperty('renderer');
    expect(reduction['symbol']).toMatchObject({ type: 'simple-marker' });
    expect(reduction).toMatchObject({ type: 'cluster', clusterMinSize: '24px' });
  });
});

describe('asset pin renderer', () => {
  it('has one picture symbol per status token, icon and selection, keyed like the features', () => {
    const statusTokens = STATE_STATUS_TOKENS.filter((t) => t.startsWith('status-'));
    for (const token of statusTokens) {
      for (const icon of ASSET_ICON_KEYS) {
        for (const selected of [false, true]) {
          const marker: Pick<MapMarker, 'kind' | 'icon' | 'selected'> = {
            kind: 'asset',
            icon,
            selected,
          };
          const key = symbolKey(marker, token);
          expect(key).toBe(pinKey(token, icon, selected));
          expect(byValue(key).symbol.type).toBe('picture-marker');
        }
      }
    }
  });

  it('colours each status with its own token, so statuses differ on the map', () => {
    const fills = ['status-running', 'status-idle', 'status-maintenance', 'status-off'].map(
      (token) => {
        const svg = svgOf(byValue(pinKey(token, 'generator', false)).symbol.url!);
        expect(svg).toContain(`fill="${COLOURS[token]}"`);
        return COLOURS[token];
      },
    );
    expect(new Set(fills).size).toBe(fills.length);
  });

  it('draws unknown hollow: the unknown token as an outline, the page background inside', () => {
    const svg = svgOf(byValue(pinKey('status-unknown', 'solar', false)).symbol.url!);
    expect(svg).toContain(`stroke="${COLOURS['status-unknown']}" stroke-width="3"`);
    expect(svg).toContain(`fill="${COLOURS['bg']}"`);
    expect(svg).not.toContain(`fill="${COLOURS['status-unknown']}"`);
  });

  it('puts the type glyph in every pin and a ring in the fg token on the selected one', () => {
    const plain = svgOf(byValue(pinKey('status-running', 'tower-crane', false)).symbol.url!);
    const selected = svgOf(byValue(pinKey('status-running', 'tower-crane', true)).symbol.url!);
    expect(plain).toContain('<path d="M12 21V6');
    expect(plain).not.toContain(`stroke="${COLOURS['fg']}"`);
    expect(selected).toContain(`r="14.75" fill="none" stroke="${COLOURS['fg']}"`);
  });

  it('sizes the picture in px (a bare number is points) and encodes a valid data URI', () => {
    const symbol = pinSymbol(tok, 'status-off', 'truck', false);
    expect(symbol.width).toBe(`${PIN_SIZE}px`);
    expect(symbol.height).toBe(`${PIN_SIZE}px`);
    expect(symbol.url.startsWith('data:image/svg+xml;charset=UTF-8,')).toBe(true);
    // Fully encoded: no raw characters that break a data URI (#, <, ", spaces).
    expect(symbol.url.slice(symbol.url.indexOf(',') + 1)).not.toMatch(/[#<>" ]/);
    const svg = svgOf(symbol.url);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="32" height="32"/);
  });

  it('falls back to the hollow generic pin, never a colour, for a key it does not know', () => {
    const fallback = markerRenderer(tok).defaultSymbol;
    expect(svgOf(fallback.url)).toContain(`stroke="${COLOURS['status-unknown']}" stroke-width="3"`);
  });
});

describe('project marker renderer (portfolio map)', () => {
  const stateTokens = STATE_STATUS_TOKENS.filter((t) => t.startsWith('state-'));
  const project = (colorKey: string, selected = false): MapMarker => ({
    id: 'p1',
    kind: 'project',
    lat: 25.2,
    lng: 55.3,
    icon: 'site',
    colorKey,
    label: 'P',
    selected,
  });

  it('has a picture symbol for every state token and unknown, plain and selected, keyed like the features', () => {
    expect(PROJECT_TOKENS).toEqual([...stateTokens, 'status-unknown']);
    for (const colorKey of ['active', 'central_store', 'finished', 'in_bid', 'unknown', 'new']) {
      for (const selected of [false, true]) {
        const key = toFeatureSpec(project(colorKey, selected)).attributes.symbol;
        expect(key).toBe(projectKey(markerToken({ kind: 'project', colorKey }), selected));
        const info = byValue(key);
        expect(info, key).toBeDefined();
        expect(info.symbol.type).toBe('picture-marker');
        // A selected marker is drawn larger by its light-layer bloom (the pin itself keeps 32 px).
        expect(info.symbol.width).toBe(`${selected ? BLOOM_PIN_SIZE : PIN_SIZE}px`);
      }
    }
  });

  it('fills the badge with the state token, so each state has its own colour', () => {
    const fills = stateTokens.map((token) => {
      const svg = svgOf(byValue(projectKey(token, false)).symbol.url!);
      expect(svg).toContain(`fill="${tok(token)}"`);
      return tok(token);
    });
    expect(new Set(fills).size).toBe(stateTokens.length);
  });

  it('draws an unknown or unmapped state hollow: an outline in the unknown token, no fill in it', () => {
    const svg = svgOf(byValue(projectKey('status-unknown', false)).symbol.url!);
    expect(svg).toContain(`stroke="${COLOURS['status-unknown']}" stroke-width="3"`);
    expect(svg).toContain(`fill="${COLOURS['bg']}"`);
    expect(svg).not.toContain(`fill="${COLOURS['status-unknown']}"`);
    // An unmapped state from the API is drawn the same way, never with another state's colour.
    expect(toFeatureSpec(project('paused')).attributes.symbol).toBe('project|status-unknown');
  });

  it('puts the site glyph in every project marker, a square badge, and a ring only when selected', () => {
    for (const token of [...stateTokens, 'status-unknown']) {
      const plain = svgOf(byValue(projectKey(token, false)).symbol.url!);
      const selected = svgOf(byValue(projectKey(token, true)).symbol.url!);
      expect(plain).toContain(SITE_GLYPH);
      expect(plain).toContain('<rect'); // a site tile, not the round asset badge
      expect(plain).not.toContain('<circle');
      expect(plain).not.toContain(`stroke="${COLOURS['fg']}"`);
      expect(selected).toContain(
        `width="29.5" height="29.5" rx="4" fill="none" stroke="${COLOURS['fg']}"`,
      );
    }
  });

  it('marks the project feature with the site icon, whatever icon the page passed', () => {
    expect(toFeatureSpec(project('active')).attributes.icon).toBe('site');
    expect(toFeatureSpec({ ...project('active'), icon: 'generator' }).attributes.icon).toBe('site');
  });

  it('keeps the site glyph inside its 4 to 20 box (within 7 px of the centre), clear of the colour band', () => {
    // Walk the path commands (the glyph uses only M, L, H, V, their relative forms and Z) and
    // check every point stays inside 4..20 of the 24 box (6 px from the centre at scale 0.75).
    const paths = [...SITE_GLYPH.matchAll(/d="([^"]+)"/g)].map((m) => m[1]!);
    expect(paths.length).toBeGreaterThan(0);
    expect(SITE_GLYPH.match(/<[a-z]+/g)!.every((tag) => tag === '<path')).toBe(true);
    for (const path of paths) {
      expect(path).toMatch(/^[MLHVZmlhvz\d\s.-]+$/);
      let x = 0;
      let y = 0;
      for (const [, cmd, args] of path.matchAll(/([MLHVmlhv])([^MLHVZmlhvz]*)/g)) {
        const n = (args!.match(/-?\d*\.?\d+/g) ?? []).map(Number);
        if (cmd === 'M' || cmd === 'L') [x, y] = [n[0]!, n[1]!];
        if (cmd === 'm' || cmd === 'l') [x, y] = [x + n[0]!, y + n[1]!];
        if (cmd === 'H') x = n[0]!;
        if (cmd === 'h') x += n[0]!;
        if (cmd === 'V') y = n[0]!;
        if (cmd === 'v') y += n[0]!;
        expect(x).toBeGreaterThanOrEqual(4);
        expect(x).toBeLessThanOrEqual(20);
        expect(y).toBeGreaterThanOrEqual(4);
        expect(y).toBeLessThanOrEqual(20);
      }
    }
  });
});
