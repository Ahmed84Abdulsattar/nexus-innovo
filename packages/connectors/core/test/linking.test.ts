import type { LinkingSettings } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  decideSite,
  InMemoryCatalogueRepository,
  runCatalogueSync,
  type AssetTypeRef,
  type SiteFacts,
  type SourceAsset,
} from '../src/index.js';

const site = { externalId: '1270', name: 'GHAFWOODS' };
const suggest: LinkingSettings = {
  nameMatch: 'suggest',
  createProjectsForNewSites: false,
  maxProjectsCreatedPerRun: 10,
};
const none: SiteFacts = { nameCandidates: [] };
const one = (blocked = false): SiteFacts => ({
  nameCandidates: [{ projectId: 'p1', blockedBySameSource: blocked }],
});

describe('decideSite (ADR 0012 section 4.1)', () => {
  it('identity wins over everything, and flags a link that came back', () => {
    const active = { projectId: 'p9', projectRetired: false, linkRetired: true };
    expect(
      decideSite(
        site,
        { activeLink: active, nameCandidates: one().nameCandidates },
        {
          nameMatch: 'auto',
          createProjectsForNewSites: true,
          maxProjectsCreatedPerRun: 10,
        },
      ),
    ).toEqual({ kind: 'identity', projectId: 'p9', reopenedLink: true });
  });

  it('a link to a retired project is a to-do, never an un-retire', () => {
    expect(
      decideSite(
        site,
        {
          activeLink: { projectId: 'p9', projectRetired: true, linkRetired: false },
          nameCandidates: [],
        },
        suggest,
      ),
    ).toEqual({ kind: 'todo', reason: 'project_retired' });
  });

  it('name match: off ignores it, suggest proposes it, auto links it', () => {
    expect(decideSite(site, one(), { ...suggest, nameMatch: 'off' })).toEqual({
      kind: 'todo',
      reason: 'site_not_linked',
    });
    expect(decideSite(site, one(), suggest)).toEqual({
      kind: 'todo',
      reason: 'name_match',
      suggestedProjectId: 'p1',
    });
    expect(decideSite(site, one(), { ...suggest, nameMatch: 'auto' })).toEqual({
      kind: 'auto_link',
      projectId: 'p1',
    });
  });

  it('a candidate that already has a link from the same source is never linked, even in auto', () => {
    expect(decideSite(site, one(true), { ...suggest, nameMatch: 'auto' })).toEqual({
      kind: 'todo',
      reason: 'name_match_blocked',
      suggestedProjectId: 'p1',
    });
  });

  it('more than one candidate never links and never suggests, in any mode', () => {
    const two: SiteFacts = {
      nameCandidates: [
        { projectId: 'p1', blockedBySameSource: false },
        { projectId: 'p2', blockedBySameSource: false },
      ],
    };
    for (const nameMatch of ['suggest', 'auto'] as const) {
      expect(
        decideSite(site, two, {
          nameMatch,
          createProjectsForNewSites: true,
          maxProjectsCreatedPerRun: 10,
        }),
      ).toEqual({
        kind: 'todo',
        reason: 'ambiguous_name',
        candidateProjectIds: ['p1', 'p2'],
      });
    }
  });

  it('creates a project only with creation on and no name candidate at all', () => {
    expect(decideSite(site, none, suggest)).toEqual({ kind: 'todo', reason: 'site_not_linked' });
    expect(
      decideSite(site, none, {
        ...suggest,
        createProjectsForNewSites: true,
        maxProjectsCreatedPerRun: 10,
      }),
    ).toEqual({
      kind: 'create',
    });
    // A matching project exists (here blocked, or with matching off): no duplicate is created.
    expect(
      decideSite(site, one(), {
        nameMatch: 'off',
        createProjectsForNewSites: true,
        maxProjectsCreatedPerRun: 10,
      }).kind,
    ).toBe('todo');
  });

  it('hardening rules: unlink history, rename, twins, dismissal and invalid names block automatic linking', () => {
    const auto: LinkingSettings = {
      ...suggest,
      nameMatch: 'auto',
      createProjectsForNewSites: true,
    };
    // An admin unlinked the site before: neither auto nor create.
    expect(decideSite(site, { ...one(), previouslyUnlinked: true }, auto)).toEqual({
      kind: 'todo',
      reason: 'previously_unlinked',
    });
    expect(decideSite(site, { ...none, previouslyUnlinked: true }, auto)).toEqual({
      kind: 'todo',
      reason: 'previously_unlinked',
    });
    // Suggest is still fine after an unlink (a person confirms).
    expect(decideSite(site, { ...one(), previouslyUnlinked: true }, suggest).kind).toBe('todo');
    // Renamed after the site was first seen: suggested, not linked.
    expect(
      decideSite(
        site,
        {
          nameCandidates: [
            { projectId: 'p1', blockedBySameSource: false, renamedAfterSiteSeen: true },
          ],
        },
        auto,
      ),
    ).toEqual({ kind: 'todo', reason: 'name_match', suggestedProjectId: 'p1' });
    // A twin site waits, even with exactly one project of that name or none at all.
    for (const facts of [one(), none]) {
      expect(decideSite(site, { ...facts, duplicatePending: true }, auto)).toEqual({
        kind: 'todo',
        reason: 'ambiguous_name',
      });
    }
    // A dismissed item blocks everything automatic; an invalid name is a to-do.
    expect(decideSite(site, { ...one(), todoStatus: 'ignored' }, auto)).toEqual({
      kind: 'todo',
      reason: 'dismissed',
    });
    expect(decideSite(site, { ...none, nameInvalid: true }, auto)).toEqual({
      kind: 'todo',
      reason: 'invalid_site_name',
    });
    // An active link still wins over a dismissal (identity).
    expect(
      decideSite(
        site,
        {
          activeLink: { projectId: 'p9', projectRetired: false, linkRetired: false },
          nameCandidates: [],
          todoStatus: 'ignored',
        },
        auto,
      ).kind,
    ).toBe('identity');
  });

  it('a site seen for the first time is never auto-linked or created', () => {
    const auto: LinkingSettings = {
      ...suggest,
      nameMatch: 'auto',
      createProjectsForNewSites: true,
    };
    expect(decideSite(site, { ...one(), firstSighting: true }, auto)).toEqual({
      kind: 'todo',
      reason: 'name_match',
      suggestedProjectId: 'p1',
    });
    expect(decideSite(site, { ...none, firstSighting: true }, auto)).toEqual({
      kind: 'todo',
      reason: 'site_not_linked',
    });
    expect(decideSite(site, { ...one(), firstSighting: false }, auto).kind).toBe('auto_link');
  });

  it('Q102: a retired site record keeps its retired link retired and blocks every automatic step', () => {
    const auto: LinkingSettings = {
      ...suggest,
      nameMatch: 'auto',
      createProjectsForNewSites: true,
    };
    const gone = { ...site, recordRetired: true };
    const link = (projectRetired: boolean, linkRetired: boolean) => ({
      activeLink: { projectId: 'p9', projectRetired, linkRetired },
      nameCandidates: [],
    });
    for (const projectRetired of [false, true]) {
      expect(decideSite(gone, link(projectRetired, true), auto)).toEqual({
        kind: 'todo',
        reason: 'site_retired',
      });
    }
    // Not retired yet, or made by an admin later: still the identity (the retire step decides, not this rule).
    expect(decideSite(gone, link(false, false), auto).kind).toBe('identity');
    // No record, or an active one, is not a retired record: the link is reopened.
    expect(decideSite(site, link(false, true), auto)).toEqual({
      kind: 'identity',
      projectId: 'p9',
      reopenedLink: true,
    });
    expect(decideSite(gone, one(), auto)).toEqual({
      kind: 'todo',
      reason: 'name_match',
      suggestedProjectId: 'p1',
    });
    expect(decideSite(gone, none, auto)).toEqual({ kind: 'todo', reason: 'site_retired' });
  });

  it('a site without a name cannot be matched or created', () => {
    expect(
      decideSite({ externalId: '1', name: null }, none, {
        nameMatch: 'auto',
        createProjectsForNewSites: true,
        maxProjectsCreatedPerRun: 10,
      }),
    ).toEqual({ kind: 'todo', reason: 'no_site_name' });
    expect(decideSite({ externalId: '1', name: '   ' }, none, suggest).kind).toBe('todo');
  });
});

