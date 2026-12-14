import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type {
  ListSitesOptions,
  SourceConnector,
  SourceSite,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';
import { createDatomsConnector, type DatomsConnectorHandle } from '@nexus/connectors-datoms';
import { scopeConnector } from '../src/jobs/scoped-connector.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';

/**
 * QA for D21-06c on the worker side: `WorkerConnector.listSites` passes the walk (and the signal) through; a connector
 * without a site list gives an empty, NOT complete walk; the worker never imports the DATOMS client; and the non-prod
 * `scopeConnector` wraps `listSites` (added by D21-06e: it filters to the subset and forces incomplete; tested in
 * `d21-06e-sites.test.ts`).
 */

const here = dirname(fileURLToPath(import.meta.url));

/**
 * A minimal connector (the worker has no dependency on @nexus/testing): the `sites` pages are served one by one, the
 * signal checked before each; without `sites` there is no listSites at all.
 */
class FakeConnector implements SourceConnector {
  readonly sourceSystem = 'datoms';
  siteCalls = 0;
  readonly listSites?: (options?: ListSitesOptions) => Promise<SourceSiteCatalogue>;
  constructor(options: { sites?: { pages: SourceSite[][] } } = {}) {
    const walk = options.sites;
    if (walk) {
      this.listSites = async (opts) => {
        const seen = new Map<string, SourceSite>();
        let rows = 0;
        for (const page of walk.pages) {
          opts?.signal?.throwIfAborted();
          await Promise.resolve();
          this.siteCalls++;
          for (const s of page) {
            rows++;
            if (!seen.has(s.externalId)) seen.set(s.externalId, s);
          }
        }
        const sites = [...seen.values()];
        return {
          sites,
          total: rows,
          complete: sites.length === rows,
          invalidRows: 0,
          capped: false,
        };
      };
    }
  }
  listAssets(): never {
    throw new Error('not used');
  }
  readLatest(): never {
    throw new Error('not used');
  }
}

function handleOf(connector: SourceConnector): DatomsConnectorHandle {
  return {
    connector,
    mode: 'fixtures',
    setMaxShare() {},
    setFleetSize() {},
    restoreBudget: () => Promise.resolve(),
    slowdownFactor: () => 1,
    usage: () => [],
  };
}

function worker(create: (share: number) => DatomsConnectorHandle) {
  return new WorkerConnector(() => Promise.resolve(0.1), create, { warn() {} }, 0.1);
}

describe('QA D21-06c: WorkerConnector.listSites', () => {
  it('a connector with no site list gives an empty, incomplete walk (nothing can be retired from it)', async () => {
    const w = worker(() => handleOf(new FakeConnector()));
    await w.refreshBudgetShare('catalogue_sync');
    const out = await w.listSites();
    expect(out).toEqual({ sites: [], complete: false, invalidRows: 0, capped: false });
    expect(out).not.toHaveProperty('total');
  });

  it('passes the walk and the abort signal through to the connector', async () => {
    const fake = new FakeConnector({
      sites: { pages: [[{ externalId: 'a' }], [{ externalId: 'b' }]] },
    });
    const w = worker(() => handleOf(fake));
    await w.refreshBudgetShare('catalogue_sync');
    expect(await w.listSites()).toMatchObject({ complete: true, total: 2 });
    const ctrl = new AbortController();
    ctrl.abort(new Error('leader lost'));
    await expect(w.listSites({ signal: ctrl.signal })).rejects.toThrow('leader lost');
    expect(fake.siteCalls).toBe(2);
  });

  it('fixtures mode end to end: the default synthetic walk is complete, the invalid-row one is not, errors keep their name', async () => {
    const w = worker((maxShare) =>
      createDatomsConnector({ env: {}, maxShare, maxShareCeiling: 0.1 }),
    );
    await w.refreshBudgetShare('catalogue_sync');
    expect(await w.listSites()).toMatchObject({ total: 5, invalidRows: 0, complete: true });
    const invalid = worker((maxShare) =>
      createDatomsConnector({
        env: {},
        maxShare,
        maxShareCeiling: 0.1,
        fixtures: { sitePages: ['sites-list-invalid-row.json'] },
      }),
    );
    await invalid.refreshBudgetShare('catalogue_sync');
    expect(await invalid.listSites()).toMatchObject({ total: 2, invalidRows: 1, complete: false });

    const refused = worker((maxShare) =>
      createDatomsConnector({
        env: {},
        maxShare,
        maxShareCeiling: 0.1,
        fixtures: { sitePages: ['sites-403.json'] },
      }),
    );
    await refused.refreshBudgetShare('catalogue_sync');
    await expect(refused.listSites()).rejects.toMatchObject({
      name: 'DatomsApiError',
      authScope: 'endpoint',
      endpoint: 'sites.list',
    });
  });

  it('nothing is called before the budget share was read', async () => {
    let built = 0;
    const w = worker(() => {
      built++;
      return handleOf(new FakeConnector({ sites: { pages: [[]] } }));
    });
    await expect(w.listSites()).rejects.toThrow(/budget share not read yet/);
    expect(built).toBe(0);
  });

  it('scopeConnector (non-prod live subset) wraps listSites since D21-06e; without a site list it has none', () => {
    const fake = new FakeConnector({ sites: { pages: [[{ externalId: 'a' }]] } });
    const scoped = scopeConnector(fake, ['asset-1']);
    expect(scoped.listSites).toBeTypeOf('function');
    expect(scopeConnector(new FakeConnector(), ['asset-1']).listSites).toBeUndefined();
    const plan = readFileSync(
      join(here, '..', '..', '..', 'docs', 'sprints', 'D21-06-sites.md'),
      'utf8',
    );
    expect(plan).toContain(
      '`scopeConnector` (`apps/worker/src/jobs/scoped-connector.ts`) needs a `listSites` wrapper',
    );
  });

  it('the worker source never imports the DATOMS client package', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && readFileSync(p, 'utf8').includes('@nexus/datoms-client')) {
          offenders.push(p);
        }
      }
    };
    walk(join(here, '..', 'src'));
    expect(offenders).toEqual([]);
  });
});
