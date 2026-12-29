import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  changedFraction,
  coverage,
  decodePng,
  DEFAULT_RULES,
  PixelWatch,
  VIEWER_BACKGROUND,
  type Frame,
} from '../src/lib/pixels.js';

/** A picture for the tests: a background colour and rectangles painted on it. */
type Rgb = readonly [number, number, number];
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  colour: Rgb;
}
const WHITE: Rgb = [255, 255, 255];
const GREY: Rgb = [150, 160, 170];

function picture(width: number, height: number, background: Rgb, boxes: Box[] = []): Uint8Array {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set(background, i * 3);
  for (const box of boxes) {
    for (let y = box.y; y < box.y + box.h; y++)
      for (let x = box.x; x < box.x + box.w; x++) data.set(box.colour, (y * width + x) * 3);
  }
  return data;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A PNG writer for the tests: RGB (or RGBA), every line with the given filter. */
function png(
  width: number,
  height: number,
  rgb: Uint8Array,
  options: { filter?: number; alpha?: boolean } = {},
): Uint8Array {
  const channels = options.alpha ? 4 : 3;
  const filter = options.filter ?? 0;
  const pixels = new Uint8Array(width * height * channels);
  for (let i = 0; i < width * height; i++) {
    pixels.set(rgb.subarray(i * 3, i * 3 + 3), i * channels);
    if (options.alpha) pixels[i * channels + 3] = 255;
  }
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  const at = (x: number, y: number) => (x < 0 || y < 0 ? 0 : (pixels[y * stride + x] ?? 0));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const left = at(x - channels, y);
      const up = at(x, y - 1);
      const upLeft = at(x - channels, y - 1);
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
      raw[y * (stride + 1) + 1 + x] = (at(x, y) - predicted) & 0xff;
    }
  }
  const chunk = (type: string, body: Uint8Array) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    out.set(body, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, options.alpha ? 6 : 2, 0, 0, 0], 8);
  const packed = deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    // Two IDAT chunks, as a real encoder may write.
    chunk('IDAT', packed.subarray(0, 10)),
    chunk('IDAT', packed.subarray(10)),
    chunk('IEND', new Uint8Array()),
  ]);
}

const W = 100;
const H = 80;
const whole = { x: 0, y: 0, width: W, height: H };
/** The viewer area of the test page: the right 80 % of the frame, under a header of 10 %. */
const AREA = { left: 0.2, top: 0.1, width: 0.8, height: 0.9 };
const empty = () => png(W, H, picture(W, H, VIEWER_BACKGROUND));
/** A model that covers `w × h` frame pixels of the viewer area. */
const model = (w: number, h: number, colour: Rgb = GREY) =>
  png(W, H, picture(W, H, VIEWER_BACKGROUND, [{ x: 30, y: 20, w, h, colour }]));

describe('reading a frame of the screencast', () => {
  it('decodes RGB and RGBA, with every line filter, to the same pixels', () => {
    const rgb = picture(7, 5, [10, 20, 30], [{ x: 1, y: 1, w: 4, h: 3, colour: [200, 100, 50] }]);
    for (const filter of [0, 1, 2, 3, 4]) {
      const frame = decodePng(png(7, 5, rgb, { filter }));
      expect([frame.width, frame.height, frame.channels], `filter ${filter}`).toEqual([7, 5, 3]);
      expect([...frame.data], `filter ${filter}`).toEqual([...rgb]);
      const withAlpha = decodePng(png(7, 5, rgb, { filter, alpha: true }));
      expect(withAlpha.channels).toBe(4);
      expect([...withAlpha.data.subarray(4 * 8, 4 * 8 + 4)]).toEqual([200, 100, 50, 255]);
    }
  });

  it('refuses what is not a PNG it can read, instead of guessing', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow(/Not a PNG/);
    const sixteenBit = Buffer.from(png(2, 2, picture(2, 2, WHITE)));
    sixteenBit[24] = 16;
    expect(() => decodePng(sixteenBit)).toThrow(/does not read/);
  });

  it('measures how much of an area is not the background, and how much of two frames differs', () => {
    const blank: Frame = decodePng(empty());
    expect(coverage(blank, whole, DEFAULT_RULES)).toEqual({ notBackground: 0, white: 0 });
    // 40 × 20 of 100 × 80 is 10 %.
    const some = decodePng(model(40, 20));
    expect(coverage(some, whole, DEFAULT_RULES).notBackground).toBeCloseTo(0.1);
    expect(coverage(decodePng(png(W, H, picture(W, H, WHITE))), whole, DEFAULT_RULES)).toEqual({
      notBackground: 1,
      white: 1,
    });
    // A colour within the tolerance of the background is background (the viewer's own shading of it).
    const nearly = decodePng(png(W, H, picture(W, H, [0x12 + 8, 0x20 - 8, 0x23])));
    expect(coverage(nearly, whole, DEFAULT_RULES).notBackground).toBe(0);

    expect(changedFraction(blank, blank, whole, DEFAULT_RULES)).toBe(0);
    expect(changedFraction(blank, some, whole, DEFAULT_RULES)).toBeCloseTo(0.1);
    expect(
      changedFraction(blank, decodePng(png(50, 40, picture(50, 40, WHITE))), whole, DEFAULT_RULES),
    ).toBe(1);
  });
});

