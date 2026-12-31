import type { AssetIconKey } from '../icons';

/**
 * The asset pin drawn as an SVG (S4-05). Pure strings, no @arcgis import, so it is unit-tested.
 * Shape carries the asset type (a glyph inside a round badge) and the badge colour carries the DATOMS
 * status. An unknown status is a hollow badge (outline only), so colour is never the only cue.
 * The glyphs use a 24 x 24 box, `currentColor` for stroke and fill, and are drawn inside the badge.
 */
export const GLYPHS: Readonly<Record<AssetIconKey, string>> = {
  'tower-crane': '<path d="M12 21V6M7 21h10M4 6h16M7 6l5-3 5 3M17 6v5"/><path d="M16 11h2" />',
  generator: '<path d="M13 3L6 13h5l-1 8 8-11h-5z" fill="currentColor"/>',
  'fuel-tank':
    '<path d="M5 7c0-1.7 3.1-3 7-3s7 1.3 7 3v10c0 1.7-3.1 3-7 3s-7-1.3-7-3z"/><path d="M5 7c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  solar:
    '<circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  mains: '<path d="M8 3v5M16 3v5M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>',
  forklift: '<path d="M4 20h10M6 20V9h5v11M11 13h5M17 5v15M20 20h-3"/>',
  'boom-lift': '<path d="M4 19h9M7 19v-4h4v4M9 15l8-9M15 4h5v4h-5z"/>',
  bus: '<rect x="4" y="5" width="16" height="12" rx="2"/><path d="M4 11h16M8 17v3M16 17v3"/>',
  truck:
    '<path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.6"/><circle cx="17" cy="18" r="1.6"/>',
  generic: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M6 12h12M12 6v12"/>',
};

export interface PinSpec {
  icon: AssetIconKey;
  /** Resolved CSS colour of the status token. */
  color: string;
  /** Glyph colour on a filled badge, and the ring around the badge (the page background). */
  contrast: string;
  /** Colour of the extra ring that marks the selected asset. */
  selectedColor: string;
  /** Unknown status: outline only. */
  hollow: boolean;
  selected: boolean;
  /** The light layer's near-white bloom outside the selection ring (sheet 11); the same for every status. */
  bloom?: boolean;
}

/** Pixel size of the drawn pin (a little larger when selected, by the extra ring). */
export const PIN_SIZE = 32;

/**
 * Pixel size of a selected pin with its bloom: the 32 px pin in the middle (so every band keeps its distance from
 * the centre) and 4 px around it for the light. Used only when the bloom is drawn.
 */
export const BLOOM_PIN_SIZE = 40;

/** The size a pin is drawn at. */
export const pinSizeOf = (spec: Pick<PinSpec, 'selected' | 'bloom'>) =>
  spec.selected && spec.bloom ? BLOOM_PIN_SIZE : PIN_SIZE;

/**
 * Wraps a 32 px pin picture: as it is, or, for a selected pin with the bloom, centred in a 40 px picture with a
 * blurred near-white ring outside the selection ring (radius 17.5, never inside the 16 px pin). No colour of the
 * bloom depends on the status: it is the selection colour.
 */
function framed(
  body: string,
  spec: Pick<PinSpec, 'selected' | 'bloom' | 'selectedColor'>,
  square: boolean,
): string {
  if (!(spec.selected && spec.bloom)) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${PIN_SIZE}" height="${PIN_SIZE}" viewBox="0 0 32 32">${body}</svg>`;
  }
  const c = BLOOM_PIN_SIZE / 2;
  const glow = square
    ? `<rect x="${c - 17.5}" y="${c - 17.5}" width="35" height="35" rx="5" fill="none" stroke="${spec.selectedColor}" stroke-width="2" stroke-opacity="0.55" filter="url(#bloom)"/>`
    : `<circle cx="${c}" cy="${c}" r="17.5" fill="none" stroke="${spec.selectedColor}" stroke-width="2" stroke-opacity="0.55" filter="url(#bloom)"/>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BLOOM_PIN_SIZE}" height="${BLOOM_PIN_SIZE}" viewBox="0 0 ${BLOOM_PIN_SIZE} ${BLOOM_PIN_SIZE}">` +
    `<defs><filter id="bloom" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="1.1"/></filter></defs>` +
    glow +
    `<g transform="translate(4 4)">${body}</g></svg>`
  );
}

