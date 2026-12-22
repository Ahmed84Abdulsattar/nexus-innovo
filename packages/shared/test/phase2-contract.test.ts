import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import * as shared from '../src/index.js';

/**
 * P2-01: the shared phase 2 contract against its two sources, read from the files themselves so the code and the
 * plan cannot drift apart: docs/proposals/phase2/openapi-phase2.yaml (examples and enums) and section 8.10 of
 * docs/proposals/phase2/05-architecture.md (audit actions).
 *
 * Every example of the YAML has a case below; a last test fails when the YAML gains an example with no case.
 * "Refuses an unknown key": a request schema fails on it (422); an answer schema drops it, so it never passes through.
 */

type Json = Record<string, unknown>;

const docs = new URL('../../../docs/proposals/phase2/', import.meta.url);
const openapi = parse(readFileSync(new URL('openapi-phase2.yaml', docs), 'utf8')) as {
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, Json>; responses: Record<string, Json> };
};
const architecture = readFileSync(new URL('05-architecture.md', docs), 'utf8');

const HTTP_METHODS = ['get', 'put', 'post', 'patch', 'delete'];

/** Every example of the YAML's paths, by an id such as `GET /v1/x 200` or `POST /v1/x request#glb`. */
function collectExamples(): Map<string, unknown> {
  const found = new Map<string, unknown>();
  const add = (id: string, content: unknown): void => {
    for (const media of Object.values((content ?? {}) as Record<string, Json>)) {
      if (media['example'] !== undefined) found.set(id, media['example']);
      for (const [name, example] of Object.entries((media['examples'] ?? {}) as Json)) {
        found.set(`${id}#${name}`, (example as Json)['value']);
      }
    }
  };
  for (const [path, operations] of Object.entries(openapi.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = operations[method];
      if (operation === undefined) continue;
      const id = `${method.toUpperCase()} ${path}`;
      add(`${id} request`, (operation['requestBody'] as Json | undefined)?.['content']);
      for (const [status, response] of Object.entries((operation['responses'] ?? {}) as Json)) {
        add(`${id} ${status}`, (response as Json)['content']);
      }
    }
  }
  return found;
}

const examples = collectExamples();
const used = new Set<string>();

function example(id: string): Json {
  const value = examples.get(id);
  if (value === undefined) throw new Error(`No example in the YAML for: ${id}`);
  used.add(id);
  return structuredClone(value) as Json;
}

const enumOf = (schemaName: string, ...path: string[]): unknown => {
  let node: unknown = openapi.components.schemas[schemaName];
  for (const key of path) node = (node as Json)[key];
  return (node as Json)['enum'];
};

/** The first value under `key`, at any depth. */
function findKey(node: unknown, key: string): unknown {
  if (typeof node !== 'object' || node === null) return undefined;
  for (const [name, value] of Object.entries(node)) {
    if (name === key) return value;
    const below = findKey(value, key);
    if (below !== undefined) return below;
  }
  return undefined;
}

const without = (value: Json, key: string): Json =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

const accepts = (schema: z.ZodType, value: unknown): void => {
  const result = schema.safeParse(value);
  expect(result.success ? [] : result.error.issues).toEqual([]);
};
const refuses = (schema: z.ZodType, value: unknown): void => {
  expect(schema.safeParse(value).success).toBe(false);
};
/** A request schema: the example passes, the same with one unknown key does not. */
const strictCase = (schema: z.ZodType, value: Json): void => {
  accepts(schema, value);
  refuses(schema, { ...value, surprise: 1 });
};
/** An answer schema: the example passes, and an unknown key is dropped by the parse. */
const answerCase = (schema: z.ZodType, value: Json): void => {
  accepts(schema, value);
  const parsed = schema.parse({ ...value, surprise: 1 }) as Json;
  expect(parsed).not.toHaveProperty('surprise');
};

/** Every property name a schema can carry, at any depth. */
function propertyNames(schema: z.ZodType): string[] {
  const names = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties') Object.keys(value as Json).forEach((name) => names.add(name));
      walk(value);
    }
  };
  walk(z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }));
  return [...names];
}

const ID = '0193a7c2-0000-7000-8000-0000000000a1';
const ID2 = '0193a7c2-0000-7000-8000-0000000000a2';
const AT = '2027-01-14T10:02:11Z';
const SHA = '3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a';

