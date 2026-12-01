import { expect, type Locator, type Page } from '@playwright/test';
import { mockAssets } from '../src/test/projectLive';

/**
 * Checks of what the site map really draws (S4-05 fix). `data-pin-count` only proves features
 * exist; these read where each pin is (`data-pin-points`, from `view.toScreen`) and the pixels
 * drawn there, so a pin drawn with the wrong symbol, or not drawn at all, fails.
 */

/** One pin as the adapter reports it: pixels from the map's top-left corner. */
export interface PinPoint {
  id: string;
  x: number;
  y: number;
  selected: boolean;
}

/** The map element that carries the hooks (the adapter's root inside the map region). */
const hookElement = (map: Locator) => map.locator('[data-basemap-status]');

export async function readPinPoints(map: Locator): Promise<PinPoint[]> {
  const raw = await map.locator('[data-basemap-status]').getAttribute('data-pin-points');
  return raw ? (JSON.parse(raw) as PinPoint[]) : [];
}

/** Half the drawn badge (32 px), so a pin counts as on screen only when all of it is. */
const PIN_RADIUS = 16;

/**
 * Waits until `expected` pins are reported and every one is fully inside the map, and returns
 * them. Fails with the pins that are outside.
 */
export async function expectPinsOnScreen(map: Locator, expected: number): Promise<PinPoint[]> {
  let points: PinPoint[] = [];
  await expect
    .poll(
      async () => {
        const box = await map.locator('[data-basemap-status]').boundingBox();
        points = await readPinPoints(map);
        if (!box) return 'no map box';
        if (points.length !== expected) return `${points.length} pins reported`;
        const outside = points.filter(
          (p) =>
            p.x < PIN_RADIUS ||
            p.y < PIN_RADIUS ||
            p.x > box.width - PIN_RADIUS ||
            p.y > box.height - PIN_RADIUS,
        );
        return outside.length === 0
          ? 'all on screen'
          : `off screen in a ${Math.round(box.width)} x ${Math.round(box.height)} map: ${JSON.stringify(outside)}`;
      },
      { timeout: 90_000, message: 'every pin must be inside the map' },
    )
    .toBe('all on screen');
  return points;
}

/** What a pin must look like, from the API response (not from the adapter). */
export interface PinLook {
  /** `status-*` token of the asset's `statusDisplay`. */
  token: string;
  /** Unknown status: outline only. */
  hollow: boolean;
}

/** Expected look of each mock asset that has a position (`mockAssets`). */
export function expectedPinLooks(projectId: string): Map<string, PinLook> {
  return new Map(
    mockAssets(projectId)
      .filter((a) => a.latitude !== null && a.longitude !== null)
      .map((a) => [
        a.id,
        { token: `status-${a.statusDisplay}`, hollow: a.statusDisplay === 'unknown' },
      ]),
  );
}

type Rgb = [number, number, number];

const distance = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function hexToRgb(hex: string): Rgb {
  const h = hex.trim().replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
}

/** Reads token colours (`--status-running`, `--fg`, ...) from the page's tokens.css. */
async function tokenColours(page: Page, tokens: string[]): Promise<Map<string, Rgb>> {
  const values = await page.evaluate(
    (names) =>
      names.map((n) =>
        getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim(),
      ),
    tokens,
  );
  return new Map(tokens.map((t, i) => [t, hexToRgb(values[i] ?? '')]));
}

/** Pixels on a ring of radius `r` around a centre, at `n` angles from `from` to `to` degrees. */
function ring(x: number, y: number, r: number, n = 16, from = 0, to = 360) {
  return Array.from({ length: n }, (_, i) => {
    const a = ((from + ((to - from) * i) / n) * Math.PI) / 180;
    return { x: Math.round(x + r * Math.cos(a)), y: Math.round(y + r * Math.sin(a)) };
  });
}

/** Every pixel within radius `r` of a centre. */
function disc(x: number, y: number, r: number) {
  const out: { x: number; y: number }[] = [];
  for (let dx = -r; dx <= r; dx++) {
    for (let dy = -r; dy <= r; dy++) {
      if (dx * dx + dy * dy <= r * r) out.push({ x: Math.round(x) + dx, y: Math.round(y) + dy });
    }
  }
  return out;
}

