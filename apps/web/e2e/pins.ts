import { expect, test, type Locator, type Page } from '@playwright/test';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';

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
  /** Drawn as itself, not inside a cluster (once the layer has drawn). */
  single?: boolean;
}

/** The map element that carries the hooks (the adapter's root inside the map region). */
const hookElement = (map: Locator) => map.locator('[data-basemap-status]');

export async function readPinPoints(map: Locator): Promise<PinPoint[]> {
  const raw = await map.locator('[data-basemap-status]').getAttribute('data-pin-points');
  return raw ? (JSON.parse(raw) as PinPoint[]) : [];
}

/** One drawn cluster bubble of two or more markers, as the adapter reports it. */
export interface ClusterPoint {
  x: number;
  y: number;
  count: number;
}

/** The drawn cluster bubbles (`data-cluster-points`, dev builds only). */
export async function readClusterPoints(map: Locator): Promise<ClusterPoint[]> {
  const raw = await map.locator('[data-basemap-status]').getAttribute('data-cluster-points');
  return raw ? (JSON.parse(raw) as ClusterPoint[]) : [];
}

/**
 * Half the largest cluster bubble (`CLUSTER_MAX_SIZE` 44 px plus its 2 px outline). A bubble's
 * size depends on its count, so a check takes the largest.
 */
const CLUSTER_RADIUS = 23;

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
  /** `status-*` token of the asset's `statusDisplay`, or the `state-*` token of a project. */
  token: string;
  /** Unknown status or state: outline only. */
  hollow: boolean;
  /** An asset pin is a round badge; a project marker is a rounded-square site tile. */
  shape: 'round' | 'square';
}

/** Expected look of each mock asset that has a position (`mockAssets`). */
export function expectedPinLooks(projectId: string): Map<string, PinLook> {
  return new Map(
    mockAssets(projectId)
      .filter((a) => a.latitude !== null && a.longitude !== null)
      .map((a) => [
        a.id,
        {
          token: `status-${a.statusDisplay}`,
          hollow: a.statusDisplay === 'unknown',
          shape: 'round' as const,
        },
      ]),
  );
}

/**
 * Expected look of each sample project marker (portfolio map), from the API's `state`: the
 * `state-*` token with `_` as `-`, and an unknown or unmapped state hollow in `status-unknown`.
 * Written out here rather than taken from the app, so the check does not trust the code it checks.
 */
export function expectedProjectLooks(): Map<string, PinLook> {
  const known = ['active', 'central_store', 'finished', 'in_bid'];
  return new Map(
    SAMPLE_PROJECTS.filter((p) => p.latitude !== null && p.longitude !== null).map((p) => {
      const hollow = !known.includes(p.state);
      const token = hollow ? 'status-unknown' : `state-${p.state.replaceAll('_', '-')}`;
      return [p.id, { token, hollow, shape: 'square' as const }];
    }),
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

/** Half the side of the square of pixels read around each pin. */
const PATCH = 21;
const SIDE = 2 * PATCH + 1;

/**
 * Screenshots the map once, decodes it in the page and returns, for each centre, the square of
 * pixels around it (row by row, SIDE x SIDE). Pixels outside the map come back as null.
 */
async function readPatches(
  page: Page,
  map: Locator,
  centres: { x: number; y: number }[],
): Promise<(Rgb | null)[][]> {
  const png = await hookElement(map).screenshot();
  return page.evaluate(
    async ({ b64, points, half }) => {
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
        const out: ([number, number, number] | null)[] = [];
        for (let dy = -half; dy <= half; dy++) {
          for (let dx = -half; dx <= half; dx++) {
            const px = Math.round(x) + dx;
            const py = Math.round(y) + dy;
            if (px < 0 || py < 0 || px >= img.width || py >= img.height) {
              out.push(null);
            } else {
              const i = (py * img.width + px) * 4;
              out.push([data[i]!, data[i + 1]!, data[i + 2]!]);
            }
          }
        }
        return out;
      });
    },
    { b64: png.toString('base64'), points: centres, half: PATCH },
  );
}

/** Colour distance under which a pixel "is" the token colour (anti-aliasing, a grey on a light map). */
const MATCH = 48;
/** The smaller floor between a hollow (unknown) pin and a filled one: their shapes differ too. */
const HOLLOW_FILLED_MATCH = 20;

type Shape = PinLook['shape'];

interface RingOptions {
  /** How many angles. */
  n?: number;
  /** First and last angle, in degrees (0 is right, 90 is down). */
  from?: number;
  to?: number;
  shape?: Shape;
}

