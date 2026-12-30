import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanZoneBoundary, FOOTPRINT_RING_MAX_POINTS } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  FIRST_VIEW_MAX_API_REQUESTS,
  FIRST_VIEW_MAX_BYTES,
  FULL_RUNS_PER_CASE,
  PROFILES,
} from './budgets.js';
import { gated, percentile, renderReport, reported, writeReport } from './report.js';
import {
  LARGE_SITE,
  LAYOUT_SEED,
  layoutFingerprint,
  makeSiteLayout,
  type LayoutSize,
} from './site-layout-data.js';

/**
 * P2-36a: the pure parts of the loading measurement, in the normal test run (no database, no browser): the
 * generator of the made-up site (same seed, same bytes), the budgets as `06` section 2 sets them, the percentile
 * and the report.
 */
const SMALL: LayoutSize = {
  buildings: 3,
  levelsPerBuilding: 4,
  roomsPerLevel: 5,
  outlinePoints: 12,
  roomPoints: 9,
};

describe('the made-up site (site-layout-data.ts)', () => {
  it('gives the same bytes for the same seed, and other bytes for another seed', () => {
    const a = makeSiteLayout(LAYOUT_SEED, SMALL);
    const b = makeSiteLayout(LAYOUT_SEED, SMALL);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(layoutFingerprint(a)).toBe(layoutFingerprint(b));
    expect(layoutFingerprint(makeSiteLayout(LAYOUT_SEED + 1, SMALL))).not.toBe(
      layoutFingerprint(a),
    );
  });

  it('pins the fingerprint of the large site, so a change of the generator is seen', () => {
    // A new value here means every earlier report was made on other data. Change it on purpose only, and say so
    // in docs/14 "Loading performance".
    expect(layoutFingerprint(makeSiteLayout(LAYOUT_SEED, LARGE_SITE))).toBe(
      'fb0203615c733188e3667723c88e10ef70b5d796c91f314859bb2a0c7eaee0ca',
    );
    expect(layoutFingerprint(makeSiteLayout(LAYOUT_SEED, SMALL))).toBe(
      '0b891689013eb4da43b8570c57dd3e3c9e9fd02f157ee4bb6807c15a12b57c20',
    );
  });

  it('has the size it names', () => {
    const layout = makeSiteLayout(LAYOUT_SEED, LARGE_SITE);
    expect(layout.buildings).toHaveLength(20);
    expect(layout.buildings.every((b) => b.levels.length === 40)).toBe(true);
    expect(layout.buildings.flatMap((b) => b.levels).every((l) => l.rooms.length === 50)).toBe(
      true,
    );
    expect(layout.buildings.every((b) => b.footprint.coordinates[0]!.length === 50)).toBe(true);
    expect(LARGE_SITE.outlinePoints).toBeLessThanOrEqual(FOOTPRINT_RING_MAX_POINTS);
  });

  it('names nothing real and repeats no source key', () => {
    const layout = makeSiteLayout(LAYOUT_SEED, SMALL);
    const names = layout.buildings.flatMap((b) => [
      b.name,
      ...b.levels.flatMap((l) => [l.name, ...l.rooms.map((r) => r.name)]),
    ]);
    expect(names.every((name) => /^(Building \d{2}|L\d{2}|Room \d+\.\d{2})$/.test(name))).toBe(
      true,
    );
    const keys = layout.buildings.flatMap((b) => [
      b.externalId,
      ...b.levels.flatMap((l) => [l.externalId, ...l.rooms.map((r) => r.externalId)]),
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('draws every outline as the sync stores one: closed, counter-clockwise, 7 decimals, kept as it is', () => {
    const layout = makeSiteLayout(LAYOUT_SEED, SMALL);
    const rings = layout.buildings.flatMap((b) => [
      b.footprint.coordinates[0]!,
      ...b.levels.flatMap((l) => l.rooms.map((r) => r.boundary.coordinates[0]!)),
    ]);
    for (const ring of rings) {
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      // The shoelace sum is positive for a counter-clockwise ring.
      let area = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        area += ring[i]![0] * ring[i + 1]![1] - ring[i + 1]![0] * ring[i]![1];
      }
      expect(area).toBeGreaterThan(0);
      for (const [x, y] of ring) {
        expect(Math.round(x * 1e7) / 1e7).toBe(x);
        expect(Math.round(y * 1e7) / 1e7).toBe(y);
      }
    }
    // The zone sync's own cleaner keeps every room outline unchanged.
    for (const room of layout.buildings.flatMap((b) => b.levels.flatMap((l) => l.rooms))) {
      expect(cleanZoneBoundary(room.boundary)).toEqual({ ok: true, boundary: room.boundary });
    }
  });
});

describe('the budgets (budgets.ts) are those of 06 section 2', () => {
  it('has the three profiles of section 2.1, the weak one reported only', () => {
    expect(
      PROFILES.map((p) => [
        p.name,
        p.downloadKbps,
        p.uploadKbps,
        p.roundTripMs,
        p.cpuSlowdown,
        p.gated,
      ]),
    ).toEqual([
      ['office', 50_000, 10_000, 20, 1, true],
      ['site_4g', 9_000, 1_500, 170, 4, true],
      ['weak_site', 1_600, 750, 300, 4, false],
    ]);
  });

  it('allows 3 MB and two whole answers for the first view, 20 runs a case', () => {
    expect(FIRST_VIEW_MAX_BYTES).toBe(3_000_000);
    expect(FIRST_VIEW_MAX_API_REQUESTS).toBe(2);
    expect(FULL_RUNS_PER_CASE).toBe(20);
  });
});

describe('the report (report.ts)', () => {
  it('takes the nearest-rank percentile: of 20 runs the 15th and the 19th value', () => {
    const runs = Array.from({ length: 20 }, (_, i) => 20 - i); // 20 down to 1
    expect(percentile(runs, 75)).toBe(15);
    expect(percentile(runs, 95)).toBe(19);
    expect(percentile(runs, 100)).toBe(20);
    expect(percentile([7], 50)).toBe(7);
    expect(() => percentile([], 75)).toThrow();
    expect(() => percentile([1], 0)).toThrow();
  });

  it('fails a gated row only when its value is over the budget', () => {
    const row = { case: 'c', profile: 'p', cache: 'cold', measure: 'm' };
    expect(gated(row, 3_000_000, 3_000_000).result).toBe('pass');
    expect(gated(row, 3_000_001, 3_000_000).result).toBe('fail');
    expect(reported({ ...row, got: '5 ms' }).result).toBe('reported');
  });

  it('writes the table and the same rows as JSON', () => {
    const row = { case: 'Site | layout', profile: 'Office', cache: 'cold', measure: 'bytes' };
    const report = {
      title: 'T',
      context: { Commit: 'abc' },
      rows: [gated(row, 10, 5, ' B'), reported({ ...row, got: '1 / 2 ms' })],
      notes: ['A note.'],
    };
    const markdown = renderReport(report);
    expect(markdown).toContain('- **Result:** 1 gated row(s) failed');
    expect(markdown).toContain(
      '| Site \\| layout | Office | cold | bytes | at most 5 B | 10 B | fail |',
    );
    expect(markdown).toContain('| reported | 1 / 2 ms | — |');
    expect(markdown).toContain('- A note.');
    const dir = mkdtempSync(join(tmpdir(), 'p2-36a-'));
    try {
      const path = writeReport('r', report, dir);
      expect(readFileSync(path, 'utf8')).toBe(markdown);
      expect(JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8'))).toEqual(report);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
