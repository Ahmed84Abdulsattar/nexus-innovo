import { syncNotShownItemSchema } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  hubNotShownLines,
  hubsNotReadOf,
  sortNotShown,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import { HUBS_NOT_READ_MAX } from '../src/jobs/bim-source-sync/bim-source-store.js';

/** P2-50c (Q692): a hub the connector did not read becomes a fixed `notShown[]` line. Every name is made up. */
describe('hubs not read', () => {
  it('each hub once, with its id and name as reported; an id that is empty or too long is dropped', () => {
    expect(
      hubsNotReadOf([
        { externalId: 'b.hub-1', name: 'Hub one', reason: 'region_unknown' },
        { externalId: 'b.hub-1', name: 'Hub one again', reason: 'region_unknown' },
        { externalId: 'b.hub-2', reason: 'region_unknown' },
        { externalId: '', name: 'No id', reason: 'region_unknown' },
        { externalId: 'x'.repeat(501), reason: 'region_unknown' },
        { externalId: 'b.hub-3', name: 'x'.repeat(501), reason: 'region_unknown' },
      ]),
    ).toEqual([
      { id: 'b.hub-1', name: 'Hub one' },
      { id: 'b.hub-2', name: null },
      { id: 'b.hub-3', name: null },
    ]);
    expect(hubsNotReadOf(undefined)).toEqual([]);
    const many = Array.from({ length: HUBS_NOT_READ_MAX + 5 }, (_, i) => ({
      externalId: `b.hub-${i}`,
      reason: 'region_unknown' as const,
    }));
    expect(hubsNotReadOf(many)).toHaveLength(HUBS_NOT_READ_MAX);
  });

  it('a line of kind source_hub with the fixed reason, the name or else the id, and no project; first in the order', () => {
    const lines = hubNotShownLines([
      { id: 'b.hub-1', name: 'Hub one' },
      { id: 'b.hub-2', name: null },
    ]);
    expect(lines).toEqual([
      { kind: 'source_hub', projectId: null, name: 'Hub one', reason: 'hub_region_unknown' },
      { kind: 'source_hub', projectId: null, name: 'b.hub-2', reason: 'hub_region_unknown' },
    ]);
    for (const line of lines) expect(syncNotShownItemSchema.parse(line)).toEqual(line);
    const sorted = sortNotShown([
      { kind: 'source_project', projectId: null, name: 'A', reason: 'no_project_code_match' },
      ...lines,
    ]);
    expect(sorted.map((l) => l.kind)).toEqual(['source_hub', 'source_hub', 'source_project']);
  });
});