/** Screenshots the map, decodes the PNG in the page and returns the colour at each point. */
async function samplePixels(
  page: Page,
  map: Locator,
  samples: { x: number; y: number }[],
): Promise<Rgb[]> {
  const png = await hookElement(map).screenshot();
  return page.evaluate(
    async ({ b64, points }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, img.width, img.height).data;
      return points.map(({ x, y }) => {
        const i = (y * img.width + x) * 4;
        return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0] as [number, number, number];
      });
    },
    { b64: png.toString('base64'), points: samples },
  );
}

/** Colour distance under which a sampled pixel "is" the token colour (anti-aliasing, imagery). */
const MATCH = 48;

/** Radii (px) at which the selection ring is looked for. */
const RING_RADII = [13, 14, 15, 16];

/**
 * Checks the pixels of every pin (2D and satellite), measured on the S4-05 badge (radius 11,
 * glyph inside, ring at 15):
 * - a known status: at least half the inner disc is its status token, and not all of it (the
 *   light glyph is there);
 * - unknown: an outline in the unknown token at radius 11.5, a light inside (at most a quarter in
 *   the token) with the glyph in the token (some of it);
 * - the selected pin (when `checkRing`): a ring in the `fg` token on the lower half (the name
 *   label sits above);
 * - two different statuses never use the same colour.
 * Retries until the picture markers have drawn.
 */
export async function expectPinColours(
  page: Page,
  map: Locator,
  looks: Map<string, PinLook>,
  { checkRing = true }: { checkRing?: boolean } = {},
): Promise<void> {
  const tokens = [...new Set([...looks.values()].map((l) => l.token)), 'fg'];
  const colours = await tokenColours(page, tokens);
  for (const a of tokens) {
    for (const b of tokens) {
      if (a < b && distance(colours.get(a)!, colours.get(b)!) < MATCH) {
        throw new Error(`${a} and ${b} have the same colour, so the map cannot tell them apart`);
      }
    }
  }
  await expect
    .poll(
      async () => {
        const box = await hookElement(map).boundingBox();
        if (!box) return 'no map box';
        const reported = await readPinPoints(map);
        // Pins the camera left outside the map (after a selection) have no pixels to read.
        const points = reported.filter(
          (p) =>
            p.x >= PIN_RADIUS &&
            p.y >= PIN_RADIUS &&
            p.x <= box.width - PIN_RADIUS &&
            p.y <= box.height - PIN_RADIUS,
        );
        const plan = points.flatMap((p) => {
          const look = looks.get(p.id);
          if (!look) return [];
          return [
            { p, look, kind: 'inside' as const, at: disc(p.x, p.y, 10) },
            ...(look.hollow
              ? [{ p, look, kind: 'outline' as const, at: ring(p.x, p.y, 11.5) }]
              : []),
            // The ring is about 2 px wide at radius 14 to 15, and the drawn picture can sit a
            // pixel or two off the toScreen point: an angle counts when any of radius 13 to 16
            // shows it (8 angles per radius, in RING_RADII order).
            ...(checkRing && p.selected
              ? [
                  {
                    p,
                    look,
                    kind: 'ring' as const,
                    at: RING_RADII.flatMap((r) => ring(p.x, p.y, r, 8, 0, 180)),
                  },
                ]
              : []),
          ];
        });
        if (plan.length === 0) return 'no pins reported';
        if (reported.some((p) => p.selected) && !points.some((p) => p.selected)) {
          return 'the selected pin is not on the map';
        }
        const pixels = await samplePixels(
          page,
          map,
          plan.flatMap((s) => s.at),
        );
        const problems: string[] = [];
        let i = 0;
        for (const step of plan) {
          const got = pixels.slice(i, i + step.at.length);
          i += step.at.length;
          const want = colours.get(step.kind === 'ring' ? 'fg' : step.look.token)!;
          const hit = (c: Rgb) => distance(c, want) < MATCH;
          const share =
            step.kind === 'ring'
              ? got.slice(0, 8).filter((_, k) => RING_RADII.some((_r, j) => hit(got[j * 8 + k]!)))
                  .length / 8
              : got.filter(hit).length / got.length;
          const name = `pin ${step.p.id.slice(-2)} (${step.look.token}${step.look.hollow ? ', hollow' : ''})`;
          const pct = `${Math.round(share * 100)}%`;
          if (step.kind === 'inside' && !step.look.hollow) {
            if (share < 0.5) problems.push(`${name} is not filled with its colour (${pct})`);
            else if (share > 0.95) problems.push(`${name} has no glyph (${pct} plain colour)`);
          } else if (step.kind === 'inside') {
            if (share > 0.25) problems.push(`${name} is filled, not hollow (${pct})`);
            else if (share < 0.02) problems.push(`${name} has no glyph (${pct})`);
          } else if (step.kind === 'outline') {
            if (share < 0.75) problems.push(`${name} has no outline in its colour (${pct})`);
          } else if (share < 0.75) {
            problems.push(`${name} is selected but has no ring (${pct})`);
          }
        }
        return problems.length === 0 ? 'ok' : problems.join('; ');
      },
      { timeout: 60_000, message: 'every pin must show its status colour and glyph badge' },
    )
    .toBe('ok');
}

