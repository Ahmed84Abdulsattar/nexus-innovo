import {
  AutodeskShapedTree,
  SyntheticModelShapeReader,
  SyntheticModelSourceConnector,
  SyntheticModelZoneReader,
  syntheticBoxOutline,
} from '@nexus/connectors-core/testing';
import type { SourceModelZone } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import { BIM_SOURCE_SYNC_JOB } from '@nexus/shared';
import { sql } from 'kysely';
import type { JobRunContext } from '../../src/common/job-runner.js';
import { createBimSourceSyncSteps } from '../../src/jobs/bim-source-sync/bim-source-sync-steps.factory.js';
import { runBimSourceSync } from '../../src/jobs/bim-source-sync/bim-source-sync.js';

/**
 * THE SYNTHETIC PHASE 2 CONTENT OF THE LAPTOP DEMO (P2-24, docs/runbooks/laptop-demo.md, Q750).
 *
 * Until real Autodesk content and keys exist (P2-25), the demo shows made-up models. They reach the database the way
 * real ones will (ADR 0026): ONE run of the worker's own job, `runBimSourceSync`, with the production list of steps
 * (`createBimSourceSyncSteps`: link by code, track, levels and plans, model sync, shape fill, zones), against the
 * synthetic Autodesk-shaped tree and readers of the connector test kit. So the buildings, levels, plan links, models,
 * outlines, zones and the integration health run are written by the worker's code, as the worker's role. Nothing is
 * written by hand.
 *
 * This file is in a test folder, never in `src`: the kit cannot run in an app (ADR 0020 decision 15, the lint rule),
 * and no setting or variable of the worker can name a synthetic source. It is run only by `pnpm demo:start` and
 * `pnpm demo:reset` (through `seed-demo.ts`, on the demo database only) and by the test
 * `apps/api/test/p2-24-demo-content-db.test.ts`.
 *
 * Every name is made up and says "Synthetic". The two Nexus projects are the local sample projects of
 * `db/seeds/dev-sample-projects.sql` (codes SMP-01 and SMP-02, fictional too): the source projects carry their codes
 * as job numbers, which is how the worker links a project (Q490). A third source project's job number matches no
 * Nexus project, and a fourth has none, so integration health has something to say about what it could not link.
 */

/** The made-up Forma projects: the job number links one to a Nexus project of the same code (Q490). */
export const DEMO_LINKED_CODES = ['SMP-01', 'SMP-02'] as const;
/** A job number no Nexus project has: the worker links nothing and says so. */
export const DEMO_UNMATCHED_JOB_NUMBER = 'SYN-NO-MATCH-01';

const M_PER_DEG_LAT = 111_195;
const r7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/** A point `east` and `north` metres from `center` (longitude, latitude). */
function offset(center: readonly [number, number], east: number, north: number): [number, number] {
  const mPerDegLon = M_PER_DEG_LAT * Math.cos((center[1] * Math.PI) / 180);
  return [r7(center[0] + east / mPerDegLon), r7(center[1] + north / M_PER_DEG_LAT)];
}

/** A square room outline of `sizeM` metres, its south-west corner `east`/`north` metres from `center`. */
function roomSquare(center: readonly [number, number], east: number, north: number, sizeM: number) {
  const sw = offset(center, east, north);
  const se = offset(center, east + sizeM, north);
  const ne = offset(center, east + sizeM, north + sizeM);
  const nw = offset(center, east, north + sizeM);
  return { type: 'Polygon', coordinates: [[sw, se, ne, nw, sw]] };
}

/** Rooms on the given levels, in a row inside a building of about 40 m by 25 m around `center`. */
function rooms(
  prefix: string,
  center: readonly [number, number],
  levels: readonly { guid: string; name: string }[],
  options: { boundaries: boolean; unboundedRoom?: boolean },
): SourceModelZone[] {
  const out: SourceModelZone[] = [];
  for (const [li, level] of levels.entries()) {
    for (let i = 0; i < 4; i += 1) {
      out.push({
        externalId: `${prefix}-room-${li}-${i}`,
        name: `Synthetic ${['Lobby', 'Office', 'Meeting room', 'Plant room'][i]!}`,
        number: `${li}.${String(i + 1).padStart(2, '0')}`,
        kind: i === 3 ? 'Area' : 'Room',
        levelGuid: level.guid,
        ...(options.boundaries ? { boundary: roomSquare(center, -18 + i * 9, -6, 8) } : {}),
      });
    }
  }
  if (options.unboundedRoom && levels[0]) {
    // A room the model gives with no boundary: listed with no outline ("No outline").
    out.push({
      externalId: `${prefix}-room-unbounded`,
      name: 'Synthetic Store',
      number: '0.99',
      kind: 'Room',
      levelGuid: levels[0].guid,
    });
  }
  return out;
}