/**
 * Share of the points at `radii` around (cx, cy) in the patch that match `want`, by angle: an angle
 * counts when any of the radii matches. `n` angles from `from` to `to` degrees. For a `square`
 * badge (a project marker) a radius is the half-side of a square: the point at each angle is on the
 * square's edge, not on a circle.
 */
function ringShare(
  patch: (Rgb | null)[],
  cx: number,
  cy: number,
  radii: number[],
  want: Rgb,
  { n = 32, from = 0, to = 360, shape = 'round' }: RingOptions = {},
): number {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    const a = ((from + ((to - from) * i) / n) * Math.PI) / 180;
    const k = shape === 'square' ? 1 / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a))) : 1;
    const hit = radii.some((r) => {
      const x = Math.round(cx + r * k * Math.cos(a)) + PATCH;
      const y = Math.round(cy + r * k * Math.sin(a)) + PATCH;
      const c = x >= 0 && y >= 0 && x < SIDE && y < SIDE ? patch[y * SIDE + x] : null;
      return c != null && distance(c, want) < MATCH;
    });
    if (hit) hits++;
  }
  return hits / n;
}

/** Share of the pixels within `r` of (cx, cy) that match `want`. */
function discShare(patch: (Rgb | null)[], cx: number, cy: number, r: number, want: Rgb): number {
  let total = 0;
  let hits = 0;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const c = patch[(Math.round(cy) + dy + PATCH) * SIDE + Math.round(cx) + dx + PATCH];
      total++;
      if (c != null && distance(c, want) < MATCH) hits++;
    }
  }
  return total === 0 ? 0 : hits / total;
}

/**
 * The pin's drawn centre: the drawn picture can sit a pixel or two off the toScreen point, so try
 * every offset within 3 px and keep the one where the badge's own ring (the fill band, or the
 * outline of a hollow pin) matches best.
 */
function drawnCentre(patch: (Rgb | null)[], radii: number[], want: Rgb, shape: Shape) {
  let best = { x: 0, y: 0, share: -1 };
  for (let y = -3; y <= 3; y++) {
    for (let x = -3; x <= 3; x++) {
      const share = ringShare(patch, x, y, radii, want, { shape });
      if (share > best.share) best = { x, y, share };
    }
  }
  return best;
}

/*
 * Where to look on the S4-05 badge (32 px picture, drawn at about 1:1), measured on the real-key
 * 2D phone screenshot: the glyph stays within about 8.5 px of the centre; the status fill is solid
 * from 8 to 10 px; a hollow pin's outline is solid at 11 to 11.5 px with nothing in the token at
 * 8.5 px; the selection ring is at 14 to 15 px.
 */
/** The fill band between the glyph and the badge edge. */
const FILL_BAND = [9, 9.5];
/** The outline of a hollow (unknown) pin. */
const OUTLINE_BAND = [11, 11.5];
/** Inside a hollow pin, between its glyph and its outline: must not be the status colour. */
const HOLLOW_INSIDE = [8.5];
/** The glyph area. */
const GLYPH_RADIUS = 6;
/** The selection ring. */
const RING_BAND = [13, 14, 15, 16];
/*
 * The project marker (portfolio) is a rounded square, drawn from `projectPinSvg`: the site glyph
 * within 6 px of the centre, the fill solid to 11 px, a hollow outline 10 to 13 px and the
 * selection ring 13.5 to 16 px, all measured along the sides (half-sides), with corners rounded
 * just enough that the sampled square still lands on them. The fill, outline and inside bands are
 * the same numbers as the round pin; only the ring sits a little further out.
 */
const SQUARE_RING_BAND = [14, 14.75, 15.5];

export interface PinColourOptions {
  /** Check the ring of the selected marker (default true). */
  checkRing?: boolean;
  /**
   * Check only the markers the adapter reports as drawn alone (`single`), skipping those inside a
   * cluster: at country scale (the portfolio) nearby projects are one cluster symbol. Off (the
   * default), every marker is checked: the site map is framed to show each pin.
   */
  aloneOnly?: boolean;
  /** Elements over the map (the project card): markers under them are not checked. */
  avoid?: Locator[];
  /** Markers that must be among the checked ones (the hollow unknown, the selected one). */
  require?: string[];
}

