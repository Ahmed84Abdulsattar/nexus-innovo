import { STATE_STATUS_TOKENS } from '../../../styles/tokens';
import { ASSET_ICON_KEYS, type AssetIconKey } from '../icons';
import { PIN_SIZE, pinDataUri } from './pinSvg';
import { CLUSTER_MAX_SIZE, CLUSTER_MIN_SIZE, CLUSTER_RADIUS } from './settings';

/**
 * The layer renderer and the cluster settings as plain autocast objects (docs/09 section 4). No
 * @arcgis import, so the symbols every pin gets are unit-tested (test/map-symbols.test.ts).
 * `tok` resolves a token name (`status-running`, `bg`, ...) to its CSS colour from tokens.css.
 */
export type TokenReader = (token: string) => string;

/** Project marker: a square in the `state-*` colour; hollow for unknown (docs/11 rule 4). */
export function stateSymbol(tok: TokenReader, token: string) {
  const hollow = token === 'status-unknown';
  return {
    type: 'simple-marker' as const,
    style: 'square' as const,
    size: 14,
    color: hollow ? [0, 0, 0, 0] : tok(token),
    outline: { color: hollow ? tok(token) : tok('bg'), width: hollow ? 3 : 2 },
  };
}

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
    }),
    width: `${PIN_SIZE}px`,
    height: `${PIN_SIZE}px`,
  };
}

/** The unique-value key of an asset pin (matches `symbolKey` in features.ts). */
export const pinKey = (token: string, icon: AssetIconKey, selected: boolean) =>
  `${token}|${icon}${selected ? '|sel' : ''}`;

/** One unique-value renderer for projects and assets, keyed on the `symbol` attribute. */
export function markerRenderer(tok: TokenReader) {
  const stateTokens = STATE_STATUS_TOKENS.filter((token) => token.startsWith('state-'));
  const statusTokens = STATE_STATUS_TOKENS.filter((token) => token.startsWith('status-'));
  return {
    type: 'unique-value' as const,
    field: 'symbol',
    defaultSymbol: pinSymbol(tok, 'status-unknown', 'generic', false),
    uniqueValueInfos: [
      ...stateTokens.map((token) => ({ value: token, symbol: stateSymbol(tok, token) })),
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
