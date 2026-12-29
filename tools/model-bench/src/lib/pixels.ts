import { inflateSync } from 'node:zlib';

/**
 * WHAT IS ON THE SCREEN, READ FROM THE SCREEN. ONE CHECK, THE SAME CODE FOR BOTH ROUTES.
 *
 * Each viewer has its own idea of "first geometry" and "loaded" (an event of the Autodesk viewer, a tile count of
 * Fragments), and those ideas are not the same moment. So the runner does not trust either for the main numbers.
 * It records the browser's own frames of the viewer area (DevTools screencast) and reads the pixels:
 *
 * - FIRST GEOMETRY is the first frame in which more than `firstFraction` of the viewer area is not the
 *   background colour.
 * - DRAWN is the last frame that still changed: after it the picture stays the same for the settle time.
 * - A FLOOR CUT is on screen at the last frame that changed after the click.
 *
 * The viewers' own signals are still recorded, as a second opinion beside these.
 *
 * Both viewers are given the same background colour, and the bench page paints the empty viewer area in it,
 * so "not background" means "something of the model". A frame of the page before it has painted (white) is
 * not counted.
 */

export interface Frame {
  width: number;
  height: number;
  /** Bytes per pixel in `data`: 3 (RGB) or 4 (RGBA). */
  channels: number;
  data: Uint8Array;
}

/** A rectangle in frame pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decodes a PNG as the screencast sends it: 8 bits per channel, RGB or RGBA, not interlaced. */
export function decodePng(bytes: Uint8Array): Frame {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Not a PNG file.');
  }
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + size);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      const colour = body[9];
      const interlace = body[12];
      channels = colour === 2 ? 3 : colour === 6 ? 4 : 0;
      if (depth !== 8 || channels === 0 || interlace !== 0) {
        throw new Error('A PNG of a kind the bench does not read (it reads 8-bit RGB and RGBA).');
      }
    } else if (type === 'IDAT') {
      parts.push(body);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + size;
  }
  if (width === 0 || height === 0) throw new Error('A PNG without a size.');

  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error('A PNG with too little data.');
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? (data[out + x - channels] ?? 0) : 0;
      const up = y > 0 ? (data[out + x - stride] ?? 0) : 0;
      const upLeft = y > 0 && x >= channels ? (data[out + x - stride - channels] ?? 0) : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const a = Math.abs(p - left);
        const b = Math.abs(p - up);
        const c = Math.abs(p - upLeft);
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      data[out + x] = ((raw[line + x] ?? 0) + predicted) & 0xff;
    }
  }
  return { width, height, channels, data };
}

export type Rgb = readonly [number, number, number];

/** The background both viewers and the page use for the viewer area (Innovo slate, #122023). */
export const VIEWER_BACKGROUND: Rgb = [0x12, 0x20, 0x23];

export interface PixelRules {
  background: Rgb;
  /** A pixel is background when no channel is further than this from the background colour. */
  backgroundTolerance: number;
  /** "First geometry": more than this share of the viewer area is not background. */
  firstFraction: number;
  /** A pixel changed when a channel moved by more than this. */
  changeTolerance: number;
  /** A frame changed when more than this share of the viewer area changed. */
  changeFraction: number;
}

export const DEFAULT_RULES: PixelRules = {
  background: VIEWER_BACKGROUND,
  backgroundTolerance: 12,
  firstFraction: 0.02,
  changeTolerance: 16,
  changeFraction: 0.0002,
};

function clamp(rect: Rect, frame: Frame): Rect {
  const x = Math.max(0, Math.min(frame.width, Math.round(rect.x)));
  const y = Math.max(0, Math.min(frame.height, Math.round(rect.y)));
  return {
    x,
    y,
    width: Math.max(0, Math.min(frame.width - x, Math.round(rect.width))),
    height: Math.max(0, Math.min(frame.height - y, Math.round(rect.height))),
  };
}