describe('the contract lists', () => {
  it('MODULE_KEYS is the ModuleKey enum of the YAML and the list of 05 section 8.4', () => {
    expect([...shared.MODULE_KEYS]).toEqual(enumOf('ModuleKey'));
    const check = /`module_key` \| text NOT NULL \| CHECK in \(([^)]*)\)/.exec(architecture)?.[1];
    const inDatabase = [...(check ?? '').matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    expect(inDatabase.sort()).toEqual([...shared.MODULE_KEYS].sort());
    expect(new Set(shared.MODULE_KEYS).size).toBe(shared.MODULE_KEYS.length);
  });

  it('refuses an unknown module key', () => {
    for (const key of shared.MODULE_KEYS) accepts(shared.moduleKeySchema, key);
    refuses(shared.moduleKeySchema, 'weather');
    refuses(shared.moduleKeySchema, 'Equipment');
    expect(shared.isModuleKey('cctv')).toBe(true);
    expect(shared.isModuleKey('weather')).toBe(false);
  });

  it('gives every module a feed kind, a flag and an existing permission (05 sections 7.1 and 11.6, ADR 0022)', () => {
    const keys = [...shared.MODULE_KEYS].sort();
    expect(Object.keys(shared.MODULE_FEED_KINDS).sort()).toEqual(keys);
    expect(Object.keys(shared.MODULE_FEATURE_FLAGS).sort()).toEqual(keys);
    expect(Object.keys(shared.MODULE_PERMISSIONS).sort()).toEqual(keys);
    for (const kind of Object.values(shared.MODULE_FEED_KINDS))
      accepts(shared.feedKindSchema, kind);
    for (const permission of Object.values(shared.MODULE_PERMISSIONS)) {
      expect(shared.PERMISSION_KEYS).toContain(permission);
    }
    expect(shared.MODULE_FEED_KINDS).toMatchObject({
      equipment: 'live',
      energy: 'live',
      trips: 'live',
      manpower: 'live',
      cctv: 'catalogue',
      materials: 'static',
      site_layout: 'static',
    });
    const flags = Object.values(shared.MODULE_FEATURE_FLAGS).filter((flag) => flag !== null);
    for (const flag of [
      'project.bim',
      'project.materials',
      'project.trips',
      'project.manpower',
      'project.cctv',
    ]) {
      expect(flags).toContain(flag);
    }
    expect(flags).toHaveLength(5);
  });

  it('PHASE2_PROBLEM_CODES is the ProblemCodePhase2 enum of the YAML, and all are in PROBLEM_CODES', () => {
    expect([...shared.PHASE2_PROBLEM_CODES]).toEqual(enumOf('ProblemCodePhase2'));
    for (const code of shared.PHASE2_PROBLEM_CODES) {
      expect(shared.PROBLEM_CODES).toContain(code);
      accepts(shared.problemCodeSchema, code);
      accepts(shared.phase2ProblemCodeSchema, code);
    }
    expect(new Set(shared.PROBLEM_CODES).size).toBe(shared.PROBLEM_CODES.length);
    // The phase 1 values stay.
    for (const code of ['data_busy', 'project_retired', 'data_issue_rate_limited']) {
      expect(shared.PROBLEM_CODES).toContain(code);
    }
    refuses(shared.problemCodeSchema, 'model_exploded');
    refuses(shared.phase2ProblemCodeSchema, 'data_busy');
  });

  it('every phase 2 code is used by a path of the YAML', () => {
    const text = JSON.stringify(openapi.paths);
    for (const code of shared.PHASE2_PROBLEM_CODES) expect(text).toContain(`\`${code}\``);
  });

  it('PHASE2_AUDIT_ACTIONS is the list of 05 section 8.10 and holds every x-audit of the YAML', () => {
    const row = architecture
      .split('\n')
      .find((line) => line.startsWith('| `audit.log` | New actions:'));
    const inPlan = [...(row ?? '').matchAll(/`([a-z]+\.[a-z_]+)`/g)].map((m) => m[1]);
    expect(inPlan.length).toBeGreaterThan(0);
    expect([...shared.PHASE2_AUDIT_ACTIONS].sort()).toEqual(
      inPlan.filter((a) => a !== 'audit.log').sort(),
    );

    const xAudit = new Set<string>();
    for (const operations of Object.values(openapi.paths)) {
      for (const operation of Object.values(operations)) {
        const value = operation['x-audit'];
        if (typeof value === 'string') value.split(',').forEach((a) => xAudit.add(a.trim()));
      }
    }
    expect(xAudit.size).toBeGreaterThan(0);
    for (const action of xAudit) expect(shared.PHASE2_AUDIT_ACTIONS).toContain(action);

    for (const action of shared.PHASE2_AUDIT_ACTIONS) {
      expect(shared.AUDIT_ACTIONS).toContain(action);
      accepts(shared.auditActionSchema, action);
    }
    expect(new Set(shared.AUDIT_ACTIONS).size).toBe(shared.AUDIT_ACTIONS.length);
    refuses(shared.auditActionSchema, 'bim.model_uploaded');
    refuses(shared.phase2AuditActionSchema, 'auth.sign_in');
  });

  it('adds no permission key: the YAML uses existing keys only (ADR 0022)', () => {
    const phase1Keys = [
      'portfolio.read',
      'project.read',
      'asset.read',
      'telemetry.history',
      'events.read',
      'explorer.use',
      'explorer.export',
      'admin.users.manage',
      'admin.projects.manage',
      'admin.integrations',
      'admin.settings',
      'audit.read',
      'data_issue.report',
      'data_issue.read',
      'data_issue.resolve',
      'cctv.view',
      'media.read',
      'bim.view',
    ];
    expect([...shared.PERMISSION_KEYS]).toEqual(phase1Keys);
    const notKeys = new Set(['any-signed-in', 'internal', 'model-ticket']);
    for (const operations of Object.values(openapi.paths)) {
      for (const operation of Object.values(operations)) {
        const permission = operation['x-permission'];
        if (typeof permission !== 'string' || notKeys.has(permission)) continue;
        expect(shared.PERMISSION_KEYS).toContain(permission);
      }
    }
  });

  it('keeps every other contract enum equal to the YAML', () => {
    const pairs: [readonly string[], unknown][] = [
      [shared.FEED_KINDS, enumOf('ProjectModule', 'properties', 'feedKind')],
      [shared.MODULE_SUMMARY_STATES, enumOf('ModuleSummary', 'properties', 'state')],
      [shared.VALUE_ORIGINS, enumOf('ModuleSummary', 'properties', 'valueOrigin')],
      [shared.VALUE_ORIGINS, enumOf('TripsSummary', 'properties', 'valueOrigin')],
      [shared.MODEL_DELIVERIES, enumOf('ModelDelivery')],
      [shared.MODEL_KINDS, enumOf('Model', 'properties', 'kind')],
      [shared.MODEL_VERSION_STATUSES, enumOf('AdminModelVersion', 'properties', 'status')],
      [shared.MODEL_FILE_ROLES, enumOf('ModelFile', 'properties', 'role')],
      [shared.MODEL_FILE_STATES, enumOf('ModelFile', 'properties', 'state')],
      [
        shared.ARCGIS_HOSTS,
        enumOf('ModelVersionManifest', 'properties', 'arcgis', 'properties', 'host'),
      ],
      [shared.ELEMENT_KEY_KINDS, enumOf('ElementLink', 'properties', 'keyKind')],
      [shared.FLOOR_PLAN_FORMATS, enumOf('FloorPlan', 'properties', 'format')],
      [shared.FLOOR_PLAN_REJECT_REASONS, enumOf('FloorPlanRejectReason')],
      [shared.MODEL_REJECT_REASONS, enumOf('ModelRejectReason')],
      [shared.BIM_SOURCE_ITEM_KINDS, enumOf('BimSourceItem', 'properties', 'kind')],
      [shared.FACT_BUCKETS, enumOf('FactSeries', 'properties', 'bucket')],
      [
        shared.FACT_POINT_STATES,
        enumOf('FactSeries', 'properties', 'points', 'items', 'properties', 'state'),
      ],
      [shared.FACT_DAY_STATES, enumOf('ManpowerSummary', 'properties', 'state')],
      [shared.STATUS_TONES, enumOf('StatusTone')],
      [shared.MATERIAL_CHANGES, enumOf('MaterialHistoryItem', 'properties', 'change')],
      [shared.MATERIAL_IMPORT_STATUSES, enumOf('MaterialImport', 'properties', 'status')],
      [shared.STREAM_PROTOCOLS, enumOf('StreamTicket', 'properties', 'protocol')],
    ];
    for (const [ours, theirs] of pairs) expect([...ours]).toEqual(theirs);

    const columns = openapi.components.schemas['MaterialsColumnMap']?.['properties'] as Json;
    const columnFields = (columns['columns'] as Json)['properties'] as Json;
    expect([...shared.MATERIAL_COLUMN_FIELDS].sort()).toEqual(Object.keys(columnFields).sort());
    expect([...shared.MATERIAL_REQUIRED_COLUMN_FIELDS]).toEqual(
      (columns['columns'] as Json)['required'],
    );
    expect(shared.MATERIAL_LABEL_TONES).toEqual(shared.STATUS_TONES.filter((t) => t !== 'unknown'));
  });
});

