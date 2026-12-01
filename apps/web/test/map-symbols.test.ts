import { describe, expect, it } from 'vitest';
import { symbolKey } from '../src/components/map/arcgis/features';
import { PIN_SIZE } from '../src/components/map/arcgis/pinSvg';
import {
  clusterReduction,
  markerRenderer,
  pinKey,
  pinSymbol,
} from '../src/components/map/arcgis/symbols';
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