export interface SyntheticDemoOutcome {
  /** True when the database already had a run of the model source: nothing was done (the seed runs once). */
  skipped: boolean;
  status?: 'ok' | 'partial';
  /** What the worker wrote, counted from the database after the run. */
  counts?: {
    projects: number;
    buildings: number;
    levels: number;
    models: number;
    zones: number;
    outlines: number;
  };
}

/** The point of a Nexus project, by its code: the outlines and rooms are placed around it. */
async function projectPoint(db: Database, code: string): Promise<[number, number]> {
  const row = await db
    .selectFrom('core.project')
    .select(['latitude', 'longitude'])
    .where('code', '=', code)
    .where('retired_at', 'is', null)
    .executeTakeFirst();
  if (!row || row.latitude === null || row.longitude === null) {
    throw new Error(
      `The demo content needs the local sample project ${code} with a position (db/seeds/dev-sample-projects.sql): run the seed first.`,
    );
  }
  return [Number(row.longitude), Number(row.latitude)];
}

/**
 * Loads the synthetic content with one run of `bim-source-sync`, as the worker runs it. `db` must be a session of the
 * worker's role (`nexus_worker`). Runs once: a database that already has a run of the job is left as it is.
 */
export async function seedSyntheticDemo(
  db: Database,
  options: { log?: (line: string) => void } = {},
): Promise<SyntheticDemoOutcome> {
  const log = options.log ?? (() => undefined);
  const prior = await db
    .selectFrom('integration.sync_run')
    .select('id')
    .where('job', '=', BIM_SOURCE_SYNC_JOB)
    .limit(1)
    .executeTakeFirst();
  if (prior) {
    log(
      'the model source has already run on this database: the synthetic content is there; nothing to do',
    );
    return { skipped: true };
  }

  const [codeA, codeB] = DEMO_LINKED_CODES;
  const centerA = await projectPoint(db, codeA);
  const centerB = await projectPoint(db, codeB);

  const tree = new AutodeskShapedTree();
  const shapes = new SyntheticModelShapeReader();
  const zones = new SyntheticModelZoneReader();

  // Project A: a tower with four levels, two floor plans, an outline and rooms with outlines; and a podium model
  // whose location is not set (no georeference), so its building has levels but no shape, and says why.
  const a = tree.addProject('Synthetic Forma project A', { jobNumber: codeA });
  const modelsA = tree.addFolder(a.topFolderId, 'Models');
  const tower = tree.addFile(modelsA, 'Synthetic Tower A.rvt', 1);
  const towerLevels = [
    { guid: 'syn-a-b1', name: 'Synthetic B1', elevation: -4, height: 4 },
    { guid: 'syn-a-l00', name: 'Synthetic Level 00', elevation: 0, height: 5 },
    { guid: 'syn-a-l01', name: 'Synthetic Level 01', elevation: 5, height: 4 },
    { guid: 'syn-a-roof', name: 'Synthetic Roof', elevation: 9 },
  ];
  tree.setDetail(tree.newestVersionId(tower), {
    derivativeState: 'success',
    converted: true,
    views: [
      { externalId: 'syn-a-3d', name: 'Synthetic {3D}', dimension: '3d', kind: 'view' },
      {
        externalId: 'syn-a-sheet-a100',
        name: 'Synthetic A-100 Ground floor plan',
        dimension: '2d',
        kind: 'sheet',
      },
      {
        externalId: 'syn-a-sheet-a101',
        name: 'Synthetic A-101 First floor plan',
        dimension: '2d',
        kind: 'sheet',
      },
    ],
    hasLevelData: true,
    levels: towerLevels,
    elevationUnit: 'm',
    planTies: [
      { levelGuid: 'syn-a-l00', viewExternalId: 'syn-a-sheet-a100', via: 'sheet' },
      { levelGuid: 'syn-a-l01', viewExternalId: 'syn-a-sheet-a101', via: 'sheet' },
    ],
    invalidRows: 0,
    complete: true,
  });
  shapes.setShape(
    tree.newestVersionId(tower),
    { kind: 'outline', geometry: syntheticBoxOutline(centerA, 40, 25, 15) },
    { bottomM: -4, topM: 12, sharesLevelZero: false },
  );
  zones.setZones(
    tree.newestVersionId(tower),
    rooms('syn-a', centerA, towerLevels.slice(1, 3), { boundaries: true, unboundedRoom: true }),
  );

  // A Revit file: only `rvt` files become models (MODEL_FILE_TYPES of the model sync).
  const podium = tree.addFile(modelsA, 'Synthetic Podium A.rvt', 1);
  tree.setDetail(tree.newestVersionId(podium), {
    derivativeState: 'success',
    converted: true,
    views: [{ externalId: 'syn-p-3d', name: 'Synthetic {3D}', dimension: '3d', kind: 'view' }],
    hasLevelData: true,
    levels: [
      { guid: 'syn-p-l00', name: 'Synthetic Podium 00', elevation: 0, height: 4.5 },
      { guid: 'syn-p-l01', name: 'Synthetic Podium 01', elevation: 4.5 },
    ],
    elevationUnit: 'm',
    planTies: [],
    invalidRows: 0,
    complete: true,
  });
  shapes.setNoOutline(tree.newestVersionId(podium), 'no_georeference');
  zones.setNothing(tree.newestVersionId(podium), 'not_exposed');

  // Project B: an office building with an outline, and rooms the model lists without boundaries.
  const b = tree.addProject('Synthetic Forma project B', { jobNumber: codeB });
  const office = tree.addFile(b.topFolderId, 'Synthetic Office B.rvt', 1);
  const officeLevels = [
    { guid: 'syn-b-l00', name: 'Synthetic Ground', elevation: 0, height: 4 },
    { guid: 'syn-b-l01', name: 'Synthetic First', elevation: 4, height: 3.5 },
    { guid: 'syn-b-l02', name: 'Synthetic Second', elevation: 7.5 },
  ];
  tree.setDetail(tree.newestVersionId(office), {
    derivativeState: 'success',
    converted: true,
    views: [
      { externalId: 'syn-b-3d', name: 'Synthetic {3D}', dimension: '3d', kind: 'view' },
      {
        externalId: 'syn-b-plan-ground',
        name: 'Synthetic Ground plan',
        dimension: '2d',
        kind: 'view',
      },
    ],
    hasLevelData: true,
    levels: officeLevels,
    elevationUnit: 'm',
    planTies: [{ levelGuid: 'syn-b-l00', viewExternalId: 'syn-b-plan-ground', via: 'view' }],
    invalidRows: 0,
    complete: true,
  });
  shapes.setShape(tree.newestVersionId(office), {
    kind: 'bounding_box',
    geometry: syntheticBoxOutline(centerB, 30, 20, 0),
  });
  zones.setZones(
    tree.newestVersionId(office),
    rooms('syn-b', centerB, officeLevels.slice(0, 2), { boundaries: false }),
  );

  // Source projects the worker cannot link: a job number no Nexus project has, and no job number at all.
  const unmatched = tree.addProject('Synthetic Forma project with an unknown job number', {
    jobNumber: DEMO_UNMATCHED_JOB_NUMBER,
  });
  tree.addFile(unmatched.topFolderId, 'Synthetic Unlinked.rvt', 1);
  tree.addProject('Synthetic Forma project with no job number');

  const connector = new SyntheticModelSourceConnector({
    fixture: tree.fixture,
    sourceSystem: 'autodesk_forma',
  });
  const controller = new AbortController();
  const deadline = Date.now() + 600_000;
  const context: JobRunContext = {
    signal: controller.signal,
    deadlineAt: deadline,
    remainingMs: () => Math.max(0, deadline - Date.now()),
    timedOut: false,
    call: async (fn) => fn(controller.signal),
  };
  const outcome = await runBimSourceSync(
    {
      db,
      source: { connector },
      steps: createBimSourceSyncSteps(connector, { shapeReader: shapes, zoneReader: zones }),
      memory: { budgetRestored: false },
    },
    context,
  );
  if (outcome.status !== 'ok') {
    const codes = outcome.details.warnings.map((w) => w.code).join(', ');
    throw new Error(
      `the synthetic model source run ended ${outcome.status} (${codes || 'no warning'})`,
    );
  }

  const count = async (query: ReturnType<typeof sql<{ n: string }>>): Promise<number> =>
    Number((await query.execute(db)).rows[0]?.n ?? 0);
  const linked = sql`SELECT id FROM core.project WHERE code IN (${sql.join([codeA, codeB])})`;
  const counts = {
    projects: await count(sql<{ n: string }>`SELECT count(*) AS n FROM (${linked}) p`),
    buildings: await count(
      sql<{ n: string }>`SELECT count(*) AS n FROM core.building
                          WHERE retired_at IS NULL AND project_id IN (${linked})`,
    ),
    levels: await count(
      sql<{
        n: string;
      }>`SELECT count(*) AS n FROM core.level l JOIN core.building b ON b.id = l.building_id
                          WHERE l.retired_at IS NULL AND b.project_id IN (${linked})`,
    ),
    models: await count(
      sql<{
        n: string;
      }>`SELECT count(*) AS n FROM bim.model WHERE retired_at IS NULL AND project_id IN (${linked})`,
    ),
    zones: await count(
      sql<{
        n: string;
      }>`SELECT count(*) AS n FROM core.zone WHERE retired_at IS NULL AND project_id IN (${linked})`,
    ),
    outlines: await count(
      sql<{ n: string }>`SELECT count(*) AS n FROM core.building
                          WHERE footprint IS NOT NULL AND project_id IN (${linked})`,
    ),
  };
  log(
    `synthetic content written by the worker steps: ${counts.buildings} buildings, ${counts.levels} levels, ` +
      `${counts.models} models, ${counts.outlines} outlines, ${counts.zones} zones in ${counts.projects} projects`,
  );
  return { skipped: false, status: outcome.status, counts };
}
