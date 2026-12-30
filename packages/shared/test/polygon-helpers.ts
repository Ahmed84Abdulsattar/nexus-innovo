/**
 * Geometry builders of the polygon check tests (polygon-check.test.ts, polygon-check.timing.test.ts): rings on a
 * circle, at 7 decimals as the worker stores them, and a seeded random number for the same cases on every run.
 */

export const r7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/** A seeded random number in [0, 1) (mulberry32): the same cases on every run. */
export function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A closed ring of `points` positions on a circle, counter-clockwise (or clockwise). */
export function circle(
  center: [number, number],
  radius: number,
  points: number,
  clockwise = false,
): number[][] {
  const corners = Array.from({ length: points - 1 }, (_, i) => {
    const t = ((clockwise ? -1 : 1) * 2 * Math.PI * i) / (points - 1);
    return [r7(center[0] + radius * Math.cos(t)), r7(center[1] + radius * Math.sin(t))];
  });
  return [...corners, corners[0] as number[]];
}