describe('modules: the live fields, the modules list and the overview', () => {
  it('accepts the project list example', () => {
    const page = example('GET /v1/projects 200');
    const items = page['items'] as Json[];
    for (const item of items) answerCase(shared.projectLiveFieldsSchema, item);
    // Q370: the example is the full phase 1 item plus the live fields, so the mock serves what the web accepts.
    answerCase(shared.projectLivePageSchema, page);
    refuses(shared.projectLivePageSchema, {
      ...page,
      items: items.map((item) => without(item, 'type')),
    });
    refuses(shared.projectLivePageSchema, {
      ...page,
      items: items.map((item) => without(item, 'live')),
    });
    refuses(shared.projectLiveFieldsSchema, { live: true, lastDataAt: null });
  });

  it('accepts the project detail example', () => {
    const detail = example('GET /v1/projects/{projectId} 200');
    answerCase(shared.projectLiveDetailSchema, detail);
    answerCase(shared.projectLiveFieldsSchema, detail);
    refuses(shared.projectLiveDetailSchema, without(detail, 'liveSources'));
    refuses(shared.projectLiveDetailSchema, without(detail, 'timezone'));
  });

  it('accepts the modules list example and refuses an unknown module', () => {
    const body = example('GET /v1/projects/{projectId}/modules 200');
    answerCase(shared.projectModulesSchema, body);
    const modules = body['modules'] as Json[];
    answerCase(shared.projectModuleSchema, modules[0] as Json);
    refuses(shared.projectModulesSchema, {
      ...body,
      modules: [{ ...modules[0], key: 'weather' }],
    });
    refuses(shared.projectModuleSchema, { ...modules[0], feedKind: 'push' });
  });

  it('accepts the overview example and refuses a summary under an unknown key', () => {
    const body = example('GET /v1/projects/{projectId}/overview 200');
    answerCase(shared.projectOverviewSchema, body);
    const summaries = body['summaries'] as Json;
    refuses(shared.projectOverviewSchema, {
      ...body,
      summaries: { ...summaries, weather: { state: 'ok' } },
    });
    answerCase(shared.moduleSummarySchema, summaries['equipment'] as Json);
    accepts(shared.moduleSummarySchema, { state: 'error' });
    accepts(shared.moduleSummarySchema, {
      state: 'no_data',
      headline: { value: null, label: 'trips' },
      valueOrigin: 'counted',
      asOf: null,
    });
    refuses(shared.moduleSummarySchema, { state: 'ok', headline: { value: 1.5, label: 'x' } });
    refuses(shared.moduleSummarySchema, {
      state: 'ok',
      lines: Array.from({ length: 7 }, () => ({ label: 'a', value: 1 })),
    });
    // A header key the contract does not name is dropped.
    const parsed = shared.projectOverviewSchema.parse({
      ...body,
      project: { ...(body['project'] as Json), sourceSiteId: 'x' },
    });
    expect(parsed.project).not.toHaveProperty('sourceSiteId');
  });

  it('integration health query and sources', () => {
    expect(shared.integrationHealthQuerySchema.parse({})).toEqual({ sourceSystem: 'datoms' });
    strictCase(shared.integrationHealthQuerySchema, { sourceSystem: 'materials_sheet' });
    refuses(shared.integrationHealthQuerySchema, { sourceSystem: 'x'.repeat(61) });
    const source = { sourceSystem: 'datoms', sourceName: 'A source', enabled: true };
    answerCase(shared.integrationSourceSchema, source);
    answerCase(shared.integrationSourceListSchema, {
      items: [{ ...source, lastRunAt: AT, lastRunOk: null }],
    });
    refuses(shared.integrationSourceSchema, { sourceSystem: 'datoms', sourceName: 'A source' });
  });
});

describe('spatial: buildings, levels and zones', () => {
  it('accepts the buildings example', () => {
    const body = example('GET /v1/projects/{projectId}/buildings 200');
    answerCase(shared.buildingListSchema, body);
    const building = (body['items'] as Json[])[0] as Json;
    answerCase(shared.buildingSchema, building);
    answerCase(shared.levelSchema, (building['levels'] as Json[])[0] as Json);
    refuses(shared.levelSchema, { id: ID, name: 'L02', sortOrder: 3 });
  });

  it('accepts the zone body example and refuses an unknown key', () => {
    const body = example('POST /v1/admin/projects/{projectId}/zones request');
    strictCase(shared.zoneInputSchema, body);
    accepts(shared.zoneBoundarySchema, body['boundary']);
    refuses(shared.zoneInputSchema, { ...body, name: '' });
    refuses(shared.zoneInputSchema, { ...body, name: 'x'.repeat(121) });
    refuses(shared.zoneInputSchema, { ...body, kind: 'x'.repeat(61) });
    refuses(shared.zoneInputSchema, { ...body, boundary: null });
    refuses(shared.zoneInputSchema, { name: 'Zone' });
    // The stored zone, as the list returns it.
    const zone = {
      id: ID,
      name: body['name'],
      kind: body['kind'],
      levelId: null,
      buildingId: null,
    };
    answerCase(shared.zoneSchema, { ...zone, boundary: body['boundary'] });
    answerCase(shared.zoneSchema, { ...zone, boundary: null });
    answerCase(shared.zoneListSchema, { items: [{ ...zone, boundary: null }] });
    refuses(shared.zoneSchema, { ...zone, boundary: { type: 'Point', coordinates: [55, 25] } });
  });

  it('zoneBoundarySchema holds the shape rules of a boundary', () => {
    const ring = [
      [55.2621, 25.0451],
      [55.2629, 25.0451],
      [55.2629, 25.0457],
      [55.2621, 25.0451],
    ];
    accepts(shared.zoneBoundarySchema, { type: 'Polygon', coordinates: [ring] });
    accepts(shared.zoneBoundarySchema, { type: 'MultiPolygon', coordinates: [[ring], [ring]] });
    refuses(shared.zoneBoundarySchema, { type: 'Polygon', coordinates: [ring], crs: 'EPSG:3997' });
    refuses(shared.zoneBoundarySchema, { type: 'LineString', coordinates: ring });
    refuses(shared.zoneBoundarySchema, { type: 'Polygon', coordinates: [ring.slice(0, 3)] });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring.slice(0, 3), [55, 25]]],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[[255, 25], ...ring.slice(1, 3), [255, 25]]],
    });
    refuses(shared.zoneBoundarySchema, { type: 'Polygon', coordinates: [] });
    const long = (points: number): number[][] => {
      const first = [55, 25];
      const middle = Array.from({ length: points - 2 }, (_, i) => [55 + (i + 1) / 1e5, 25.1]);
      return [first, ...middle, first];
    };
    accepts(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [long(shared.ZONE_BOUNDARY_MAX_POINTS)],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [long(shared.ZONE_BOUNDARY_MAX_POINTS + 1)],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'MultiPolygon',
      coordinates: [[long(1500)], [long(501)]],
    });
  });

  it('accepts the zone change example: a partial body with at least one field (Q374)', () => {
    const body = example('PATCH /v1/admin/projects/{projectId}/zones/{zoneId} request');
    strictCase(shared.zonePatchSchema, body);
    expect(Object.keys(body)).toEqual(['name']);
    const full = example('POST /v1/admin/projects/{projectId}/zones request');
    accepts(shared.zonePatchSchema, full);
    accepts(shared.zonePatchSchema, { kind: null });
    accepts(shared.zonePatchSchema, { levelId: null });
    accepts(shared.zonePatchSchema, { boundary: full['boundary'] });
    refuses(shared.zonePatchSchema, {});
    refuses(shared.zonePatchSchema, { boundary: null });
    refuses(shared.zonePatchSchema, { name: '' });
    refuses(shared.zonePatchSchema, { name: null });
    refuses(shared.zonePatchSchema, { kind: 'x'.repeat(61) });
    refuses(shared.zonePatchSchema, { name: 'Zone', status: 'open' });
    // The create body still needs a name and a boundary.
    refuses(shared.zoneInputSchema, body);
  });

  it('zone list query and admin zone path', () => {
    expect(shared.zoneListQuerySchema.parse({})).toEqual({ scope: 'all' });
    strictCase(shared.zoneListQuerySchema, { levelId: ID, scope: 'level' });
    refuses(shared.zoneListQuerySchema, { scope: 'building' });
    accepts(shared.adminZoneParamsSchema, { projectId: ID, zoneId: ID2 });
    refuses(shared.adminZoneParamsSchema, { projectId: ID, zoneId: 'x' });
  });
});

