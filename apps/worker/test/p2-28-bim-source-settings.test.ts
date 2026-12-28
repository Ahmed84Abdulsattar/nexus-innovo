import { AutodeskShapedTree, SyntheticModelSourceConnector } from '@nexus/connectors-core/testing';
import type { SourceModelItem } from '@nexus/connectors-core';
import { bimSourceSyncDetailsSchema, syncRunDetailsSchema } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  BIM_SOURCE_DEFAULTS,
  latestWalkSlot,
  parseBimSourceSettings,
} from '../src/jobs/bim-source-sync/bim-source-settings.js';

/** P2-28 without a database: the settings, the daily slot, the run details and the synthetic tree of the kit. */

const SEEDED = {
  'bim.source_poll_minutes': 15,
  'bim.source_walk_hour_local': 3,
  'bim.source_file_types': ['rvt', 'ifc', 'nwd', 'dwg', 'pdf'],
  'bim.source_max_depth': 12,
  'bim.source_budget_share': 0.5,
  'bim.source_linked_walk_hours': 2,
  'job.bim-source-sync.max_run_seconds': 3000,
  'catalogue.retire_after_misses': 3,
};

describe('P2-28 bim-source-sync settings', () => {
  it('reads the seeded values', () => {
    expect(parseBimSourceSettings(SEEDED)).toEqual({
      ...BIM_SOURCE_DEFAULTS,
      retireAfterMisses: 3,
      invalid: [],
    });
  });

  it('a missing or invalid value falls back to the default and is named; the retire rule fails closed', () => {
    const parsed = parseBimSourceSettings({
      ...SEEDED,
      'bim.source_poll_minutes': 0,
      'bim.source_walk_hour_local': 24,
      'bim.source_file_types': ['RVT'],
      'bim.source_max_depth': '12',
      'bim.source_budget_share': 1.5,
      'bim.source_linked_walk_hours': 0,
      'job.bim-source-sync.max_run_seconds': 5,
      'catalogue.retire_after_misses': 0,
    });
    expect(parsed).toMatchObject({ ...BIM_SOURCE_DEFAULTS, retireAfterMisses: null });
    expect(parsed.invalid).toHaveLength(8);
    expect(parseBimSourceSettings({}).retireAfterMisses).toBeNull();
    expect(parseBimSourceSettings({}).invalid).toContain('catalogue.retire_after_misses');
  });

  it('the daily slot is the latest 03:00 in Dubai (UTC+4)', () => {
    const slot = (iso: string, hour = 3) =>
      new Date(latestWalkSlot(Date.parse(iso), hour)).toISOString();
    // 06:00 UTC is 10:00 in Dubai: today's 03:00 has passed (it was 23:00 UTC the day before).
    expect(slot('2026-12-10T06:00:00Z')).toBe('2026-12-09T23:00:00.000Z');
    expect(slot('2026-12-09T23:00:00Z')).toBe('2026-12-09T23:00:00.000Z');
    // One millisecond earlier it is still yesterday's slot.
    expect(slot('2026-12-09T22:59:59.999Z')).toBe('2026-12-08T23:00:00.000Z');
    expect(slot('2026-12-10T06:00:00Z', 0)).toBe('2026-12-09T20:00:00.000Z');
    expect(slot('2026-12-10T06:00:00Z', 23)).toBe('2026-12-09T19:00:00.000Z');
  });
});

describe('P2-28 run details', () => {
  const written = { seen: 0, inserted: 0, updated: 0, retired: 0, revived: 0 };
  const details = {
    job: 'bim_source_sync' as const,
    projects: { ...written, listed: false, complete: false },
    walks: { ...written, due: 0, done: 0, complete: 0, left: 0 },
    versions: { ...written, files: 0, read: 0, left: 0 },
    steps: [],
    calls: 0,
    warnings: [],
  };

  it('are one of the sync run detail shapes, and carry codes and counts only', () => {
    expect(syncRunDetailsSchema.parse(details)).toEqual(details);
    expect(
      bimSourceSyncDetailsSchema.safeParse({
        ...details,
        warnings: [
          { code: 'budget', part: 'walks' },
          { code: 'step_failed', step: 'mark-tracked' },
        ],
      }).success,
    ).toBe(true);
    expect(
      bimSourceSyncDetailsSchema.safeParse({ ...details, warnings: [{ code: 'something_else' }] })
        .success,
    ).toBe(false);
    expect(bimSourceSyncDetailsSchema.safeParse({ ...details, calls: -1 }).success).toBe(false);
  });
});

describe('the synthetic Autodesk-shaped tree (test kit)', () => {
  const walk = async (connector: SyntheticModelSourceConnector, projectId: string) => {
    const items: SourceModelItem[] = [];
    let complete = false;
    for await (const page of connector.walkFolders({
      externalId: projectId,
      hubExternalId: 'hub',
    })) {
      items.push(...page.items);
      if (page.last) complete = page.complete;
    }
    return { complete, paths: items.map((i) => i.path).sort() };
  };

  it('a change to the tree is seen by the next walk: a new file, a move, a removed folder, a new version', async () => {
    const tree = new AutodeskShapedTree({ pageSize: 2 });
    const connector = new SyntheticModelSourceConnector({ fixture: tree.fixture });
    const { projectId, topFolderId } = tree.addProject('Synthetic project');
    const models = tree.addFolder(topFolderId, 'Models');
    const drawings = tree.addFolder(topFolderId, 'Drawings');
    const tower = tree.addFile(models, 'Tower.rvt', 2);

    expect(await walk(connector, projectId)).toEqual({
      complete: true,
      paths: [
        'Project Files',
        'Project Files/Drawings',
        'Project Files/Models',
        'Project Files/Models/Tower.rvt',
      ],
    });
    tree.addFile(topFolderId, 'Site.ifc');
    tree.move(tower, drawings);
    tree.remove(models);
    expect((await walk(connector, projectId)).paths).toEqual([
      'Project Files',
      'Project Files/Drawings',
      'Project Files/Drawings/Tower.rvt',
      'Project Files/Site.ifc',
    ]);

    const item = {
      externalId: tower,
      project: { externalId: projectId, hubExternalId: tree.hubId },
    };
    const numbers = async () =>
      (await connector.listVersions(item)).versions.map((v) => v.versionNo).sort();
    expect(await numbers()).toEqual([1, 2]);
    tree.addVersion(tower);
    expect(await numbers()).toEqual([1, 2, 3]);
    tree.removeNewestVersion(tower);
    expect(await numbers()).toEqual([1, 2]);

    // Pages of two: three projects are two pages of the project list.
    tree.addProject('Second');
    const { projectId: third } = tree.addProject('Third');
    const listed: string[] = [];
    for await (const page of connector.listProjects())
      listed.push(...page.projects.map((p) => p.name));
    expect(listed).toEqual(['Synthetic project', 'Second', 'Third']);
    tree.removeProject(third);
    expect(() => tree.removeProject(third)).toThrow(/unknown project/);
  });
});