/**
 * Checks the pixels of every pin on the map (2D and satellite), at the pin's drawn centre:
 * - a known status or state: the fill band between the glyph and the edge is its token all round
 *   (at least 75% of 32 angles), and the glyph area is not plain colour (the glyph is there);
 * - unknown: an outline in the unknown token all round, no status colour inside it, and the
 *   glyph in the token;
 * - the selected pin (when `checkRing`): a ring in the `fg` token on its lower half (the name
 *   label sits above);
 * - the statuses (or states) on the map never share a colour (the hollow unknown may sit closer to a
 *   filled grey, at least HOLLOW_FILLED_MATCH apart: its outline tells it apart too).
 * Round asset pins and square project markers are read with their own geometry (`PinLook.shape`).
 * Labels, glyphs and the basemap are outside the bands, so a busy basemap does not matter. Retries
 * until the picture markers have drawn.
 */
export async function expectPinColours(
  page: Page,
  map: Locator,
  looks: Map<string, PinLook>,
  { checkRing = true, aloneOnly = false, avoid = [], require = [] }: PinColourOptions = {},
): Promise<void> {
  const tokens = [...new Set([...looks.values()].map((l) => l.token)), 'fg'];
  const colours = await tokenColours(page, tokens);
  // The unknown pin is told apart by its look too (an outline only, no fill), so in the dark theme its
  // grey may sit closer to a filled grey (off, finished) than two filled pins may: a smaller floor,
  // never the same colour. Two filled pins, or two outlines, keep the full distance.
  const hollow = new Set([...looks.values()].filter((l) => l.hollow).map((l) => l.token));
  for (const a of tokens) {
    for (const b of tokens) {
      const shapeTells = hollow.has(a) !== hollow.has(b) && a !== 'fg' && b !== 'fg';
      const floor = shapeTells ? HOLLOW_FILLED_MATCH : MATCH;
      if (a < b && distance(colours.get(a)!, colours.get(b)!) < floor) {
        throw new Error(`${a} and ${b} have the same colour, so the map cannot tell them apart`);
      }
    }
  }
  const fg = colours.get('fg')!;
  const logged = new Set<string>();
  // What the last attempt saw, printed if the check fails (the real-key runs cannot be shared).
  let last: Diagnostics = { points: '', clusters: '', pins: [] };
  const logOnce = (line: string) => {
    if (logged.has(line)) return;
    logged.add(line);
    console.log(line);
  };
  await expect
    .poll(
      async () => {
        const box = await hookElement(map).boundingBox();
        if (!box) return 'no map box';
        const reported = await readPinPoints(map);
        last = {
          points: (await hookElement(map).getAttribute('data-pin-points')) ?? '',
          clusters: (await hookElement(map).getAttribute('data-cluster-points')) ?? '',
          pins: [],
        };
        // Boxes of the elements over the map, in map pixels, with room for a whole badge.
        const covers = (
          await Promise.all(avoid.map(async (locator) => locator.boundingBox().catch(() => null)))
        ).flatMap((b) =>
          b
            ? [
                {
                  x0: b.x - box.x - PIN_RADIUS,
                  y0: b.y - box.y - PIN_RADIUS,
                  x1: b.x - box.x + b.width + PIN_RADIUS,
                  y1: b.y - box.y + b.height + PIN_RADIUS,
                },
              ]
            : [],
        );
        const covered = (p: PinPoint) =>
          covers.some((c) => p.x >= c.x0 && p.x <= c.x1 && p.y >= c.y0 && p.y <= c.y1);
        const alone = (p: PinPoint) => !aloneOnly || p.single === true;
        // A badge another drawn symbol overlaps has no clean pixels to read: skip it (and log
        // it). Only real overlaps: another marker drawn by itself within two badge radii, or a
        // cluster bubble within a badge radius plus the largest bubble radius.
        const clusters = await readClusterPoints(map);
        const overlap = (p: PinPoint): string | undefined => {
          const marker = reported.find(
            (q) =>
              q.id !== p.id &&
              q.single !== false &&
              Math.hypot(q.x - p.x, q.y - p.y) < 2 * PIN_RADIUS,
          );
          if (marker) return `marker ${marker.id.slice(-2)}`;
          const cluster = clusters.find(
            (c) => Math.hypot(c.x - p.x, c.y - p.y) < PIN_RADIUS + CLUSTER_RADIUS,
          );
          return cluster ? `a cluster of ${cluster.count} at ${cluster.x},${cluster.y}` : undefined;
        };
        // Pins the camera left outside the map (after a selection) have no pixels to read.
        const onMap = reported.filter(
          (p) =>
            looks.has(p.id) &&
            p.x >= PIN_RADIUS &&
            p.y >= PIN_RADIUS &&
            p.x <= box.width - PIN_RADIUS &&
            p.y <= box.height - PIN_RADIUS &&
            !covered(p) &&
            alone(p),
        );
        const points = onMap.filter((p) => {
          const by = overlap(p);
          if (!by) return true;
          logOnce(`pixel check skips pin ${p.id.slice(-2)} at ${p.x},${p.y}: overlapped by ${by}`);
          return false;
        });
        if (points.length === 0) return 'no pins to check';
        if (reported.some((p) => p.selected) && !points.some((p) => p.selected)) {
          return 'the selected pin is not on the map, or another symbol overlaps it';
        }
        const missing = require.filter((id) => !points.some((p) => p.id === id));
        if (missing.length > 0) return `not checkable: ${missing.join(', ')}`;
        const patches = await readPatches(page, map, points);
        const problems: string[] = [];
        points.forEach((p, k) => {
          const before = problems.length;
          const patch = patches[k]!;
          const look = looks.get(p.id)!;
          const want = colours.get(look.token)!;
          const name = `pin ${p.id.slice(-2)} (${look.token}${look.hollow ? ', hollow' : ''})`;
          const pct = (share: number) => `${Math.round(share * 100)}%`;
          const { shape } = look;
          const centre = drawnCentre(patch, look.hollow ? OUTLINE_BAND : FILL_BAND, want, shape);
          const glyph = discShare(patch, centre.x, centre.y, GLYPH_RADIUS, want);
          if (!look.hollow) {
            if (centre.share < 0.75) {
              problems.push(`${name} is not filled with its colour (${pct(centre.share)})`);
            }
            if (glyph > 0.9) problems.push(`${name} has no glyph (${pct(glyph)} plain colour)`);
          } else {
            const inside = ringShare(patch, centre.x, centre.y, HOLLOW_INSIDE, want, { shape });
            if (centre.share < 0.75) {
              problems.push(`${name} has no outline in its colour (${pct(centre.share)})`);
            }
            if (inside > 0.25) problems.push(`${name} is filled, not hollow (${pct(inside)})`);
            if (glyph < 0.03) problems.push(`${name} has no glyph (${pct(glyph)})`);
          }
          if (checkRing && p.selected) {
            const band = shape === 'square' ? SQUARE_RING_BAND : RING_BAND;
            const ring = ringShare(patch, centre.x, centre.y, band, fg, {
              n: 8,
              from: 0,
              to: 180,
              shape,
            });
            if (ring < 0.75) problems.push(`${name} is selected but has no ring (${pct(ring)})`);
          }
          if (problems.length > before) {
            last.pins.push({
              name,
              point: p,
              centre,
              glyph,
              band: bandColours(
                patch,
                centre.x,
                centre.y,
                look.hollow ? OUTLINE_BAND : FILL_BAND,
                shape,
              ),
              patch,
              others: reported
                .filter((q) => q.id !== p.id)
                .map(
                  (q) =>
                    `${q.id.slice(-2)}${q.single === false ? ' (in a cluster)' : ''} ${Math.round(Math.hypot(q.x - p.x, q.y - p.y))} px`,
                )
                .join(', '),
              clusters: clusters
                .map(
                  (c) =>
                    `${c.count} at ${c.x},${c.y}: ${Math.round(Math.hypot(c.x - p.x, c.y - p.y))} px`,
                )
                .join(', '),
            });
          }
        });
        return problems.length === 0 ? 'ok' : problems.join('; ');
      },
      {
        timeout: 60_000,
        message: 'every pin must show its status or state colour and glyph badge',
      },
    )
    .toBe('ok')
    .catch(async (error: unknown) => {
      await printDiagnostics(page, last);
      throw error;
    });
}