describe('bim: models, versions, plans and the source catalogue', () => {
  const file = {
    id: ID,
    role: 'model_3d',
    relativePath: 'levels/GF.glb',
    levelRef: 'GF',
    contentType: 'model/gltf-binary',
    sizeBytes: 9200111,
    sha256: SHA,
    state: 'uploaded',
    rejectReason: null,
  };
  const version = {
    id: ID,
    modelId: ID2,
    versionNo: 1,
    status: 'draft',
    delivery: 'blob_glb',
    georeference: null,
    note: null,
    files: [file],
    sourceVersionId: null,
    checkReport: null,
    createdAt: AT,
    createdByName: 'Admin User',
    submittedAt: null,
    checkedAt: null,
    publishedAt: null,
    publishedByName: null,
    retiredAt: null,
  };

  it('accepts the level plans example', () => {
    const body = example('GET /v1/projects/{projectId}/levels/{levelId}/plans 200');
    answerCase(shared.floorPlanListSchema, body);
    const plan = (body['items'] as Json[])[0] as Json;
    answerCase(shared.floorPlanSchema, plan);
    refuses(shared.floorPlanSchema, { ...plan, format: 'dwg' });
    const adminPlan = {
      ...plan,
      state: 'pending',
      rejectReason: null,
      sourceItemId: ID,
      sortOrder: 0,
    };
    answerCase(shared.adminFloorPlanSchema, adminPlan);
    answerCase(shared.adminFloorPlanListSchema, {
      items: [{ ...adminPlan, state: 'rejected', rejectReason: 'not_pdf' }],
    });
    refuses(shared.adminFloorPlanSchema, plan);
  });

  it('accepts the models example', () => {
    const body = example('GET /v1/projects/{projectId}/models 200');
    answerCase(shared.modelListSchema, body);
    const model = (body['items'] as Json[])[0] as Json;
    answerCase(shared.modelSchema, model);
    refuses(shared.modelSchema, { ...model, kind: 'campus' });
    refuses(shared.modelSchema, { ...model, currentVersion: null });
    const glb = example(
      'POST /v1/admin/projects/{projectId}/models/{modelId}/versions request#glb',
    );
    accepts(shared.modelSchema, {
      ...model,
      currentVersion: {
        ...(model['currentVersion'] as Json),
        delivery: 'blob_glb',
        georeference: glb['georeference'],
        parts: [{ path: 'shell.glb', levelId: null, sizeBytes: 18200344 }],
      },
    });
  });

  it('accepts both model access examples and nothing else', () => {
    const id = 'POST /v1/projects/{projectId}/models/{modelId}/access 200';
    const sceneLayer = example(`${id}#sceneLayer`);
    const blob = example(`${id}#blob`);
    answerCase(shared.modelAccessSchema, sceneLayer);
    answerCase(shared.modelAccessSchema, blob);
    answerCase(shared.modelAccessArcgisSchema, sceneLayer);
    answerCase(shared.modelAccessBlobSchema, blob);
    refuses(shared.modelAccessArcgisSchema, blob);
    refuses(shared.modelAccessSchema, { ...blob, delivery: 'none' });
    refuses(shared.modelAccessSchema, { ...sceneLayer, serviceUrl: 'not a url' });
  });

  it('accepts the create model example and refuses an unknown key', () => {
    const body = example('POST /v1/admin/projects/{projectId}/models request');
    strictCase(shared.adminModelCreateSchema, body);
    refuses(shared.adminModelCreateSchema, { ...body, kind: 'campus' });
    refuses(shared.adminModelCreateSchema, { ...body, name: 'x'.repeat(121) });
    refuses(shared.adminModelCreateSchema, { kind: 'site' });
  });

  it('accepts both manifest examples and refuses an unknown key at every depth', () => {
    const id = 'POST /v1/admin/projects/{projectId}/models/{modelId}/versions request';
    const sceneLayer = example(`${id}#sceneLayer`);
    const glb = example(`${id}#glb`);
    strictCase(shared.modelVersionManifestSchema, sceneLayer);
    strictCase(shared.modelVersionManifestSchema, glb);

    const arcgis = sceneLayer['arcgis'] as Json;
    const georeference = glb['georeference'] as Json;
    const levels = glb['levels'] as Json[];
    const files = glb['files'] as Json[];
    refuses(shared.modelVersionManifestSchema, {
      ...sceneLayer,
      arcgis: { ...arcgis, token: 'x' },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      georeference: { ...georeference, pitch: 1 },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      georeference: { ...georeference, anchor: { ...(georeference['anchor'] as Json), x: 1 } },
    });
    refuses(shared.modelVersionManifestSchema, { ...glb, levels: [{ ...levels[0], height: 3 }] });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      files: [{ ...files[0], url: 'https://x.example' }],
    });

    // A scene layer names its host and the project's credential by reference.
    refuses(shared.modelVersionManifestSchema, { delivery: 'arcgis_scene_layer' });
    accepts(shared.modelVersionManifestSchema, { delivery: 'none' });
    refuses(shared.modelVersionManifestSchema, {
      ...sceneLayer,
      arcgis: { ...arcgis, itemId: 'ABC' },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...sceneLayer,
      arcgis: { ...arcgis, credentialRef: 'Has Space' },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...sceneLayer,
      arcgis: { ...arcgis, host: 'cloud' },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...sceneLayer,
      arcgis: { ...arcgis, serviceUrl: 'http://services.example/SceneServer' },
    });
    refuses(shared.modelVersionManifestSchema, { ...glb, delivery: 'blob_3dtiles' });
    refuses(shared.modelVersionManifestSchema, { ...glb, note: 'x'.repeat(501) });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      georeference: { ...georeference, headingDeg: 360 },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      georeference: { ...georeference, scale: 0 },
    });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      files: [{ ...files[0], role: 'original' }],
    });
    refuses(shared.modelVersionManifestSchema, { ...glb, files: [{ ...files[0], sha256: 'ABC' }] });
    refuses(shared.modelVersionManifestSchema, { ...glb, files: [{ ...files[0], sizeBytes: 0 }] });
    refuses(shared.modelVersionManifestSchema, {
      ...glb,
      files: Array.from({ length: 201 }, (_, i) => ({ ...files[0], relativePath: `f${i}.glb` })),
    });
  });

  it('modelRelativePathSchema refuses a path that could leave the version', () => {
    for (const path of ['shell.glb', 'levels/L02.glb', 'a/b/c_d-e.glb']) {
      accepts(shared.modelRelativePathSchema, path);
    }
    for (const path of [
      '',
      '../x.glb',
      'a/../b.glb',
      '/a.glb',
      'a//b.glb',
      'a/./b.glb',
      'a\\b.glb',
      'a b.glb',
      'a/',
      'x'.repeat(301),
    ]) {
      refuses(shared.modelRelativePathSchema, path);
    }
    accepts(shared.modelContentParamsSchema, { versionId: ID, path: 'levels/L02.glb' });
    refuses(shared.modelContentParamsSchema, { versionId: ID, path: '../secret' });
  });

  it('accepts the complete and publish examples and refuses an unknown key', () => {
    const complete = example(
      'POST /v1/admin/projects/{projectId}/models/{modelId}/versions/{versionId}/files/{fileId}/complete request',
    );
    strictCase(shared.modelFileCompleteSchema, complete);
    refuses(shared.modelFileCompleteSchema, { blockCount: 0 });
    refuses(shared.modelFileCompleteSchema, { blockCount: 50001 });
    accepts(shared.modelFileCompleteSchema, { blockCount: 50000 });

    const publish = example(
      'POST /v1/admin/projects/{projectId}/models/{modelId}/versions/{versionId}/publish request',
    );
    strictCase(shared.modelVersionPublishSchema, publish);
    accepts(shared.modelVersionPublishSchema, { expectedCurrentVersionId: ID });
    refuses(shared.modelVersionPublishSchema, { buildingName: 'Building A' });
    refuses(shared.modelVersionPublishSchema, { expectedCurrentVersionId: 'x' });
  });

  it('reject reasons are one fixed list per kind (Q373)', () => {
    expect([...shared.FLOOR_PLAN_REJECT_REASONS]).toEqual([
      'too_large',
      'not_pdf',
      'page_missing',
      'fetch_failed',
    ]);
    // The list of 05 section 8.6.
    const row = architecture.split('\n').find((line) => line.includes('A fixed code (`too_large`'));
    const inPlan = [...(row ?? '').matchAll(/`([a-z_]+)`/g)]
      .map((m) => m[1])
      .filter((c) => c !== 'reject_reason');
    expect(inPlan).toEqual([...shared.FLOOR_PLAN_REJECT_REASONS]);
    expect([...shared.MODEL_REJECT_REASONS]).toEqual([
      'bad_glb_header',
      'too_large',
      'hash_mismatch',
    ]);
    refuses(shared.floorPlanRejectReasonSchema, 'source_unavailable');
    refuses(shared.modelRejectReasonSchema, 'virus');
    const plan = (
      example('GET /v1/projects/{projectId}/levels/{levelId}/plans 200')['items'] as Json[]
    )[0] as Json;
    const adminPlan = { ...plan, state: 'rejected', sourceItemId: ID };
    for (const reason of shared.FLOOR_PLAN_REJECT_REASONS) {
      accepts(shared.adminFloorPlanSchema, { ...adminPlan, rejectReason: reason });
    }
    refuses(shared.adminFloorPlanSchema, { ...adminPlan, rejectReason: 'source_unavailable' });
    refuses(shared.adminFloorPlanSchema, { ...adminPlan, rejectReason: 'bad_glb_header' });
    for (const reason of shared.MODEL_REJECT_REASONS) {
      accepts(shared.modelFileSchema, { ...file, state: 'rejected', rejectReason: reason });
    }
    refuses(shared.modelFileSchema, { ...file, state: 'rejected', rejectReason: 'not_pdf' });
    refuses(shared.modelFileSchema, {
      ...file,
      state: 'rejected',
      rejectReason: 'a free sentence',
    });
  });

  it('admin model, version and file answers', () => {
    answerCase(shared.modelFileSchema, file);
    refuses(shared.modelFileSchema, { ...file, state: 'scanned' });
    answerCase(shared.adminModelVersionSchema, version);
    accepts(shared.adminModelVersionSchema, {
      ...version,
      status: 'ready',
      checkReport: { files: 1, warnings: [], levels: [{ name: 'GF' }] },
    });
    refuses(shared.adminModelVersionSchema, { ...version, status: 'approved' });
    answerCase(shared.modelVersionPublishedSchema, {
      ...version,
      status: 'published',
      publishedAt: AT,
      applied: {
        levels: { created: 2, changed: 0, retired: 0, restored: 0 },
        elementLinksRetired: 0,
      },
    });
    answerCase(shared.upsertCountsSchema, { created: 1 });
    const model = {
      id: ID2,
      name: 'A model',
      kind: 'building',
      buildingId: null,
      currentVersionId: null,
      sourceItemId: null,
      newerSourceVersion: { id: ID, versionNo: 13, sourceCreatedAt: AT },
      retiredAt: null,
      versions: [version],
    };
    answerCase(shared.adminModelSchema, model);
    answerCase(shared.adminModelListSchema, { items: [model] });
    refuses(shared.adminModelSchema, { ...model, versions: undefined });
  });

  it('element links and their query', () => {
    const link = {
      elementKey: 'a1b2-c3',
      keyKind: 'revit_unique_id',
      category: 'Walls',
      zoneId: ID,
    };
    answerCase(shared.elementLinkSchema, link);
    answerCase(shared.elementLinkListSchema, { items: [link] });
    refuses(shared.elementLinkSchema, { ...link, keyKind: 'guid' });
    strictCase(shared.elementLinksQuerySchema, { keys: 'a,b,c' });
    refuses(shared.elementLinksQuerySchema, {});
    refuses(shared.elementLinksQuerySchema, { keys: 'a,,b' });
    refuses(shared.elementLinksQuerySchema, { keys: 'a,a' });
    const many = (n: number): string => Array.from({ length: n }, (_, i) => `k${i}`).join(',');
    accepts(shared.elementLinksQuerySchema, { keys: many(50) });
    refuses(shared.elementLinksQuerySchema, { keys: many(51) });
    expect(shared.parseElementKeys('a,b')).toEqual(['a', 'b']);
    expect(shared.parseElementKeys('')).toBeNull();
  });

  it('accepts the assign plan example and refuses an unknown key', () => {
    const body = example('POST /v1/admin/projects/{projectId}/plans request');
    strictCase(shared.floorPlanAssignSchema, body);
    expect(shared.floorPlanAssignSchema.parse(without(body, 'pageNo')).pageNo).toBe(1);
    refuses(shared.floorPlanAssignSchema, { ...body, pageNo: 0 });
    refuses(shared.floorPlanAssignSchema, { ...body, sortOrder: 100001 });
    refuses(shared.floorPlanAssignSchema, { ...body, title: 'x'.repeat(161) });
    strictCase(shared.floorPlanContentQuerySchema, { v: '3' });
    refuses(shared.floorPlanContentQuerySchema, { v: '0' });
  });

  it('accepts the source project examples', () => {
    const page = example('GET /v1/admin/bim-source/projects 200');
    answerCase(shared.bimSourceProjectPageSchema, page);
    const sourceProject = (page['items'] as Json[])[0] as Json;
    answerCase(shared.bimSourceProjectSchema, sourceProject);
    answerCase(shared.projectBimSourceSchema, {
      items: [sourceProject],
      lastSyncAt: null,
      lastSyncOk: null,
    });
    refuses(shared.bimSourceProjectSchema, { ...sourceProject, hubName: undefined });
    strictCase(shared.bimSourceProjectListQuerySchema, {
      limit: '10',
      linked: 'false',
      q: 'tower',
    });
    refuses(shared.bimSourceProjectListQuerySchema, { linked: 'yes' });

    const link = example('PUT /v1/admin/projects/{projectId}/bim-source request');
    strictCase(shared.bimSourceLinkSchema, link);
    expect(shared.bimSourceLinkSchema.parse({ sourceProjectId: ID }).linked).toBe(true);
    refuses(shared.bimSourceLinkSchema, { linked: false });
  });

  it('accepts the track example, and source items', () => {
    const track = example('PATCH /v1/admin/projects/{projectId}/bim-source/items/{itemId} request');
    strictCase(shared.bimSourceItemTrackSchema, track);
    expect(shared.bimSourceItemTrackSchema.parse({ tracked: false }).kind).toBe('building');
    refuses(shared.bimSourceItemTrackSchema, { modelName: 'A model' });
    const item = {
      id: ID,
      parentId: null,
      kind: 'file',
      name: 'A-Model.rvt',
      path: 'Project Files/A-Model.rvt',
      fileType: 'rvt',
      versionCount: 12,
      latestVersion: {
        id: ID2,
        versionNo: 12,
        sourceCreatedAt: AT,
        sizeBytes: 1,
        authoringVersion: '2025',
        hasDerivative: null,
      },
      tracked: true,
      modelId: null,
      lastSeenAt: AT,
      retiredAt: null,
    };
    answerCase(shared.bimSourceItemSchema, item);
    answerCase(shared.bimSourceItemPageSchema, { items: [item], nextCursor: null });
    refuses(shared.bimSourceItemSchema, { ...item, kind: 'link' });
    strictCase(shared.bimSourceItemListQuerySchema, { parentId: ID, tracked: 'true' });
    answerCase(shared.bimSourceRefreshSchema, { requestedAt: AT, lastWalkAt: null });
  });

  it('path parameters', () => {
    accepts(shared.projectModelFileBlockParamsSchema, {
      projectId: ID,
      modelId: ID,
      versionId: ID,
      fileId: ID,
      blockNo: '49999',
    });
    refuses(shared.projectModelFileBlockParamsSchema, {
      projectId: ID,
      modelId: ID,
      versionId: ID,
      fileId: ID,
      blockNo: '50000',
    });
    accepts(shared.projectLevelParamsSchema, { projectId: ID, levelId: ID });
    accepts(shared.projectPlanParamsSchema, { projectId: ID, planId: ID });
    refuses(shared.projectBimSourceItemParamsSchema, { projectId: ID, itemId: '1' });
    expect(
      shared.projectModelParamsSchema.parse({ projectId: ID.toUpperCase(), modelId: ID }),
    ).toEqual({
      projectId: ID,
      modelId: ID,
    });
  });
});