/** How late the stand-in basemap answers (ms). */
const STAND_IN_DELAY_MS = 1500;

/** A Web Mercator tiling scheme: `size` px tiles, level 0 at `scale0`, `levels` levels. */
const tileInfo = (size: number, scale0: number, levels: number) => ({
  rows: size,
  cols: size,
  dpi: 96,
  format: 'png',
  origin: { x: -20037508.342787, y: 20037508.342787 },
  spatialReference: { wkid: 102100, latestWkid: 3857 },
  lods: Array.from({ length: levels }, (_, level) => ({
    level,
    resolution: scale0 / (96 * 39.37) / 2 ** level,
    scale: scale0 / 2 ** level,
  })),
});

/**
 * The tiling schemes of the real basemap styles. Esri's vector basemaps (arcgis/navigation, the
 * 2D mode) use 512 px tiles with level 0 at 1:295,828,764; the imagery (satellite and 3D) uses
 * 256 px tiles with level 0 at 1:591,657,528. So the same zoom number is a different scale: level
 * n of the vector scheme is level n + 1 of the imagery. A camera that assumed 256 px zoom numbers
 * landed one level too close in 2D, and the stand-in reproduces that.
 */
const VECTOR_TILE_INFO = tileInfo(512, 295828763.7957775, 23);
const IMAGERY_TILE_INFO = tileInfo(256, 591657527.591555, 24);

/**
 * Serves a blank basemap instead of the Esri basemap styles, so the real SDK builds real 2D,
 * satellite and 3D views (and draws the pins) without an ArcGIS key. It has the real style's
 * tiling scheme and answers late, like the real service. The SDK's own files on js.arcgis.com and
 * static.arcgis.com load as normal; every other Esri service (elevation, 3D buildings) is refused.
 * No request with a key leaves the browser.
 */

export async function useStandInBasemap(page: Page): Promise<void> {
  const tile = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABeqhXUAAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.route(
    /^https:\/\/[^/]*(arcgis\.com|arcgisonline\.com|tiles\.invalid)\//,
    async (route) => {
      const url = route.request().url();
      if (/^https:\/\/(js|static)\.arcgis\.com\//.test(url)) return route.continue();
      if (/^https:\/\/tiles\.invalid\//.test(url)) {
        return route.fulfill({ contentType: 'image/png', body: tile });
      }
      if (/basemapstyles-api\.arcgis\.com\/.*\/self/.test(url)) return route.fulfill({ json: {} });
      if (/basemapstyles-api\.arcgis\.com\/.*\/webmaps\//.test(url)) {
        // Answered late, like a real style service, so nothing may assume the basemap is there
        // when the view is created.
        await new Promise((resolve) => setTimeout(resolve, STAND_IN_DELAY_MS));
        return route.fulfill({
          json: {
            version: '2.31',
            spatialReference: { wkid: 102100, latestWkid: 3857 },
            operationalLayers: [],
            baseMap: {
              title: 'Stand-in basemap',
              baseMapLayers: [
                {
                  id: 'stand-in',
                  layerType: 'WebTiledLayer',
                  templateUrl: 'https://tiles.invalid/{level}/{col}/{row}.png',
                  tileInfo: /\/imagery/.test(url) ? IMAGERY_TILE_INFO : VECTOR_TILE_INFO,
                  visibility: true,
                  opacity: 1,
                },
              ],
            },
          },
        });
      }
      return route.abort();
    },
  );
}