describe('first geometry and drawn, from the frames of one page load', () => {
  it('takes the first frame with more than 2 % of the viewer area covered, after an empty one', () => {
    const watch = new PixelWatch();
    watch.setArea(AREA);
    watch.push(900, png(W, H, picture(W, H, WHITE))); // the page before: before the navigation
    watch.push(1010, png(W, H, picture(W, H, WHITE))); // the new page has not painted yet
    watch.push(1100, empty());
    watch.push(1200, model(10, 10)); // 100 px of about 5 500: under 2 %
    watch.push(1300, model(30, 20)); // about 11 %
    watch.push(1400, model(40, 30));
    watch.push(1500, model(40, 30)); // the same picture again: not a change
    watch.push(1600, model(40, 30));

    expect(watch.firstGeometry(1000)).toEqual({ at: 1300, emptyBefore: true });
    expect(watch.lastChange(1300 - 1)).toBe(1400);
    expect(watch.frames).toBe(8);
    expect(watch.latestCoverage()).toBeGreaterThan(0.15);
  });

  it('does not take the white of an unpainted page, or the page outside the viewer area, for the model', () => {
    const watch = new PixelWatch();
    watch.setArea(AREA);
    watch.push(1010, png(W, H, picture(W, H, WHITE)));
    // The header and the side panel are bright; the viewer area is empty.
    const shell = png(
      W,
      H,
      picture(W, H, VIEWER_BACKGROUND, [
        { x: 0, y: 0, w: W, h: 8, colour: WHITE },
        { x: 0, y: 0, w: 20, h: H, colour: GREY },
      ]),
    );
    watch.push(1100, shell);
    watch.push(1200, shell);
    expect(watch.firstGeometry(1000)).toBeNull();
  });

  it('says so when the model was there in the first painted frame: "visible by then", not "became visible"', () => {
    const watch = new PixelWatch();
    watch.setArea(AREA);
    watch.push(1010, png(W, H, picture(W, H, WHITE)));
    watch.push(1100, model(40, 30));
    expect(watch.firstGeometry(1000)).toEqual({ at: 1100, emptyBefore: false });
  });

  it('keeps the frames that arrive before the viewer area is known, and reads them then', () => {
    const watch = new PixelWatch();
    watch.push(1100, empty());
    watch.push(1300, model(30, 20));
    expect(watch.firstGeometry(1000)).toBeNull();
    watch.setArea(AREA);
    expect(watch.firstGeometry(1000)).toEqual({ at: 1300, emptyBefore: true });
  });

  it('times a floor cut as the last frame that changed after the click, and null when nothing changed', () => {
    const watch = new PixelWatch();
    watch.setArea(AREA);
    watch.push(1100, empty());
    watch.push(1300, model(40, 30));
    // The click is at 2000. The cut shows at 2050 and the last piece arrives at 2400.
    watch.push(2050, model(40, 15));
    watch.push(2400, model(40, 15, [90, 100, 110]));
    watch.push(2500, model(40, 15, [90, 100, 110]));
    expect(watch.lastChange(2000)).toBe(2400);
    expect(watch.lastChange(2400)).toBeNull();
  });

  it('ignores a change smaller than the rule (a blinking pixel), and counts unreadable frames', () => {
    const watch = new PixelWatch();
    watch.setArea(AREA);
    watch.push(1100, model(40, 30));
    watch.push(
      1200,
      png(
        W,
        H,
        picture(W, H, VIEWER_BACKGROUND, [
          { x: 30, y: 20, w: 40, h: 30, colour: GREY },
          { x: 90, y: 70, w: 1, h: 1, colour: WHITE },
        ]),
      ),
    );
    expect(watch.lastChange(1100)).toBeNull();
    watch.push(1300, new Uint8Array([0, 1, 2]));
    expect(watch.unreadable).toBe(1);
  });
});