describe('daily facts: trips and manpower', () => {
  it('accepts the trips summary example', () => {
    const body = example('GET /v1/projects/{projectId}/trips/summary 200');
    answerCase(shared.tripsSummarySchema, body);
    answerCase(shared.tripsPeriodSchema, body['month'] as Json);
    // A period with no read day: null, never 0.
    accepts(shared.tripsPeriodSchema, { ...(body['day'] as Json), total: null });
    refuses(shared.tripsSummarySchema, { ...body, valueOrigin: 'estimated' });
    refuses(shared.tripsPeriodSchema, { ...(body['day'] as Json), total: 1.5 });
    refuses(shared.tripsPeriodSchema, { ...(body['day'] as Json), missingDays: ['14 Jan'] });
  });

  it('accepts the trips series and dimensions examples', () => {
    const series = example('GET /v1/projects/{projectId}/trips/series 200');
    answerCase(shared.factSeriesSchema, series);
    for (const point of series['points'] as Json[]) answerCase(shared.factSeriesPointSchema, point);
    refuses(shared.factSeriesSchema, { ...series, bucket: 'hour' });
    refuses(shared.factSeriesPointSchema, { ...(series['points'] as Json[])[0], state: 'guessed' });

    const dimensions = example('GET /v1/projects/{projectId}/trips/dimensions 200');
    answerCase(shared.factDimensionsSchema, dimensions);
    refuses(shared.factDimensionsSchema, { metrics: ['trips'] });
    // The allow-list of dimension keys holds every key of the example.
    for (const dimension of dimensions['dimensions'] as Json[]) {
      expect(shared.TRIP_DIMENSIONS).toContain(dimension['key']);
    }
  });

  it('accepts the manpower summary example', () => {
    const body = example('GET /v1/projects/{projectId}/manpower/summary 200');
    answerCase(shared.manpowerSummarySchema, body);
    // The source gave no total: the day's headcount is null, not a sum of the groups.
    accepts(shared.manpowerSummarySchema, { ...body, headcount: null });
    refuses(shared.manpowerSummarySchema, { ...body, headcount: 1.5 });
    refuses(shared.manpowerSummarySchema, { ...body, state: 'partial' });
    answerCase(shared.manpowerSplitSchema, (body['byCompany'] as Json[])[0] as Json);
  });

  it('queries: defaults, the allow-lists and the 400-day range', () => {
    expect(shared.tripsSummaryQuerySchema.parse({})).toEqual({ metric: 'trips' });
    strictCase(shared.tripsSummaryQuerySchema, { date: '2027-01-14', metric: 'trips' });
    refuses(shared.tripsSummaryQuerySchema, { date: '14-01-2027' });
    strictCase(shared.manpowerSummaryQuerySchema, { date: '2027-01-14' });

    const range = { from: '2027-01-01', to: '2027-01-31' };
    expect(shared.tripsSeriesQuerySchema.parse(range)).toEqual({
      ...range,
      bucket: 'day',
      metric: 'trips',
    });
    strictCase(shared.tripsSeriesQuerySchema, { ...range, bucket: 'week', groupBy: 'gate' });
    refuses(shared.tripsSeriesQuerySchema, { ...range, groupBy: 'plate' });
    refuses(shared.tripsSeriesQuerySchema, { ...range, groupBy: 'company' });
    refuses(shared.tripsSeriesQuerySchema, { from: '2027-01-02', to: '2027-01-01' });
    refuses(shared.tripsSeriesQuerySchema, { from: '2027-01-01' });
    accepts(shared.tripsSeriesQuerySchema, { from: '2026-01-01', to: '2027-02-05' });
    refuses(shared.tripsSeriesQuerySchema, { from: '2026-01-01', to: '2027-02-06' });

    expect(shared.manpowerSeriesQuerySchema.parse(range)).toEqual({
      ...range,
      bucket: 'day',
      measure: 'headcount',
    });
    strictCase(shared.manpowerSeriesQuerySchema, {
      ...range,
      measure: 'manHours',
      bucket: 'month',
      groupBy: 'trade',
    });
    refuses(shared.manpowerSeriesQuerySchema, { ...range, groupBy: 'worker' });
    refuses(shared.manpowerSeriesQuerySchema, { ...range, measure: 'productivity' });
    // headcount with a week bucket is the API's coded 422 (headcount_not_summable), not a field error here.
    accepts(shared.manpowerSeriesQuerySchema, { ...range, bucket: 'week' });
    refuses(shared.manpowerSeriesQuerySchema, { from: '2026-01-01', to: '2027-02-06' });
  });

  it('the contract lists of the daily facts', () => {
    expect([...shared.DAILY_FACT_MODULE_KEYS]).toEqual(['trips', 'manpower']);
    expect(shared.DAILY_FACT_DIMENSIONS).toEqual({
      trips: ['vehicleClass', 'direction', 'gate'],
      manpower: ['company', 'trade'],
    });
    expect([...shared.MANPOWER_GRAINS]).toEqual(['total', 'company', 'trade', 'company_trade']);
    refuses(shared.manpowerGrainSchema, 'person');
    expect([...shared.MANPOWER_MEASURES]).toEqual(['headcount', 'manHours']);
    expect([...shared.DAILY_FACT_LEDGER_STATES]).toEqual(['open', 'final']);
  });

  it('no daily-fact type can hold a person (ADR 0020 decision 10)', () => {
    const schemas = [
      shared.tripsSummarySchema,
      shared.tripsPeriodSchema,
      shared.dimensionSplitSchema,
      shared.factSeriesSchema,
      shared.factSeriesPointSchema,
      shared.factDimensionsSchema,
      shared.manpowerSummarySchema,
      shared.manpowerSplitSchema,
      shared.tripsSummaryQuerySchema,
      shared.tripsSeriesQuerySchema,
      shared.manpowerSummaryQuerySchema,
      shared.manpowerSeriesQuerySchema,
    ];
    const person =
      /name|employee|worker|person|staff|badge|plate|driver|card|photo|punch|template|finger|face|email|phone|userid|national/i;
    const names = new Set(schemas.flatMap(propertyNames));
    expect(names.size).toBeGreaterThan(20);
    // `sourceName` is the name of the source system, the one allowed match.
    expect([...names].filter((name) => person.test(name))).toEqual(['sourceName']);
    const dimensions: readonly string[] = [
      ...shared.TRIP_DIMENSIONS,
      ...shared.MANPOWER_DIMENSIONS,
    ];
    expect(dimensions.filter((name) => person.test(name))).toEqual([]);
    // A person field sent to an answer schema never comes out of the parse.
    const summary = example('GET /v1/projects/{projectId}/manpower/summary 200');
    const parsed = shared.manpowerSummarySchema.parse({
      ...summary,
      workers: [{ name: 'A Person', badge: '1' }],
      byTrade: [{ value: 'Carpenter', headcount: 64, workerIds: ['1'] }],
    });
    expect(JSON.stringify(parsed)).not.toMatch(/A Person|workerIds|badge/);
  });
});