/** One failing pin as the last attempt saw it. */
interface PinDiagnostics {
  name: string;
  point: PinPoint;
  centre: { x: number; y: number; share: number };
  glyph: number;
  /** The commonest colours in the band the check reads. */
  band: string;
  patch: (Rgb | null)[];
  /** Distance to every other marker, and to every drawn cluster bubble. */
  others: string;
  clusters: string;
}

interface Diagnostics {
  points: string;
  clusters: string;
  pins: PinDiagnostics[];
}

const hex = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

/** The four commonest colours (with their share) at `radii` around the centre, 32 angles. */
function bandColours(
  patch: (Rgb | null)[],
  cx: number,
  cy: number,
  radii: number[],
  shape: Shape,
): string {
  const counts = new Map<string, number>();
  let total = 0;
  for (let i = 0; i < 32; i++) {
    const a = (i * 2 * Math.PI) / 32;
    const k = shape === 'square' ? 1 / Math.max(Math.abs(Math.cos(a)), Math.abs(Math.sin(a))) : 1;
    for (const r of radii) {
      const x = Math.round(cx + r * k * Math.cos(a)) + PATCH;
      const y = Math.round(cy + r * k * Math.sin(a)) + PATCH;
      const c = x >= 0 && y >= 0 && x < SIDE && y < SIDE ? patch[y * SIDE + x] : null;
      const key = c ? hex(c) : 'outside';
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total++;
    }
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([key, n]) => `${key} ${Math.round((n / total) * 100)}%`)
    .join(', ');
}

