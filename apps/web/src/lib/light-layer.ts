/**
 * The script part of the light layer (the map adapter's selection bloom uses `lightLayerOn`). The chart part (gate 2 sheet 11, docs/11 "Light layer"), as ECharts options. A line series
 * glows in its own colour (shadowBlur 8 at 40%); when one series is hovered or its legend item focused it glows
 * more (14 at 60%) and the others dim to 0.28. Never on a min-to-max band, a gap or a status timeline bar: only
 * the line series call this. Off under forced colours or reduced transparency (`lightLayerOn`).
 */

/** False when the person asked for forced colours or less transparency: then no glow, no bloom. */
export function lightLayerOn(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return !window.matchMedia('(forced-colors: active), (prefers-reduced-transparency: reduce)')
    .matches;
}

/**
 * A six-digit hex colour at an alpha, as an eight-digit hex (ECharts reads it); anything else is undefined (no glow
 * rather than a wrong colour).
 */
export function withAlpha(colour: string, alpha: number): string | undefined {
  const hex = /^#[0-9a-f]{6}$/i.exec(colour.trim())?.[0];
  if (!hex) return undefined;
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, '0');
  return `${hex.toLowerCase()}${a}`;
}

export const GLOW_BLUR = 8;
export const GLOW_ALPHA = 0.4;
export const EMPHASIS_BLUR = 14;
export const EMPHASIS_ALPHA = 0.6;
export const BLUR_OPACITY = 0.28;

/**
 * The glow of one line series: spread into the series (`lineStyle` is merged with the caller's). Returns the caller's
 * lineStyle unchanged when the layer is off or the colour is not a hex value.
 */
export function seriesGlow(
  colour: string,
  lineStyle: Record<string, unknown>,
  on: boolean = lightLayerOn(),
): {
  lineStyle: Record<string, unknown>;
  emphasis?: Record<string, unknown>;
  blur?: Record<string, unknown>;
} {
  const soft = withAlpha(colour, GLOW_ALPHA);
  const strong = withAlpha(colour, EMPHASIS_ALPHA);
  if (!on || !soft || !strong) return { lineStyle };
  return {
    lineStyle: { ...lineStyle, shadowBlur: GLOW_BLUR, shadowColor: soft },
    emphasis: { focus: 'series', lineStyle: { shadowBlur: EMPHASIS_BLUR, shadowColor: strong } },
    blur: { lineStyle: { opacity: BLUR_OPACITY }, itemStyle: { opacity: BLUR_OPACITY } },
  };
}

/** The "Now" line of a chart (a markLine): near-white with a small bloom. For the charts that draw one. */
export function nowLineStyle(
  colour: string,
  on: boolean = lightLayerOn(),
): Record<string, unknown> {
  return on
    ? {
        color: colour,
        width: 1,
        type: 'solid',
        shadowBlur: 6,
        shadowColor: withAlpha(colour, 0.7) ?? colour,
      }
    : { color: colour, width: 1, type: 'solid' };
}