/** The share of `rect` that is not the background colour, and the share that is plain white (not painted yet). */
export function coverage(
  frame: Frame,
  rect: Rect,
  rules: PixelRules,
): { notBackground: number; white: number } {
  const area = clamp(rect, frame);
  const total = area.width * area.height;
  if (total === 0) return { notBackground: 0, white: 0 };
  const [r, g, b] = rules.background;
  const tolerance = rules.backgroundTolerance;
  let other = 0;
  let white = 0;
  for (let y = area.y; y < area.y + area.height; y++) {
    let at = (y * frame.width + area.x) * frame.channels;
    for (let x = 0; x < area.width; x++, at += frame.channels) {
      const pr = frame.data[at] ?? 0;
      const pg = frame.data[at + 1] ?? 0;
      const pb = frame.data[at + 2] ?? 0;
      if (
        Math.abs(pr - r) > tolerance ||
        Math.abs(pg - g) > tolerance ||
        Math.abs(pb - b) > tolerance
      ) {
        other += 1;
        if (pr > 250 && pg > 250 && pb > 250) white += 1;
      }
    }
  }
  return { notBackground: other / total, white: white / total };
}

/** The share of `rect` that differs between two frames of the same size. 1 when the sizes differ. */
export function changedFraction(a: Frame, b: Frame, rect: Rect, rules: PixelRules): number {
  if (a.width !== b.width || a.height !== b.height || a.channels !== b.channels) return 1;
  const area = clamp(rect, a);
  const total = area.width * area.height;
  if (total === 0) return 0;
  const tolerance = rules.changeTolerance;
  let changed = 0;
  for (let y = area.y; y < area.y + area.height; y++) {
    let at = (y * a.width + area.x) * a.channels;
    for (let x = 0; x < area.width; x++, at += a.channels) {
      if (
        Math.abs((a.data[at] ?? 0) - (b.data[at] ?? 0)) > tolerance ||
        Math.abs((a.data[at + 1] ?? 0) - (b.data[at + 1] ?? 0)) > tolerance ||
        Math.abs((a.data[at + 2] ?? 0) - (b.data[at + 2] ?? 0)) > tolerance
      ) {
        changed += 1;
      }
    }
  }
  return changed / total;
}

/** Where the viewer area is, as shares of the whole frame (0 to 1), so it fits a frame of any size. */
export interface RelativeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Seen {
  /** When the browser showed the frame: milliseconds since the Unix epoch. */
  at: number;
  notBackground: number;
  /** False for a frame of a page that has not painted yet (white). */
  painted: boolean;
  /** Whether the viewer area differs from the frame before. */
  changed: boolean;
  /** The share of the viewer area that differs from the frame before. */
  change: number;
}

/**
 * The frames of one page load, in order, and the questions the runner asks about them. Frames that arrive
 * before the viewer area is known are kept and read once it is.
 */
export class PixelWatch {
  readonly #rules: PixelRules;
  #area: RelativeRect | null = null;
  #waiting: { at: number; png: Uint8Array }[] = [];
  #previous: Frame | null = null;
  readonly #seen: Seen[] = [];
  /** The browser's own time of the newest frame that was read, and of the newest one that changed. 0 before. */
  newestAt = 0;
  lastChangeAt = 0;
  /** How often the runner had to ask the browser for the frames it held back. */
  flushes = 0;
  frames = 0;
  /** The browser's time of the first frame recorded, and of the last (whether read yet or not). 0 before. */
  firstFrameAt = 0;
  lastFrameAt = 0;
  /** Frames that could not be read. More than a few means the numbers of this run are not to be used. */
  unreadable = 0;
  /** For a check that failed: keep every frame as it came, so a person can look at them. Off in a measurement. */
  keepFrames = false;
  readonly kept: { at: number; png: Uint8Array }[] = [];

  constructor(rules: PixelRules = DEFAULT_RULES) {
    this.#rules = rules;
  }