describe('materials', () => {
  it('accepts the summary example, and names no person', () => {
    const body = example('GET /v1/projects/{projectId}/materials/summary 200');
    answerCase(shared.materialsSummarySchema, body);
    // Q371: a viewer route never shows a staff name. The example has none, and the schema drops one.
    expect(body).not.toHaveProperty('lastImportByName');
    expect(
      shared.materialsSummarySchema.parse({ ...body, lastImportByName: 'Admin User' }),
    ).not.toHaveProperty('lastImportByName');
    expect(
      propertyNames(shared.materialsSummarySchema).filter((n) => /by|user|person/i.test(n)),
    ).toEqual(['byStatus']);
    refuses(shared.materialsSummarySchema, {
      ...body,
      byStatus: [{ status: 'Delayed', statusTone: 'late', count: 1 }],
    });
  });

  it('accepts the materials table example', () => {
    const page = example('GET /v1/projects/{projectId}/materials 200');
    answerCase(shared.materialPageSchema, page);
    const material = (page['items'] as Json[])[0] as Json;
    answerCase(shared.materialSchema, material);
    expect(shared.materialSchema.parse(material).serialNo).toBe('001');
    refuses(shared.materialSchema, { ...material, statusTone: 'late' });
    refuses(shared.materialSchema, { ...material, orderDate: '02/11/2026' });
    const history = [
      {
        at: AT,
        change: 'changed',
        status: 'Delayed',
        sourceUpdatedAt: '2027-01-12',
        changedFields: { status: { before: 'On time', after: 'Delayed' } },
        importId: ID,
      },
      { at: AT, change: 'created', status: 'On time', sourceUpdatedAt: null, changedFields: null },
    ];
    answerCase(shared.materialDetailSchema, { ...material, history });
    answerCase(shared.materialHistoryItemSchema, history[0] as Json);
    refuses(shared.materialHistoryItemSchema, { ...history[0], change: 'deleted' });
    refuses(shared.materialDetailSchema, material);
    accepts(shared.projectMaterialParamsSchema, { projectId: ID, materialId: ID2 });
  });

  it('materials table query', () => {
    expect(shared.materialListQuerySchema.parse({})).toEqual({
      limit: 50,
      sort: 'requiredOnSiteDate',
    });
    strictCase(shared.materialListQuerySchema, {
      status: 'On time',
      q: 'facade',
      sort: '-serialNo',
    });
    refuses(shared.materialListQuerySchema, { sort: 'price' });
    refuses(shared.materialListQuerySchema, { status: 'x'.repeat(121) });
    // A status word is matched exactly as stored: it is not trimmed.
    expect(shared.materialListQuerySchema.parse({ status: ' On time' }).status).toBe(' On time');
  });

  it('accepts the dry run example and the import lists', () => {
    const body = example('POST /v1/admin/projects/{projectId}/materials/imports 200');
    answerCase(shared.materialImportSchema, body);
    const applied = {
      ...body,
      id: ID,
      status: 'applied',
      importedAt: AT,
      importedByName: 'Admin User',
    };
    answerCase(shared.materialImportPageSchema, { items: [applied], nextCursor: null });
    refuses(shared.materialImportSchema, { ...body, status: 'rejected' });
    refuses(shared.materialImportSchema, { ...body, counts: { rows: 6 } });
    answerCase(shared.importCountsSchema, body['counts'] as Json);
    expect(shared.materialImportQuerySchema.parse({})).toEqual({
      dryRun: 'false',
      confirmRetire: 'false',
    });
    strictCase(shared.materialImportQuerySchema, { dryRun: 'true', confirmRetire: 'true' });
    refuses(shared.materialImportQuerySchema, { dryRun: '1' });
    strictCase(shared.materialImportListQuerySchema, { limit: '10' });
  });

  it('accepts the rejected file example', () => {
    const body = example('POST /v1/admin/projects/{projectId}/materials/imports 422');
    answerCase(shared.materialsFileRejectedProblemSchema, body);
    const rowErrors = body['rowErrors'] as Json[];
    answerCase(shared.materialRowErrorSchema, rowErrors[0] as Json);
    refuses(shared.materialRowErrorSchema, { ...rowErrors[0], code: 'bad_cell' });
    refuses(shared.materialsFileRejectedProblemSchema, { ...body, code: 'data_busy' });
    refuses(shared.materialsFileRejectedProblemSchema, {
      ...body,
      rowErrors: Array.from({ length: 201 }, () => rowErrors[0]),
    });
    const post = openapi.paths['/v1/admin/projects/{projectId}/materials/imports']?.['post'];
    const rowErrorsInYaml = findKey(post, 'rowErrors') as { items: { properties: { code: Json } } };
    expect([...shared.MATERIAL_ROW_ERROR_CODES]).toEqual(
      rowErrorsInYaml.items.properties.code['enum'],
    );
    const counts = { rows: 10, created: 0, changed: 0, retired: 6, restored: 0, unchanged: 4 };
    answerCase(shared.materialsRetireConfirmationProblemSchema, {
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      detail: 'Confirmation needed.',
      code: 'materials_retire_confirmation_required',
      counts,
    });
  });

  it('accepts the column map example and refuses a field that is not in the map', () => {
    const body = example('GET /v1/admin/materials/column-map 200');
    strictCase(shared.materialsColumnMapSchema, body);
    const columns = body['columns'] as Json;
    refuses(shared.materialsColumnMapSchema, {
      ...body,
      columns: { ...columns, unitPrice: 'Price' },
    });
    refuses(shared.materialsColumnMapSchema, {
      ...body,
      columns: { ...columns, requestedBy: 'Requested by' },
    });
    refuses(shared.materialsColumnMapSchema, { ...body, columns: without(columns, 'status') });
    refuses(shared.materialsColumnMapSchema, {
      ...body,
      columns: { ...columns, remarks: 'x'.repeat(121) },
    });
    refuses(shared.materialsColumnMapSchema, {
      ...body,
      ignoredColumns: Array.from({ length: 51 }, (_, i) => `c${i}`),
    });
    expect(shared.materialsColumnMapQuerySchema.parse({})).toEqual({
      sourceSystem: 'materials_sheet',
    });
    strictCase(shared.materialsColumnMapQuerySchema, { sourceSystem: 'materials_sheet' });
    expect(shared.materialsTemplateQuerySchema.parse({})).toEqual({ format: 'xlsx' });
    strictCase(shared.materialsTemplateQuerySchema, { format: 'csv' });
    refuses(shared.materialsTemplateQuerySchema, { format: 'pdf' });
  });

  it('status labels: an admin picks a tone, never `unknown`', () => {
    const label = {
      sourceSystem: 'materials_sheet',
      status: 'On time',
      statusTone: 'positive',
      sortOrder: 1,
    };
    answerCase(shared.materialStatusLabelSchema, { ...label, inUse: 3 });
    answerCase(shared.materialStatusLabelListSchema, {
      items: [
        { sourceSystem: 'materials_sheet', status: 'Delayed', statusTone: 'unknown', inUse: 1 },
      ],
    });
    strictCase(shared.materialStatusLabelsPutSchema, { items: [label] });
    refuses(shared.materialStatusLabelsPutSchema, { items: [{ ...label, inUse: 3 }] });
    refuses(shared.materialStatusLabelsPutSchema, { items: [{ ...label, statusTone: 'unknown' }] });
    refuses(shared.materialStatusLabelsPutSchema, { items: [] });
    refuses(shared.materialStatusLabelsPutSchema, {
      items: Array.from({ length: 101 }, () => label),
    });
    refuses(shared.materialStatusLabelsPutSchema, { items: [{ ...label, sortOrder: 1001 }] });
  });
});

