import { STATE_STATUS_TOKENS } from '../../../styles/tokens';
import { ASSET_ICON_KEYS, type AssetIconKey } from '../icons';
import { lightLayerOn } from '../../../lib/light-layer';
import { pinDataUri, pinSizeOf, projectPinDataUri } from './pinSvg';
import { CLUSTER_MAX_SIZE, CLUSTER_MIN_SIZE, CLUSTER_RADIUS } from './settings';

/**
 * The layer renderer and the cluster settings as plain autocast objects (docs/09 section 4). No
 * @arcgis import, so the symbols every pin gets are unit-tested (test/map-symbols.test.ts).
 * `tok` resolves a token name (`status-running`, `bg`, ...) to its CSS colour from tokens.css.
 */
export type TokenReader = (token: string) => string;

/** The near-white bloom around the selected marker (light layer, sheet 11); off under forced colours or reduced
 * transparency. The same for every status and state. */
const BLOOM = lightLayerOn();

/**
 * Project marker (portfolio map): the site glyph in a rounded-square badge in the `state-*` colour
 * (hollow for an unknown state, docs/11 rule 4), with a ring when selected. Sized in px like a pin.
 */
export function projectSymbol(tok: TokenReader, token: string, selected: boolean) {
  return {
    type: 'picture-marker' as const,
    url: projectPinDataUri({
      color: tok(token),
      contrast: tok('bg'),
      selectedColor: tok('fg'),
      hollow: token === 'status-unknown',
      selected,
      bloom: BLOOM,
    }),
    width: `${pinSizeOf({ selected, bloom: BLOOM })}px`,
    height: `${pinSizeOf({ selected, bloom: BLOOM })}px`,
  };
}

/**
 * The unique-value key of a project marker (matches `symbolKey` in features.ts). Prefixed, so it
 * never collides with an asset key. A state with no token is `status-unknown` (`markerToken`).
 */
export const projectKey = (token: string, selected: boolean) =>
  `project|${token}${selected ? '|sel' : ''}`;

/** The tokens a project marker can have: every `state-*` token, and the neutral unknown. */
export const PROJECT_TOKENS: readonly string[] = [
  ...STATE_STATUS_TOKENS.filter((token) => token.startsWith('state-')),
  'status-unknown',
];

/**
 * Asset pin: the type glyph in a round badge in the DATOMS status colour (hollow = unknown), with a
 * ring when selected. The size is given in px: a bare number would be points (1 pt = 1.33 px).
 * A picture marker is centred on the point, which is right for a round badge.
 */
export function pinSymbol(tok: TokenReader, token: string, icon: AssetIconKey, selected: boolean) {
  return {
    type: 'picture-marker' as const,
    url: pinDataUri({
      icon,
      color: tok(token),
      contrast: tok('bg'),
      selectedColor: tok('fg'),
      hollow: token === 'status-unknown',
      selected,
      bloom: BLOOM,
    }),
    width: `${pinSizeOf({ selected, bloom: BLOOM })}px`,
    height: `${pinSizeOf({ selected, bloom: BLOOM })}px`,
  };
}

/** The unique-value key of an asset pin (matches `symbolKey` in features.ts). */
export const pinKey = (token: string, icon: AssetIconKey, selected: boolean) =>
  `${token}|${icon}${selected ? '|sel' : ''}`;

/** One unique-value renderer for projects and assets, keyed on the `symbol` attribute. */
export function markerRenderer(tok: TokenReader) {
  const statusTokens = STATE_STATUS_TOKENS.filter((token) => token.startsWith('status-'));
  return {
    type: 'unique-value' as const,
    field: 'symbol',
    defaultSymbol: pinSymbol(tok, 'status-unknown', 'generic', false),
    uniqueValueInfos: [
      ...PROJECT_TOKENS.flatMap((token) =>
        [false, true].map((selected) => ({
          value: projectKey(token, selected),
          symbol: projectSymbol(tok, token, selected),
        })),
      ),
      ...statusTokens.flatMap((token) =>
        ASSET_ICON_KEYS.flatMap((icon) =>
          [false, true].map((selected) => ({
            value: pinKey(token, icon, selected),
            symbol: pinSymbol(tok, token, icon, selected),
          })),
        ),
      ),
    ],
  };
}

/**
 * Clustering for 2D and satellite (3D has none). The cluster look is set with `symbol`, never with
 * `renderer`: a cluster renderer replaces the symbol of every feature, single pins included, which
 * drew every pin as the same plain circle (S4-05 fix). Clusters are sized by count between the
 * min and max sizes.
 */
export function clusterReduction(tok: TokenReader) {
  return {
    type: 'cluster' as const,
    clusterRadius: CLUSTER_RADIUS,
    clusterMinSize: CLUSTER_MIN_SIZE,
    clusterMaxSize: CLUSTER_MAX_SIZE,
    symbol: {
      type: 'simple-marker' as const,
      style: 'circle' as const,
      color: tok('surface-raised'),
      outline: { color: tok('border-strong'), width: 2 },
    },
    labelingInfo: [
      {
        deconflictionStrategy: 'none' as const,
        labelExpressionInfo: { expression: "Text($feature.cluster_count, '#,###')" },
        symbol: {
          type: 'text' as const,
          color: tok('fg'),
          font: { size: 12, weight: 'bold' as const },
        },
        labelPlacement: 'center-center' as const,
      },
    ],
  };
}

/**
 * The site boundary (light layer, sheet 11): a dashed neon outline at 60%, no fill, so the site reads on the dark
 * basemap and on imagery. Nothing draws a boundary yet (the API sends `boundary: null` until a source gives one);
 * the layer that draws it uses this symbol.
 */
export function siteBoundarySymbol(tok: TokenReader) {
  const neon = tok('neon') || tok('focus-ring');
  return {
    type: 'simple-fill' as const,
    color: [0, 0, 0, 0],
    outline: {
      type: 'simple-line' as const,
      color: withOpacity(neon, 0.6),
      width: '2px',
      style: 'dash' as const,
    },
  };
}

/** `#rrggbb` as an ArcGIS `[r, g, b, a]` colour; anything else is passed on as it is. */
function withOpacity(colour: string, alpha: number): number[] | string {
  const hex = /^#([0-9a-f]{6})$/i.exec(colour.trim())?.[1];
  return hex ? [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).concat(alpha) : colour;
}