  /**
   * Frames recorded per second, from the first frame to the last. The browser makes a frame only when the page
   * changed, so this says how much drawing work the recording itself had to encode (review L4): a viewer that
   * draws more frames costs the recorder more. `null` with fewer than two frames.
   */
  framesPerSecond(): number | null {
    const span = this.lastFrameAt - this.firstFrameAt;
    return this.frames < 2 || span <= 0 ? null : (this.frames - 1) / (span / 1000);
  }

  setArea(area: RelativeRect): void {
    this.#area = area;
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const one of waiting) this.#read(one.at, one.png);
  }

  /** `at` is when the browser showed the frame, in milliseconds since the Unix epoch. */
  push(at: number, png: Uint8Array): void {
    this.frames += 1;
    if (this.firstFrameAt === 0 || at < this.firstFrameAt) this.firstFrameAt = at;
    this.lastFrameAt = Math.max(this.lastFrameAt, at);
    if (!this.#area) this.#waiting.push({ at, png });
    else this.#read(at, png);
  }

  #read(at: number, png: Uint8Array): void {
    const area = this.#area;
    if (!area) return;
    let frame: Frame;
    try {
      frame = decodePng(png);
    } catch {
      this.unreadable += 1;
      return;
    }
    // Two pixels in from the edge: a border of the page is not the model.
    const rect: Rect = {
      x: area.left * frame.width + 2,
      y: area.top * frame.height + 2,
      width: area.width * frame.width - 4,
      height: area.height * frame.height - 4,
    };
    const { notBackground, white } = coverage(frame, rect, this.#rules);
    const change =
      this.#previous === null ? 1 : changedFraction(this.#previous, frame, rect, this.#rules);
    const changed = change > this.#rules.changeFraction;
    this.#previous = frame;
    this.#seen.push({ at, notBackground, painted: white < 0.99, changed, change });
    if (this.keepFrames) this.kept.push({ at, png });
    this.newestAt = Math.max(this.newestAt, at);
    if (changed) this.lastChangeAt = Math.max(this.lastChangeAt, at);
  }

  /**
   * The first frame at or after `since` in which the model is visible. `emptyBefore` says whether a painted,
   * empty viewer area was seen first: without it the moment is only "visible by then", not "became visible".
   */
  firstGeometry(since: number): { at: number; emptyBefore: boolean } | null {
    let emptyBefore = false;
    for (const frame of this.#seen) {
      if (frame.at < since || !frame.painted) continue;
      if (frame.notBackground > this.#rules.firstFraction) return { at: frame.at, emptyBefore };
      emptyBefore = true;
    }
    return null;
  }

  /** The last frame after `since` that still changed the viewer area. `null` when none did. */
  lastChange(since: number): number | null {
    for (let i = this.#seen.length - 1; i >= 0; i--) {
      const frame = this.#seen[i];
      if (!frame || frame.at <= since) break;
      if (frame.changed && frame.painted) return frame.at;
    }
    return null;
  }

  /**
   * What was seen after `since`, in words: for the result of a run whose numbers look wrong. Times are
   * milliseconds after `since`.
   */
  describe(since: number): string {
    const after = this.#seen.filter((frame) => frame.at > since);
    const last = this.#seen[this.#seen.length - 1];
    const changed = after.filter((frame) => frame.changed);
    const largest = after.reduce((most, frame) => Math.max(most, frame.change), 0);
    return (
      `${this.#seen.length} frames read, ${after.length} after, ${changed.length} of them changed ` +
      `(largest change ${(largest * 100).toFixed(3)} % of the area)` +
      (last
        ? `; newest frame at ${Math.round(last.at - since)} ms, ${(last.notBackground * 100).toFixed(1)} % covered`
        : '') +
      (after.length > 0
        ? `; after: ${after
            .slice(0, 12)
            .map((frame) => `${Math.round(frame.at - since)}ms/${(frame.change * 100).toFixed(2)}%`)
            .join(' ')}`
        : '')
    );
  }

  /** The share of the viewer area that is not background in the newest frame. `null` before any frame. */
  latestCoverage(): number | null {
    return this.#seen[this.#seen.length - 1]?.notBackground ?? null;
  }
}
