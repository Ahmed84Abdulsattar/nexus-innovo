import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Q71 security review L5: positions stored before a category was withheld (or before Q71 hid unreviewed ones) are
 * still in `telemetry.asset_location_history` (rows are never deleted, CLAUDE.md rule 8; the one-off purge is open
 * question Q72). No endpoint reads that table today, so those old positions cannot leave the API. This guard keeps
 * it that way: a module that starts to read the table must first apply the location rule (`isLocationShown` /
 * `locationShownSql`) and then update this test on purpose.
 */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(path);
    return /\.(ts|sql)$/.test(e.name) ? [path] : [];
  });
}

describe('no API module reads telemetry.asset_location_history (Q71 review L5)', () => {
  it('finds the API sources', () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(20);
  });

  it('no source file names the table', () => {
    const offenders = sourceFiles(SRC).filter((file) =>
      /asset_location_history/i.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