/**
 * Prints what the failed check saw: the two hook attributes, and for each failing pin its point,
 * the drawn centre found, the colours in its band and its distance to the other markers and the
 * clusters. Each pin's patch is attached as an 8x PNG (map pixels only; no key is in them).
 */
async function printDiagnostics(page: Page, last: Diagnostics): Promise<void> {
  console.log(`pixel check diagnostics: data-pin-points=${last.points}`);
  console.log(`pixel check diagnostics: data-cluster-points=${last.clusters || '(none)'}`);
  for (const pin of last.pins) {
    console.log(
      `pixel check diagnostics: ${pin.name} at ${pin.point.x},${pin.point.y}; drawn centre offset ` +
        `${pin.centre.x},${pin.centre.y} (${Math.round(pin.centre.share * 100)}% in colour); glyph ` +
        `${Math.round(pin.glyph * 100)}%; band colours ${pin.band}; markers ${pin.others || '(none)'}; ` +
        `clusters ${pin.clusters || '(none)'}`,
    );
    const dataUrl = await page.evaluate(
      ({ pixels, side }) => {
        const scale = 8;
        const canvas = document.createElement('canvas');
        canvas.width = side * scale;
        canvas.height = side * scale;
        const ctx = canvas.getContext('2d')!;
        pixels.forEach((c, i) => {
          ctx.fillStyle = c ? `rgb(${c[0]},${c[1]},${c[2]})` : '#000';
          ctx.fillRect((i % side) * scale, Math.floor(i / side) * scale, scale, scale);
        });
        return canvas.toDataURL('image/png');
      },
      { pixels: pin.patch, side: SIDE },
    );
    await test.info().attach(`pin-${pin.point.id.slice(-2)}-patch.png`, {
      body: Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'),
      contentType: 'image/png',
    });
  }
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
 * The tiling schemes of the real basemap styles. Esri's vector basemaps (arcgis/dark-gray, the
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
 *
 * The imagery style (satellite and 3D) also has a reference layer, like the real `arcgis/imagery`
 * style's place labels: a translucent magenta veil over the whole map. The SDK draws a basemap's
 * reference layers above the operational layers, so a marker under a real place label ("Al Ain"
 * over its project, the real-key failure) lost part of its colour. The adapter moves reference
 * layers under the markers; if it did not, the veil would tint every pin and the pixel checks fail.
 */

export async function useStandInBasemap(page: Page): Promise<void> {
  const tile = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABQABeqhXUAAAAABJRU5ErkJggg==',
    'base64',
  );
  // One translucent magenta pixel (alpha 166), stretched over each reference tile.
  const veil = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z/B/GQAGpQKlycbMKgAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.route(
    /^https:\/\/[^/]*(arcgis\.com|arcgisonline\.com|tiles\.invalid)\//,
    async (route) => {
      const url = route.request().url();
      if (/^https:\/\/(js|static)\.arcgis\.com\//.test(url)) return route.continue();
      if (/^https:\/\/tiles\.invalid\/reference\//.test(url)) {
        return route.fulfill({ contentType: 'image/png', body: veil });
      }
      if (/^https:\/\/tiles\.invalid\//.test(url)) {
        return route.fulfill({ contentType: 'image/png', body: tile });
      }
      if (/basemapstyles-api\.arcgis\.com\/.*\/self/.test(url)) return route.fulfill({ json: {} });
      if (/basemapstyles-api\.arcgis\.com\/.*\/webmaps\//.test(url)) {
        // Answered late, like a real style service, so nothing may assume the basemap is there
        // when the view is created.
        await new Promise((resolve) => setTimeout(resolve, STAND_IN_DELAY_MS));
        const imagery = /\/imagery/.test(url);
        const reference = {
          id: 'stand-in-reference',
          layerType: 'WebTiledLayer',
          templateUrl: 'https://tiles.invalid/reference/{level}/{col}/{row}.png',
          tileInfo: IMAGERY_TILE_INFO,
          visibility: true,
          opacity: 1,
          isReference: true,
        };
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
                  tileInfo: imagery ? IMAGERY_TILE_INFO : VECTOR_TILE_INFO,
                  visibility: true,
                  opacity: 1,
                },
                ...(imagery ? [reference] : []),
              ],
            },
          },
        });
      }
      return route.abort();
    },
  );
}