const types: AssetTypeRef[] = [{ id: 't-gen', code: 'generic', sourceNames: [] }];
const asset = (id: string, over: Partial<SourceAsset> = {}): SourceAsset => ({
  externalId: id,
  name: `Asset ${id}`,
  ...over,
});
const withSite: Partial<SourceAsset> = {
  siteExternalId: '1270',
  sourceSite: { externalId: '1270', name: 'GHAFWOODS' },
};

async function run(
  repo: InMemoryCatalogueRepository,
  assets: SourceAsset[],
  linking?: LinkingSettings,
) {
  let clock = Date.parse('2026-11-27T08:00:00Z');
  return runCatalogueSync({
    connector: {
      sourceSystem: 'datoms',
      listAssets: () => Promise.resolve({ assets, total: assets.length, complete: true }),
    },
    repo,
    settings: { retireAfterMisses: 2, retireMaxFraction: 0.5, ...(linking ? { linking } : {}) },
    now: () => new Date((clock += 1000)),
  });
}

describe('catalogue sync with site linking (in-memory)', () => {
  it('places the assets of a linked site and leaves the others with a to-do', async () => {
    const repo = new InMemoryCatalogueRepository(types);
    repo.projects.push({ id: 'p1', name: 'Ghafwoods', retired: false });
    repo.links.set('1270', { projectId: 'p1', retired: false, method: 'admin' });
    const { details } = await run(repo, [
      asset('1', withSite),
      asset('2'),
      asset('3', { siteExternalId: '5', sourceSite: { externalId: '5', name: 'Other' } }),
    ]);
    expect(repo.assets.get('1')!.projectId).toBe('p1');
    expect(repo.assets.get('2')!.projectId).toBeNull();
    expect(repo.assets.get('3')!.projectId).toBeNull();
    expect(repo.todos.get('asset\u00002')?.reason).toBe('no_site');
    expect(repo.todos.get('asset\u00003')?.reason).toBe('site_not_linked');
    expect(repo.siteTodos.get('5')).toMatchObject({ reason: 'site_not_linked' });
    expect(details.linking).toMatchObject({
      sites: 2,
      byIdentity: 1,
      unmatched: 1,
      assetsPlaced: 1,
      assetsKept: 0,
    });
    expect(repo.periods).toEqual([{ externalId: '1', projectId: 'p1' }]);
  });

  it('suggest (the default) writes a to-do with the suggestion and links nothing', async () => {
    const repo = new InMemoryCatalogueRepository(types);
    repo.projects.push({ id: 'p1', name: '  ghafwoods ', retired: false });
    const { details } = await run(repo, [asset('1', withSite)]);
    expect(repo.links.size).toBe(0);
    expect(repo.siteTodos.get('1270')).toEqual({ reason: 'name_match', suggestedProjectId: 'p1' });
    expect(details.linking).toMatchObject({ suggested: 1, autoLinked: 0, assetsPlaced: 0 });
    expect(repo.assets.get('1')!.projectId).toBeNull();
  });

  it('auto links an exact name and places the assets; a second run changes nothing', async () => {
    const repo = new InMemoryCatalogueRepository(types);
    repo.projects.push({ id: 'p1', name: 'GHAFWOODS', retired: false });
    const linking: LinkingSettings = {
      nameMatch: 'auto',
      createProjectsForNewSites: false,
      maxProjectsCreatedPerRun: 10,
    };
    // First sight: only the to-do item is written (a suggestion); nothing is linked.
    const first = await run(repo, [asset('1', withSite)], linking);
    expect(first.details.linking).toMatchObject({ autoLinked: 0, suggested: 1, assetsPlaced: 0 });
    expect(repo.links.size).toBe(0);
    const second = await run(repo, [asset('1', withSite)], linking);
    expect(second.details.linking).toMatchObject({ autoLinked: 1, assetsPlaced: 1 });
    expect(repo.links.get('1270')).toMatchObject({ projectId: 'p1', method: 'auto_name' });
    const third = await run(repo, [asset('1', withSite)], linking);
    expect(third.details.linking).toMatchObject({ byIdentity: 1, autoLinked: 0, assetsPlaced: 0 });
  });

  it('creates a project for a new site only when asked', async () => {
    const off = new InMemoryCatalogueRepository(types);
    await run(off, [asset('1', withSite)]);
    expect(off.projects).toHaveLength(0);

    const on = new InMemoryCatalogueRepository(types);
    const create: LinkingSettings = {
      nameMatch: 'suggest',
      createProjectsForNewSites: true,
      maxProjectsCreatedPerRun: 10,
    };
    await run(on, [asset('1', withSite)], create);
    expect(on.projects).toHaveLength(0); // first sight: the to-do item only
    await run(on, [asset('1', withSite)], create);
    expect(on.projects).toHaveLength(1);
    expect(on.links.get('1270')).toMatchObject({ method: 'created' });
    expect(on.assets.get('1')!.projectId).toBe(on.projects[0]!.id);
  });

  it('never moves an asset that already has a project, and never re-places one an admin removed', async () => {
    const repo = new InMemoryCatalogueRepository(types);
    repo.projects.push(
      { id: 'p1', name: 'Ghafwoods', retired: false },
      { id: 'p2', name: 'Other', retired: false },
    );
    repo.links.set('1270', { projectId: 'p1', retired: false, method: 'admin' });
    await run(repo, [asset('1', withSite)]);
    expect(repo.assets.get('1')!.projectId).toBe('p1');
    // An admin moves it to p2: the source keeps its hands off.
    repo.assets.get('1')!.projectId = 'p2';
    const kept = await run(repo, [asset('1', withSite)]);
    expect(repo.assets.get('1')!.projectId).toBe('p2');
    expect(kept.details.linking).toMatchObject({ assetsKept: 1, assetsPlaced: 0 });
    // An admin takes it out of every project: its period history stops a re-placement.
    repo.assets.get('1')!.projectId = null;
    await run(repo, [asset('1', withSite)]);
    expect(repo.assets.get('1')!.projectId).toBeNull();
  });
});