export function pinSvg(spec: PinSpec): string {
  const { icon, color, contrast, selectedColor, hollow, selected } = spec;
  const glyphColor = hollow ? color : contrast;
  const badge = hollow
    ? `<circle cx="16" cy="16" r="11.5" fill="${contrast}" fill-opacity="0.85" stroke="${color}" stroke-width="3"/>`
    : `<circle cx="16" cy="16" r="12" fill="${color}" stroke="${contrast}" stroke-width="2"/>`;
  const ring = selected
    ? `<circle cx="16" cy="16" r="14.75" fill="none" stroke="${selectedColor}" stroke-width="2.5"/>`
    : '';
  return framed(
    ring +
      badge +
      `<g transform="translate(8 8) scale(0.667)" color="${glyphColor}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${GLYPHS[icon]}</g>`,
    spec,
    false,
  );
}

/** The picture-marker URL of a pin. */
export function pinDataUri(spec: PinSpec): string {
  return toDataUri(pinSvg(spec));
}

const toDataUri = (svg: string) => `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;

/**
 * The construction-site glyph of a project marker (portfolio map): a tower crane beside a solid
 * building block, on the ground line. A 24 x 24 box like the asset glyphs, but kept inside 4 to 20
 * and drawn a little larger and bolder (scale 0.75, stroke 2.4), so it reads at map size and still
 * stays within 7 px of the centre, clear of the badge's colour band. One glyph for every project:
 * the API has no project category to pick an icon from (the project `type` is free text).
 */
export const SITE_GLYPH =
  '<path d="M4 20h16"/>' +
  '<path d="M5 20v-7h6v7z" fill="currentColor"/>' +
  '<path d="M15 20V5M8 5h12M15 8l3-3M10 5v4"/>';

/** What a project marker needs: the state colour, and the same contrast and ring colours as a pin. */
export type ProjectPinSpec = Omit<PinSpec, 'icon'>;

/**
 * The project marker drawn as an SVG (portfolio map). A rounded-square badge, so a project reads as
 * a site tile and never as an asset pin, with the site glyph inside. The badge colour carries the
 * project state; an unknown state is hollow (outline only), so colour is never the only cue. The
 * selected project gets an extra rounded-square ring. Same 32 px picture as an asset pin, so the
 * camera fit and the pixel checks keep their sizes.
 *
 * Geometry (pixels from the centre, along the sides): the glyph within 7 px; the fill solid from
 * there to 11 px and the contrast edge 11 to 13 px; a hollow outline 10 to 13 px; the selection
 * ring 13.5 to 16 px. The e2e pixel checks (e2e/pins.ts) read these bands.
 */
export function projectPinSvg(spec: ProjectPinSpec): string {
  const { color, contrast, selectedColor, hollow, selected } = spec;
  const glyphColor = hollow ? color : contrast;
  const badge = hollow
    ? `<rect x="4.5" y="4.5" width="23" height="23" rx="3.5" fill="${contrast}" fill-opacity="0.85" stroke="${color}" stroke-width="3"/>`
    : `<rect x="4" y="4" width="24" height="24" rx="4" fill="${color}" stroke="${contrast}" stroke-width="2"/>`;
  const ring = selected
    ? `<rect x="1.25" y="1.25" width="29.5" height="29.5" rx="4" fill="none" stroke="${selectedColor}" stroke-width="2.5"/>`
    : '';
  return framed(
    ring +
      badge +
      `<g transform="translate(7 7) scale(0.75)" color="${glyphColor}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${SITE_GLYPH}</g>`,
    spec,
    true,
  );
}

/** The picture-marker URL of a project marker. */
export function projectPinDataUri(spec: ProjectPinSpec): string {
  return toDataUri(projectPinSvg(spec));
}
