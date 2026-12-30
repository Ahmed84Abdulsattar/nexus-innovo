import { describe, expect, it } from 'vitest';
import { cutNotShown } from '../src/modules/admin-integrations/admin-integrations.repository.js';

/**
 * P2-50c review M2: the character cut of the API keeps the lines of the hubs not read (`source_hub`) first, as the
 * worker's cut does, then the counted lines with no project, then the others in the worker's order. Made-up names.
 */
const PROJECT = '00000000-0000-4000-8000-00000000c002';
const projectLine = (i: number) => ({
  kind: 'floor_plan',
  projectId: PROJECT,
  name: `Floor ${i} ${'x'.repeat(200)}`,
  reason: 'no_view_for_level',
});
const hubLine = {
  kind: 'source_hub',
  projectId: null,
  name: 'Hub elsewhere',
  reason: 'hub_region_unknown',
};
const countedHub = {
  kind: 'source_hub',
  projectId: null,
  name: null,
  reason: 'hub_region_unknown',
  count: 4,
};
const counted = {
  kind: 'source_project',
  projectId: null,
  name: null,
  reason: 'no_project_code_match',
  count: 12,
};
const details = (notShown: unknown[]) => ({
  job: 'bim_source_sync',
  notShown,
  notShownCount: notShown.length,
  notShownTruncated: false,
});

describe('the API cut of a notShown list with hub lines (P2-50c review M2)', () => {
  it('200 project lines and one hub line: the hub line stays, first, and the project lines fill the rest', () => {
    const lines = [hubLine, ...Array.from({ length: 200 }, (_, i) => projectLine(i))];
    for (const max of [2_000, 10_000, 30_000]) {
      const cut = cutNotShown(details(lines), max)!;
      expect(JSON.stringify(cut).length).toBeLessThanOrEqual(max);
      const kept = cut['notShown'] as unknown[];
      expect(kept[0]).toEqual(hubLine);
      expect(kept).toEqual(lines.slice(0, kept.length));
      expect(kept.length).toBeLessThan(lines.length);
      expect(cut['notShownCount']).toBe(201);
      expect(cut['notShownTruncated']).toBe(true);
    }
  });

  it('the hub lines get room before the counted lines and the others, even when they come later in the list', () => {
    const lines = [
      ...Array.from({ length: 50 }, (_, i) => projectLine(i)),
      counted,
      hubLine,
      countedHub,
    ];
    const room = JSON.stringify({
      ...details([]),
      notShown: [hubLine, countedHub],
      notShownCount: 53,
      notShownTruncated: true,
    }).length;
    // Room for the two hub lines only: the counted line and the project lines go.
    expect(cutNotShown(details(lines), room)!['notShown']).toEqual([hubLine, countedHub]);
    // Room for one more short line: the counted line with no project, not a long project line.
    const more = room + JSON.stringify(counted).length + 1;
    expect(cutNotShown(details(lines), more)!['notShown']).toEqual([counted, hubLine, countedHub]);
  });
});