describe('media: cameras and stream tickets', () => {
  it('accepts the cameras example', () => {
    const body = example('GET /v1/projects/{projectId}/cameras 200');
    answerCase(shared.cameraListSchema, body);
    const camera = (body['items'] as Json[])[0] as Json;
    answerCase(shared.cameraSchema, camera);
    answerCase(shared.cameraLimitsSchema, body['limits'] as Json);
    accepts(shared.cameraSchema, {
      ...camera,
      status: null,
      statusDisplay: 'unknown',
      latitude: null,
      longitude: null,
    });
    refuses(shared.cameraSchema, { ...camera, canPlayback: undefined });
    const adminCamera = {
      ...camera,
      enabled: false,
      displayOrder: 0,
      firstSeenAt: AT,
      retiredAt: null,
      openSessions: 0,
    };
    answerCase(shared.adminCameraSchema, adminCamera);
    answerCase(shared.adminCameraListSchema, { items: [adminCamera] });
    refuses(shared.adminCameraSchema, camera);
    strictCase(shared.cameraListQuerySchema, { levelId: ID, zoneId: ID2 });
  });

  it('no public camera answer can carry an address, a path or a picture', () => {
    const secret =
      /address|host|url|rtsp|channel|recorder|streamRef|gatewayPath|path|snapshot|image|password|ip$/i;
    for (const schema of [shared.cameraListSchema, shared.adminCameraListSchema]) {
      expect(propertyNames(schema).filter((name) => secret.test(name))).toEqual([]);
    }
    const body = example('GET /v1/projects/{projectId}/cameras 200');
    const camera = (body['items'] as Json[])[0] as Json;
    const leaky = { ...camera, streamRef: { recorder: 'r1', channel: 2 }, gatewayPath: 'k3v9' };
    expect(shared.cameraSchema.parse(leaky)).not.toHaveProperty('streamRef');
    expect(shared.cameraSchema.parse(leaky)).not.toHaveProperty('gatewayPath');
  });

  it('accepts the stream ticket examples and refuses an unknown key', () => {
    const request = example(
      'POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets request',
    );
    strictCase(shared.streamTicketRequestSchema, request);
    accepts(shared.streamTicketRequestSchema, { mode: 'live', renewsSessionId: ID });
    accepts(shared.streamTicketRequestSchema, {
      mode: 'playback',
      from: '2027-01-14T08:00:00Z',
      to: '2027-01-14T08:30:00+04:00',
    });
    refuses(shared.streamTicketRequestSchema, {});
    refuses(shared.streamTicketRequestSchema, { mode: 'record' });
    refuses(shared.streamTicketRequestSchema, { mode: 'live', from: '2027-01-14T08:00:00Z' });
    refuses(shared.streamTicketRequestSchema, { mode: 'live', to: '2027-01-14T08:00:00Z' });

    const ticket = example('POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets 201');
    answerCase(shared.streamTicketSchema, ticket);
    refuses(shared.streamTicketSchema, { ...ticket, protocol: 'rtsp' });
    refuses(shared.streamTicketSchema, { ...ticket, ticket: '' });
    accepts(shared.projectStreamSessionParamsSchema, {
      projectId: ID,
      cameraId: ID,
      sessionId: ID2,
    });
  });

  it('accepts the admin camera change example and refuses an unknown key', () => {
    const body = example('PATCH /v1/admin/projects/{projectId}/cameras/{cameraId} request');
    strictCase(shared.adminCameraPatchSchema, body);
    refuses(shared.adminCameraPatchSchema, {});
    // Name and status belong to the source.
    refuses(shared.adminCameraPatchSchema, { name: 'Gate camera' });
    refuses(shared.adminCameraPatchSchema, { enabled: true, status: 'online' });
    accepts(shared.adminCameraPatchSchema, { latitude: null, longitude: null });
    refuses(shared.adminCameraPatchSchema, { latitude: 25.0452 });
    refuses(shared.adminCameraPatchSchema, { latitude: 25.0452, longitude: null });
    refuses(shared.adminCameraPatchSchema, { headingDeg: 360 });
    refuses(shared.adminCameraPatchSchema, { displayOrder: 100001 });
    accepts(shared.adminCameraPatchSchema, { enabled: false });
  });

  it('the internal gateway routes', () => {
    accepts(shared.mediaAuthorizeRequestSchema, {
      path: 'c/k3v9x2q7p1',
      action: 'read',
      ticket: 'x',
      clientIp: '10.0.0.4',
    });
    refuses(shared.mediaAuthorizeRequestSchema, {
      path: 'c/k3v9x2q7p1',
      action: 'publish',
      ticket: 'x',
    });
    answerCase(shared.mediaAuthorizeAllowSchema, { allow: true, allowUntil: AT });
    refuses(shared.mediaAuthorizeAllowSchema, { allow: false, allowUntil: AT });
    answerCase(shared.mediaPathListSchema, {
      generatedAt: AT,
      items: [{ gatewayPath: 'k3v9x2q7p1', streamRef: { recorderRef: 'r1', channel: 2 } }],
    });
    expect([...shared.STREAM_MODES]).toEqual(['live', 'playback']);
    expect([...shared.STREAM_END_REASONS]).toEqual([
      'expired',
      'stopped',
      'replaced',
      'revoked',
      'never_started',
    ]);
  });
});

describe('coverage of the YAML', () => {
  it('accepts the Not Found example of the shared responses', () => {
    const notFound = openapi.components.responses['NotFound'] as {
      content: Record<string, { example: Json }>;
    };
    accepts(shared.problemDetailsSchema, notFound.content['application/problem+json']?.example);
  });

  // Runs last: the cases above mark the examples they read.
  it('has a case for every example of the YAML', () => {
    expect(examples.size).toBeGreaterThan(25);
    expect([...examples.keys()].filter((id) => !used.has(id))).toEqual([]);
  });
});
