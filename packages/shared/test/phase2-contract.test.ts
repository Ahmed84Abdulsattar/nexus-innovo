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

/** Every example of the YAML's paths, by an id such as `GET /v1/x 200` or `POST /v1/x 200#name`. */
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

function example(id: string): Json {
  const value = examples.get(id);
  if (value === undefined) throw new Error(`No example in the YAML for: ${id}`);
  return structuredClone(value) as Json;
}

/** The inline schema of one parameter of an operation. */
function parameter(path: string, method: string, name: string): Json {
  const parameters = (openapi.paths[path]?.[method]?.['parameters'] ?? []) as Json[];
  const found = parameters.find((p) => p['name'] === name);
  if (found === undefined) throw new Error(`No parameter ${name} on ${method} ${path}`);
  return found['schema'] as Json;
}

/** The JSON body schema of an operation. */
function bodySchema(path: string, method: string): Json {
  const body = openapi.paths[path]?.[method]?.['requestBody'] as
    { content: Record<string, { schema: Json }> } | undefined;
  const schema = body?.content['application/json']?.schema;
  if (schema === undefined) throw new Error(`No JSON body on ${method} ${path}`);
  return schema;
}

const at = (node: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((value, key) => (value as Json)[key], node);
const component = (name: string, ...path: string[]): unknown =>
  at(openapi.components.schemas[name], ...path);

const enumOf = (schemaName: string, ...path: string[]): unknown => {
  let node: unknown = openapi.components.schemas[schemaName];
  for (const key of path) node = (node as Json)[key];
  return (node as Json)['enum'];
};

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

/**
 * The YAML describes only what phase 2 adds to the health answer: `jobs[].lastRun.details`. The whole answer is
 * `integrationHealthSchema`; its run details are `integrationRunDetailsSchema` (P2-50b).
 */
const healthNotShownExampleSchema = z.object({
  jobs: z.array(
    z.object({
      job: shared.syncRunJobSchema,
      lastRun: z.union([z.object({ details: shared.integrationRunDetailsSchema }), z.null()]),
      notShownRun: shared.jobHealthSchema.shape.notShownRun,
    }),
  ),
  budget: shared.integrationHealthSchema.shape.budget,
});

const ID = '0193a7c2-0000-7000-8000-0000000000a1';
const ID2 = '0193a7c2-0000-7000-8000-0000000000a2';
/** An import id of the old upload design: no answer may carry one. Its own value, so a leak is easy to tell. */
const IMPORT_ID = '0193a7c2-0000-7000-8000-0000000000c9';
const AT = '2027-01-14T10:02:11Z';
/**
 * The model access answer that openapi-phase2.yaml keeps as a schema marked "not built (ADR 0026)". The YAML has
 * no example of it any more, so the cases that still guard its shape use this.
 */
const SCENE_LAYER_ACCESS = {
  delivery: 'arcgis_scene_layer',
  versionId: '0193a7c2-0000-7000-8000-0000000000e7',
  serviceUrl: 'https://services.arcgis.com/EXAMPLE/arcgis/rest/services/EXAMPLE_B01/SceneServer',
  token: 'EXAMPLE-NOT-A-REAL-TOKEN',
  expiresAt: '2027-01-14T10:33:00Z',
};
/** A georeference as the worker reads it from a model. Made up. */
const GEOREFERENCE = {
  anchor: { latitude: 25.0452, longitude: 55.2621, heightM: 4.2 },
  headingDeg: 12.5,
  scale: 1,
};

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
    // ADR 0026: the codes of the removed admin routes went with them.
    for (const code of [
      'model_manifest_invalid',
      'zone_boundary_invalid',
      'materials_file_rejected',
    ]) {
      refuses(shared.problemCodeSchema, code);
    }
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
    // ADR 0026: the actions of the admin changes to project data went with their routes.
    for (const action of ['bim.version_published', 'spatial.zone_created', 'materials.imported']) {
      refuses(shared.auditActionSchema, action);
    }
    expect([...shared.PHASE2_AUDIT_ACTIONS].sort()).toEqual([...xAudit].sort());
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
      [shared.ELEMENT_KEY_KINDS, enumOf('ElementLink', 'properties', 'keyKind')],
      [shared.FACT_BUCKETS, enumOf('FactSeries', 'properties', 'bucket')],
      [
        shared.FACT_POINT_STATES,
        enumOf('FactSeries', 'properties', 'points', 'items', 'properties', 'state'),
      ],
      [shared.FACT_DAY_STATES, enumOf('ManpowerSummary', 'properties', 'state')],
      [shared.STATUS_TONES, enumOf('StatusTone')],
      [shared.MATERIAL_CHANGES, enumOf('MaterialHistoryItem', 'properties', 'change')],
      [shared.STREAM_PROTOCOLS, enumOf('StreamTicket', 'properties', 'protocol')],
    ];
    for (const [ours, theirs] of pairs) expect([...ours]).toEqual(theirs);

    // P2-48 and ADR 0026. A value that can be null lists null last in the YAML.
    const nullable: [readonly string[], unknown][] = [
      [shared.ELEVATION_SOURCES, enumOf('Level', 'properties', 'elevationSource')],
      [shared.LEVEL_SLICE_MISSING_REASONS, enumOf('Level', 'properties', 'sliceMissing')],
      [shared.FOOTPRINT_SOURCES, enumOf('BuildingShape', 'properties', 'footprintSource')],
      [shared.FOOTPRINT_KINDS, enumOf('BuildingShape', 'properties', 'footprintKind')],
      [
        shared.FOOTPRINT_MISSING_REASONS,
        enumOf('BuildingShape', 'properties', 'footprintMissingReason'),
      ],
    ];
    for (const [ours, theirs] of nullable) expect([...ours, null]).toEqual(theirs);
    const plain: [readonly string[], unknown][] = [
      [shared.BUILDING_SHAPE_DISPLAYS, enumOf('BuildingShape', 'properties', 'display')],
      [shared.BUILDING_SHAPE_MISSING, enumOf('BuildingShape', 'properties', 'missing', 'items')],
      [shared.SYNC_NOT_SHOWN_KINDS, enumOf('SyncNotShownItem', 'properties', 'kind')],
      [shared.SYNC_NOT_SHOWN_REASONS, enumOf('SyncNotShownItem', 'properties', 'reason')],
    ];
    for (const [ours, theirs] of plain) expect([...ours]).toEqual(theirs);
    // The access answers of the YAML are the three delivery kinds that have a 3D part.
    const accessRefs = at(
      openapi.paths['/v1/projects/{projectId}/models/{modelId}/access']?.['post'],
      'responses',
      '200',
      'content',
      'application/json',
      'schema',
      'oneOf',
    ) as { $ref: string }[];
    const accessKinds = accessRefs.map((ref) =>
      at(
        openapi.components.schemas[ref.$ref.split('/').pop() as string],
        'properties',
        'delivery',
        'const',
      ),
    );
    expect(accessKinds).toEqual([...shared.MODEL_DELIVERIES]);
    // A version becomes current only when its viewable is ready: no kind and no code for "no 3D".
    refuses(shared.modelDeliverySchema, 'none');
    refuses(shared.problemCodeSchema, 'model_has_no_3d');
    // ADR 0026: the uploaded GLB delivery is gone, here and in the YAML.
    expect(shared.MODEL_DELIVERIES).not.toContain('blob_glb');
    refuses(shared.modelDeliverySchema, 'blob_glb');
    expect(openapi.components.schemas).not.toHaveProperty('ModelAccessBlob');
    expect(openapi.components.schemas).not.toHaveProperty('ModelPart');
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
    // The source list (P2-50c, Q691): the health jobs of each source and its newest run, with the stored status.
    const source = {
      sourceSystem: 'datoms',
      sourceName: 'A source',
      enabled: true,
      jobs: ['live_poll'],
      lastRun: null,
    };
    answerCase(shared.integrationSourceSchema, source);
    answerCase(shared.integrationSourceListSchema, {
      items: [{ ...source, lastRun: { job: 'live_poll', status: 'partial', startedAt: AT } }],
    });
    refuses(shared.integrationSourceSchema, { sourceSystem: 'datoms', sourceName: 'A source' });
    refuses(shared.integrationSourceSchema, without(source, 'jobs'));
    refuses(shared.integrationSourceSchema, { ...source, lastRunOk: true, lastRun: undefined });
    refuses(shared.integrationSourceSchema, {
      ...source,
      lastRun: { job: 'live_poll', status: 'good', startedAt: AT },
    });
  });

  it('integration health: what a sync could not show, and why (ADR 0026)', () => {
    const body = example('GET /v1/admin/integrations/health 200');
    answerCase(healthNotShownExampleSchema, body);
    const details = at((body['jobs'] as Json[])[0], 'lastRun', 'details') as Json;
    answerCase(shared.syncNotShownDetailsSchema, details);
    // The run details of the health answer itself (P2-50b) type the same members and keep the job's own.
    accepts(shared.integrationRunDetailsSchema, details);
    expect(
      shared.integrationRunDetailsSchema.parse({ ...details, job: 'bim_source_sync' }),
    ).toHaveProperty('job');
    refuses(shared.integrationRunDetailsSchema, { ...details, notShownCount: -1 });
    const item = (details['notShown'] as Json[])[1] as Json;
    answerCase(shared.syncNotShownItemSchema, item);
    expect(item['kind']).toBe('building_shape');
    refuses(shared.syncNotShownItemSchema, { ...item, reason: 'because' });
    refuses(shared.syncNotShownItemSchema, { ...item, kind: 'camera' });
    refuses(shared.syncNotShownItemSchema, without(item, 'projectId'));
    refuses(shared.syncNotShownItemSchema, without(item, 'name'));
    accepts(shared.syncNotShownItemSchema, { ...item, projectId: null, name: null });
    refuses(shared.syncNotShownItemSchema, { ...item, name: 'x'.repeat(301) });
    // The list is cut at the limit; the count says how many there are.
    const full = Array.from({ length: shared.SYNC_NOT_SHOWN_MAX }, () => item);
    accepts(shared.syncNotShownDetailsSchema, {
      notShown: full,
      notShownCount: 250,
      notShownTruncated: true,
    });
    refuses(shared.syncNotShownDetailsSchema, { notShown: [...full, item] });
    refuses(shared.syncNotShownDetailsSchema, { notShownCount: -1 });
    refuses(shared.syncNotShownDetailsSchema, { notShownTruncated: 'yes' });
    // A job of phase 1, or one that never ran, has none of it.
    accepts(healthNotShownExampleSchema, {
      jobs: [{ job: 'live_poll', lastRun: null, notShownRun: null }],
      budget: null,
    });
    accepts(shared.integrationRunDetailsSchema, { job: 'live_poll', warnings: [] });
    const health = at(
      openapi.paths['/v1/admin/integrations/health']?.['get'],
      'responses',
      '200',
      'content',
      'application/json',
      'schema',
      'properties',
      'jobs',
      'items',
      'properties',
      'lastRun',
      'properties',
      'details',
      'properties',
    ) as Json;
    expect(Object.keys(health).sort()).toEqual(
      Object.keys(shared.syncNotShownDetailsSchema.shape).sort(),
    );
    expect(at(health, 'notShown', 'maxItems')).toBe(shared.SYNC_NOT_SHOWN_MAX);
    expect(component('SyncNotShownItem', 'properties', 'name', 'maxLength')).toBe(
      shared.SYNC_NOT_SHOWN_NAME_MAX,
    );
    // Every member but the optional `count` of a counted line (P2-INTEG-W) and the optional `sourceState` of a
    // failed conversion (P2-OSS) is required.
    expect(component('SyncNotShownItem', 'required')).toEqual(
      Object.keys(shared.syncNotShownItemSchema.shape).filter(
        (key) => key !== 'count' && key !== 'sourceState',
      ),
    );
    expect(Object.keys(component('SyncNotShownItem', 'properties') as Json)).toEqual(
      Object.keys(shared.syncNotShownItemSchema.shape),
    );
    accepts(shared.syncNotShownItemSchema, { ...item, projectId: null, name: null, count: 250 });
    refuses(shared.syncNotShownItemSchema, { ...item, count: 0 });
    refuses(shared.syncNotShownItemSchema, { ...item, count: 1.5 });
  });

  it('client configuration: the phase 1 answer plus the building shape settings (P2-48)', () => {
    const body = example('GET /v1/config 200');
    // One schema of the answer (P2-48a): the phase 1 fields and the addition.
    answerCase(shared.configResponseSchema, body);
    expect(shared).not.toHaveProperty('clientConfigSchema');
    const arcgis = body['arcgis'] as Json;
    const shapes = arcgis['buildingShapes'] as Json;
    answerCase(shared.buildingShapesConfigSchema, shapes);
    refuses(shared.configResponseSchema, { ...body, arcgis: without(arcgis, 'buildingShapes') });
    refuses(shared.buildingShapesConfigSchema, without(shapes, 'portfolioMinScale'));
    refuses(shared.buildingShapesConfigSchema, { ...shapes, portfolioMinScale: 499 });
    refuses(shared.buildingShapesConfigSchema, { ...shapes, portfolioMinScale: 1_000_001 });
    refuses(shared.buildingShapesConfigSchema, { ...shapes, portfolioMinScale: 10000.5 });
    refuses(shared.buildingShapesConfigSchema, { ...shapes, portfolioMaxProjects: 0 });
    refuses(shared.buildingShapesConfigSchema, { ...shapes, portfolioMaxProjects: 21 });
    const yaml = (name: string, key: string): unknown =>
      component('BuildingShapesConfig', 'properties', name, key);
    expect(yaml('portfolioMinScale', 'minimum')).toBe(shared.BUILDING_SHAPES_MIN_SCALE_MIN);
    expect(yaml('portfolioMinScale', 'maximum')).toBe(shared.BUILDING_SHAPES_MIN_SCALE_MAX);
    expect(yaml('portfolioMaxProjects', 'minimum')).toBe(shared.BUILDING_SHAPES_MAX_PROJECTS_MIN);
    expect(yaml('portfolioMaxProjects', 'maximum')).toBe(shared.BUILDING_SHAPES_MAX_PROJECTS_MAX);
    // Every required key of the YAML is a required key here, at each depth.
    expect(component('ClientConfig', 'required')).toEqual(
      Object.keys(shared.configResponseSchema.shape),
    );
    expect(component('ClientConfig', 'properties', 'arcgis', 'required')).toEqual(
      Object.keys(shared.configResponseSchema.shape.arcgis.shape),
    );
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

  it('building shapes: the four sample buildings, and what a shape and a level must carry (P2-48)', () => {
    const items = example('GET /v1/projects/{projectId}/buildings 200')['items'] as Json[];
    expect(items.map((b) => (b['shape'] as Json)['display'])).toEqual([
      'slices',
      'block',
      'slices',
      'none',
    ]);
    for (const building of items) {
      answerCase(shared.buildingSchema, building);
      answerCase(shared.buildingShapeSchema, building['shape'] as Json);
      for (const level of building['levels'] as Json[]) answerCase(shared.levelSchema, level);
    }
    const building = items[0] as Json;
    const shape = building['shape'] as Json;
    const level = (building['levels'] as Json[])[0] as Json;
    const slice = level['slice'] as Json;
    answerCase(shared.levelSliceSchema, slice);

    // Every key the YAML requires is required here, and no other.
    expect([...(component('BuildingShape', 'required') as string[])].sort()).toEqual(
      Object.keys(shared.buildingShapeSchema.shape).sort(),
    );
    for (const key of component('BuildingShape', 'required') as string[]) {
      refuses(shared.buildingShapeSchema, without(shape, key));
    }
    for (const key of component('Level', 'required') as string[]) {
      refuses(shared.levelSchema, without(level, key));
    }
    accepts(shared.levelSchema, without(level, 'arcgisLevelValue'));
    for (const key of component('LevelSlice', 'required') as string[]) {
      refuses(shared.levelSliceSchema, without(slice, key));
    }
    expect(component('Building', 'required')).toEqual(['id', 'name', 'levels', 'shape']);
    refuses(shared.buildingSchema, without(building, 'shape'));
    refuses(shared.buildingSchema, without(building, 'levels'));

    // Nobody draws an outline or types an elevation (ADR 0026).
    refuses(shared.buildingShapeSchema, { ...shape, footprintSource: 'drawn' });
    refuses(shared.levelSchema, { ...level, elevationSource: 'admin' });
    accepts(shared.levelSchema, { ...level, elevationSource: 'legacy' });
    refuses(shared.buildingShapeSchema, { ...shape, footprintKind: 'drawn' });
    accepts(shared.buildingShapeSchema, { ...shape, footprintKind: 'bounding_box' });
    refuses(shared.buildingShapeSchema, { ...shape, display: 'tower' });
    refuses(shared.buildingShapeSchema, { ...shape, missing: ['base'] });
    refuses(shared.buildingShapeSchema, { ...shape, footprintMissingReason: 'unknown' });
    refuses(shared.levelSchema, { ...level, sliceMissing: 'guess' });
    refuses(shared.buildingShapeSchema, { ...shape, sourceVersionId: 'v7' });
    refuses(shared.buildingShapeSchema, { ...shape, updatedAt: 'yesterday' });

    // Metres have 2 decimals and stay inside the limits of the YAML.
    refuses(shared.buildingShapeSchema, { ...shape, heightM: 10.805 });
    refuses(shared.buildingShapeSchema, { ...shape, heightM: 0 });
    refuses(shared.buildingShapeSchema, { ...shape, heightM: 1000.01 });
    accepts(shared.buildingShapeSchema, { ...shape, heightM: 1000 });
    refuses(shared.buildingShapeSchema, { ...shape, groundLevelElevationM: -0.01 });
    refuses(shared.buildingShapeSchema, { ...shape, drawOffsetM: null });
    refuses(shared.buildingShapeSchema, { ...shape, drawOffsetM: 10_000.01 });
    accepts(shared.buildingShapeSchema, { ...shape, drawOffsetM: -104.5 });
    refuses(shared.buildingShapeSchema, { ...shape, baseElevationM: -1000.01 });
    refuses(shared.levelSchema, { ...level, heightM: 0 });
    refuses(shared.levelSchema, { ...level, heightM: 100.01 });
    refuses(shared.levelSchema, { ...level, elevationM: 3.605 });
    accepts(shared.levelSchema, { ...level, heightM: 0.3, elevationM: 0.1 });
    refuses(shared.levelSliceSchema, { bottomM: 0, topM: 3.605 });
    // The last floor can close at the ground level plus the building's height.
    expect(shared.SLICE_TOP_M_MAX).toBe(shared.ELEVATION_M_MAX + shared.BUILDING_HEIGHT_M_MAX);
    refuses(shared.levelSliceSchema, { bottomM: 0, topM: 101_000.01 });
    accepts(shared.levelSliceSchema, { bottomM: -100_000, topM: 101_000 });
    // 2 decimals, checked in a decimal-safe way: these are valid and are not whole multiples in binary.
    for (const value of [4.35, 0.07, 1.15, 104.5, 111.7, 8.2, 0.3]) {
      accepts(shared.levelSliceSchema, { bottomM: 0, topM: value });
    }
    // A value is listed once (`uniqueItems` in the YAML).
    expect(component('BuildingShape', 'properties', 'missing', 'uniqueItems')).toBe(true);
    refuses(shared.buildingShapeSchema, { ...shape, missing: ['height', 'height'] });
    accepts(shared.buildingShapeSchema, { ...shape, missing: ['height', 'base_elevation'] });
    expect(shared.levelSliceSchema.parse({ ...slice, extra: 1 })).not.toHaveProperty('extra');
  });

  it('the sample buildings keep the rules between the fields of a shape (P2-48)', () => {
    const items = example('GET /v1/projects/{projectId}/buildings 200')['items'] as Json[];
    let slices = 0;
    let withoutBase = 0;
    for (const building of items) {
      const shape = building['shape'] as Json;
      const levels = building['levels'] as Json[];
      // An outline, or the reason why there is none: never both, never neither.
      expect(shape['footprint'] === null).toBe(shape['footprintMissingReason'] !== null);
      expect(shape['footprintSource'] === null).toBe(shape['footprint'] === null);
      expect(shape['footprintKind'] === null).toBe(shape['footprint'] === null);
      expect(shape['display'] === 'none').toBe(shape['footprint'] === null);
      for (const level of levels) {
        // A slice, or the reason why there is none.
        expect(level['slice'] === null).toBe(level['sliceMissing'] !== null);
        expect(level['elevationSource'] === null).toBe(level['elevationM'] === null);
        // A 2D view, or the reason why there is none.
        expect(level['plan'] === null).toBe(level['planMissing'] !== null);
        const slice = level['slice'] as { bottomM: number; topM: number } | null;
        if (slice === null) continue;
        slices += 1;
        expect(slice.topM).toBeGreaterThan(slice.bottomM);
        expect(slice.bottomM).toBe(level['elevationM']);
      }
      // The ground level is the smallest elevation at or above 0, by elevation and not by order.
      const atOrAboveZero = levels
        .map((level) => level['elevationM'])
        .filter((value): value is number => typeof value === 'number' && value >= 0);
      const ground = atOrAboveZero.length === 0 ? null : Math.min(...atOrAboveZero);
      expect(shape['groundLevelElevationM']).toBe(ground);
      // With no known base the ground level stands on the ground.
      if (shape['baseElevationM'] === null) {
        withoutBase += 1;
        expect(shape['missing']).toContain('base_elevation');
        expect(shape['drawOffsetM']).toBe(ground === null ? 0 : 0 - ground);
      } else {
        expect(shape['drawOffsetM']).toBe(shape['baseElevationM']);
      }
    }
    // The samples really exercise the rules.
    expect(slices).toBeGreaterThan(3);
    expect(withoutBase).toBeGreaterThan(0);
  });

  it('a level has a 2D view or the reason why not, never both and never neither (P2-01d)', () => {
    const levels = (
      example('GET /v1/projects/{projectId}/buildings 200')['items'] as { levels: Json[] }[]
    ).flatMap((building) => building.levels);
    const withPlan = levels.find((level) => level['plan'] !== null) as Json;
    const withoutPlan = levels.find((level) => level['plan'] === null) as Json;
    const plan = withPlan['plan'] as Json;
    answerCase(shared.levelSchema, withPlan);
    answerCase(shared.levelSchema, withoutPlan);
    answerCase(shared.levelPlanSchema, plan);
    expect(withPlan['planMissing']).toBeNull();
    expect(withoutPlan['planMissing']).not.toBeNull();
    // The samples show a sheet and a view, and more than one reason.
    const plans = levels.map((level) => level['plan'] as Json | null).filter((p) => p !== null);
    expect(new Set(plans.map((p) => p['kind']))).toEqual(new Set(shared.LEVEL_PLAN_KINDS));
    expect(new Set(levels.map((level) => level['planMissing'])).size).toBeGreaterThan(2);

    // The rule between the two fields.
    refuses(shared.levelSchema, { ...withPlan, planMissing: 'not_read_yet' });
    refuses(shared.levelSchema, { ...withoutPlan, planMissing: null });
    refuses(shared.levelSchema, { ...withPlan, plan: null });
    accepts(shared.levelSchema, { ...withPlan, plan: null, planMissing: 'no_model' });
    // Both are always sent.
    refuses(shared.levelSchema, without(withPlan, 'plan'));
    refuses(shared.levelSchema, without(withoutPlan, 'planMissing'));
    refuses(shared.levelSchema, { ...withoutPlan, planMissing: 'guessed_by_name' });

    // The plan itself.
    for (const key of Object.keys(plan)) refuses(shared.levelPlanSchema, without(plan, key));
    refuses(shared.levelPlanSchema, { ...plan, role: '3d' });
    refuses(shared.levelPlanSchema, { ...plan, kind: 'pdf' });
    refuses(shared.levelPlanSchema, { ...plan, viewableGuid: '' });
    refuses(shared.levelPlanSchema, { ...plan, viewableGuid: 'x'.repeat(101) });
    refuses(shared.levelPlanSchema, { ...plan, name: 'x'.repeat(256) });
    refuses(shared.levelPlanSchema, { ...plan, modelId: 'model-1' });

    // Equal to the YAML.
    expect(component('LevelPlan', 'required')).toEqual(Object.keys(shared.levelPlanSchema.shape));
    expect(enumOf('LevelPlan', 'properties', 'kind')).toEqual([...shared.LEVEL_PLAN_KINDS]);
    expect(component('LevelPlan', 'properties', 'role', 'const')).toBe('2d');
    expect(component('LevelPlan', 'properties', 'viewableGuid', 'minLength')).toBe(1);
    expect(component('LevelPlan', 'properties', 'viewableGuid', 'maxLength')).toBe(
      shared.VIEWABLE_GUID_MAX,
    );
    expect(component('LevelPlan', 'properties', 'name', 'maxLength')).toBe(
      shared.LEVEL_PLAN_NAME_MAX,
    );
    expect(enumOf('Level', 'properties', 'planMissing')).toEqual([
      ...shared.LEVEL_PLAN_MISSING_REASONS,
      null,
    ]);
    expect(component('Level', 'required')).toEqual(
      Object.keys(shared.levelSchema.shape).filter((key) => key !== 'arcgisLevelValue'),
    );
    expect(component('Level', 'properties')).not.toHaveProperty('planCount');
    // The model the plan names is a listed model, with that current version.
    const model = (
      example('GET /v1/projects/{projectId}/models 200')['items'] as Json[]
    )[0] as Json;
    expect(plan['modelId']).toBe(model['id']);
    expect(plan['versionId']).toBe((model['currentVersion'] as Json)['id']);
  });

  it('a level carries its id inside the model, or null (Q507)', () => {
    const buildings = example('GET /v1/projects/{projectId}/buildings 200')['items'] as {
      levels: Json[];
    }[];
    const levels = buildings.flatMap((building) => building.levels);
    const guids = levels.map((level) => level['modelLevelGuid']);
    // Always sent. The samples have both cases.
    for (const level of levels) expect(level).toHaveProperty('modelLevelGuid');
    expect(guids).toContain(null);
    expect(guids.filter((guid) => guid !== null).length).toBeGreaterThan(3);
    // The id is unique only inside one model, so the check is per building: no two of its levels share one.
    for (const building of buildings) {
      const given = building.levels
        .map((level) => level['modelLevelGuid'])
        .filter((guid) => guid !== null);
      expect(new Set(given).size).toBe(given.length);
    }
    expect(
      String((component('Level', 'properties', 'modelLevelGuid') as Json)['description']),
    ).toContain('Unique only inside one model');
    const level = levels.find((item) => item['modelLevelGuid'] !== null) as Json;
    refuses(shared.levelSchema, without(level, 'modelLevelGuid'));
    accepts(shared.levelSchema, { ...level, modelLevelGuid: null });
    refuses(shared.levelSchema, { ...level, modelLevelGuid: '' });
    refuses(shared.levelSchema, { ...level, modelLevelGuid: 'x'.repeat(101) });
    refuses(shared.levelSchema, { ...level, modelLevelGuid: 7 });
    const yaml = component('Level', 'properties', 'modelLevelGuid') as Json;
    expect([yaml['minLength'], yaml['maxLength']]).toEqual([1, shared.MODEL_LEVEL_GUID_MAX]);
    expect(yaml['type']).toEqual(['string', 'null']);
    // A level with a plan came from a model, so it has its id.
    for (const item of levels) {
      if (item['plan'] !== null) expect(item['modelLevelGuid']).not.toBeNull();
    }
  });

  it('every sample plan belongs to its own building, and no building mixes a plan with "not read yet"', () => {
    const buildings = example('GET /v1/projects/{projectId}/buildings 200')['items'] as Json[];
    const models = example('GET /v1/projects/{projectId}/models 200')['items'] as Json[];
    const currentVersionOf = new Map(
      models.map((model) => [model['id'], (model['currentVersion'] as Json)['id']]),
    );
    // Every sample building has a listed model, and a model names its building.
    for (const building of buildings) {
      const model = models.find((item) => item['id'] === building['modelId']) as Json;
      expect(model['buildingId']).toBe(building['id']);
      expect(model['levelCount']).toBe((building['levels'] as Json[]).length);
      // An outline is placed by the model's georeference, so the two go together in the samples.
      const footprint = (building['shape'] as Json)['footprint'];
      expect((model['currentVersion'] as Json)['georeference'] === null).toBe(footprint === null);
    }
    // A shape is read from a version after that version became current, and each sample has its own heading.
    let checked = 0;
    for (const building of buildings) {
      const model = models.find((item) => item['id'] === building['modelId']) as Json;
      const version = model['currentVersion'] as Json;
      const shape = building['shape'] as Json;
      // Only where the shape was read from the current version; a shape can stay on an older one.
      if (shape['sourceVersionId'] !== version['id']) continue;
      checked += 1;
      expect(Date.parse(String(shape['updatedAt']))).toBeGreaterThanOrEqual(
        Date.parse(String(version['currentSince'])),
      );
    }
    expect(checked).toBe(buildings.length);
    const headings = models
      .map((model) => (model['currentVersion'] as Json)['georeference'] as Json | null)
      .filter((georeference) => georeference !== null)
      .map((georeference) => georeference['headingDeg']);
    expect(new Set(headings).size).toBe(headings.length);
    let plans = 0;
    for (const building of buildings) {
      const levels = building['levels'] as Json[];
      const reasons = new Set(levels.map((level) => level['planMissing']));
      for (const level of levels) {
        const plan = level['plan'] as Json | null;
        if (plan === null) continue;
        plans += 1;
        // The building's own model, and that model's current version. Not `shape.sourceVersionId`: a shape can
        // stay on an older version, and the viewer always opens the current one.
        expect(plan['modelId']).toBe(building['modelId']);
        expect(plan['versionId']).toBe(currentVersionOf.get(plan['modelId']));
        expect(currentVersionOf.has(plan['modelId'])).toBe(true);
      }
      // The views of a version are read in one go: all read, or none yet.
      if (reasons.has('not_read_yet')) expect([...reasons]).toEqual(['not_read_yet']);
      // A building with a model never says "no model".
      if (building['modelId'] !== null) expect(reasons.has('no_model')).toBe(false);
    }
    expect(plans).toBeGreaterThan(3);
    // No two plans share a guid.
    const guids = buildings
      .flatMap((building) => building['levels'] as Json[])
      .map((level) => (level['plan'] as Json | null)?.['viewableGuid'])
      .filter((guid) => guid !== undefined);
    expect(new Set(guids).size).toBe(guids.length);
  });

  it('the sample zone with an outline lies inside its building (P2-01d)', () => {
    const zones = example('GET /v1/projects/{projectId}/zones 200')['items'] as Json[];
    const zone = zones.find((item) => item['boundary'] !== null) as Json;
    const building = (
      example('GET /v1/projects/{projectId}/buildings 200')['items'] as Json[]
    ).find((item) => item['id'] === zone['buildingId']) as Json;
    const ring = (
      at(building, 'shape', 'footprint', 'coordinates') as number[][][]
    )[0] as number[][];
    const xs = ring.map((p) => p[0] as number);
    const ys = ring.map((p) => p[1] as number);
    // The sample outline is a rectangle, so its bounds are the outline.
    for (const [x, y] of (at(zone, 'boundary', 'coordinates') as number[][][])[0] as number[][]) {
      expect(x).toBeGreaterThanOrEqual(Math.min(...xs));
      expect(x).toBeLessThanOrEqual(Math.max(...xs));
      expect(y).toBeGreaterThanOrEqual(Math.min(...ys));
      expect(y).toBeLessThanOrEqual(Math.max(...ys));
    }
    const levelIds = (building['levels'] as Json[]).map((level) => level['id']);
    expect(levelIds).toContain(zone['levelId']);
  });

  it('the zones example has a zone with an outline and one without', () => {
    const zones = example('GET /v1/projects/{projectId}/zones 200')['items'] as Json[];
    answerCase(shared.zoneListSchema, { items: zones });
    const outlined = zones.find((zone) => zone['boundary'] !== null) as Json;
    const bare = zones.find((zone) => zone['boundary'] === null) as Json;
    answerCase(shared.zoneSchema, outlined);
    answerCase(shared.zoneSchema, bare);
    accepts(shared.zoneBoundarySchema, outlined['boundary']);
    refuses(shared.zoneSchema, without(bare, 'boundary'));
  });

  it('a building outline is a Polygon or a MultiPolygon in WGS 84, inside the limits of the YAML', () => {
    const items = example('GET /v1/projects/{projectId}/buildings 200')['items'] as Json[];
    const footprint = (items[0] as { shape: Json }).shape['footprint'] as {
      type: string;
      coordinates: number[][][];
    };
    accepts(shared.buildingFootprintSchema, footprint);
    const ring = footprint.coordinates[0] as number[][];
    accepts(shared.buildingFootprintSchema, {
      type: 'MultiPolygon',
      coordinates: [[ring], [ring]],
    });
    refuses(shared.buildingFootprintSchema, { type: 'Point', coordinates: ring[0] });
    refuses(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: [] });
    refuses(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: [ring.slice(0, 3)] });
    // Two numbers, no height, inside the world.
    const first = ring[0] as number[];
    const rest = ring.slice(1);
    refuses(shared.buildingFootprintSchema, {
      type: 'Polygon',
      coordinates: [[[...first, 12], ...rest]],
    });
    refuses(shared.buildingFootprintSchema, {
      type: 'Polygon',
      coordinates: [[[255, first[1] as number], ...rest]],
    });
    refuses(shared.buildingFootprintSchema, {
      type: 'Polygon',
      coordinates: [[[first[0] as number, 91], ...rest]],
    });
    // No other member reaches a screen.
    expect(
      shared.buildingFootprintSchema.parse({ ...footprint, bbox: [0, 0, 1, 1] }),
    ).not.toHaveProperty('bbox');
    // The limits.
    const long = (points: number): number[][] => Array.from({ length: points }, () => first);
    accepts(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: [long(500)] });
    refuses(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: [long(501)] });
    const rings = (n: number): number[][][] => Array.from({ length: n }, () => ring);
    accepts(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: rings(11) });
    refuses(shared.buildingFootprintSchema, { type: 'Polygon', coordinates: rings(12) });
    const polygons = (n: number): number[][][][] => Array.from({ length: n }, () => [ring]);
    accepts(shared.buildingFootprintSchema, { type: 'MultiPolygon', coordinates: polygons(20) });
    refuses(shared.buildingFootprintSchema, { type: 'MultiPolygon', coordinates: polygons(21) });
    refuses(shared.buildingFootprintSchema, { type: 'MultiPolygon', coordinates: [] });
    expect(component('GeoJsonLinearRing', 'maxItems')).toBe(shared.FOOTPRINT_RING_MAX_POINTS);
    expect(component('GeoJsonLinearRing', 'minItems')).toBe(4);
    expect(component('GeoJsonPolygonCoordinates', 'maxItems')).toBe(shared.FOOTPRINT_MAX_HOLES + 1);
    const multi = (component('BuildingFootprint', 'oneOf') as Json[])[1];
    expect(at(multi, 'properties', 'coordinates', 'maxItems')).toBe(shared.FOOTPRINT_MAX_POLYGONS);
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

  it('zone list query', () => {
    expect(shared.zoneListQuerySchema.parse({})).toEqual({ scope: 'all' });
    strictCase(shared.zoneListQuerySchema, { levelId: ID, scope: 'level' });
    refuses(shared.zoneListQuerySchema, { scope: 'building' });
  });
});

describe('bim: models and their delivery to the viewer', () => {
  it('accepts the models example', () => {
    const body = example('GET /v1/projects/{projectId}/models 200');
    answerCase(shared.modelListSchema, body);
    const model = (body['items'] as Json[])[0] as Json;
    answerCase(shared.modelSchema, model);
    refuses(shared.modelSchema, { ...model, kind: 'campus' });
    refuses(shared.modelSchema, { ...model, currentVersion: null });
    const version = model['currentVersion'] as Json;
    expect(version['delivery']).toBe('aps_viewable');
    expect(component('Model', 'properties', 'currentVersion', 'required')).toEqual(
      Object.keys(shared.modelSchema.shape.currentVersion.shape),
    );
    // `currentSince`, not a publish time: nobody publishes (ADR 0026).
    expect(typeof version['currentSince']).toBe('string');
    refuses(shared.modelSchema, { ...model, currentVersion: without(version, 'currentSince') });
    expect(
      shared.modelSchema.parse({ ...model, currentVersion: { ...version, publishedAt: AT } })
        .currentVersion,
    ).not.toHaveProperty('publishedAt');
    expect(component('Model', 'properties', 'currentVersion', 'properties')).not.toHaveProperty(
      'publishedAt',
    );
    // A georeference the worker read from the model.
    accepts(shared.modelSchema, {
      ...model,
      currentVersion: { ...version, georeference: GEOREFERENCE },
    });
    refuses(shared.modelSchema, { ...model, currentVersion: { ...version, delivery: 'blob_glb' } });
    // ADR 0026: no uploaded files, so a version lists none.
    expect(
      shared.modelSchema.parse({ ...model, currentVersion: { ...version, parts: [] } })
        .currentVersion,
    ).not.toHaveProperty('parts');
  });

  it('accepts the model access example, the kind that is not built, and nothing else', () => {
    const id = 'POST /v1/projects/{projectId}/models/{modelId}/access 200';
    // The live answer (ADR 0025): the Autodesk viewer.
    const aps = example(`${id}#autodeskViewer`);
    answerCase(shared.modelAccessSchema, aps);
    answerCase(shared.modelAccessApsSchema, aps);
    expect(component('ModelAccessAps', 'required')).toEqual(
      Object.keys(shared.modelAccessApsSchema.shape),
    );
    for (const key of component('ModelAccessAps', 'required') as string[]) {
      refuses(shared.modelAccessSchema, without(aps, key));
    }
    refuses(shared.modelAccessApsSchema, { ...aps, urn: '' });
    refuses(shared.modelAccessApsSchema, { ...aps, urn: 'u'.repeat(2001) });
    refuses(shared.modelAccessApsSchema, { ...aps, region: 'r'.repeat(21) });
    refuses(shared.modelAccessApsSchema, { ...aps, token: '' });
    refuses(shared.modelAccessApsSchema, { ...aps, expiresAt: 'soon' });
    expect(component('ModelAccessAps', 'properties', 'urn', 'maxLength')).toBe(
      shared.MODEL_URN_MAX,
    );
    expect(component('ModelAccessAps', 'properties', 'region', 'maxLength')).toBe(
      shared.MODEL_REGION_MAX,
    );
    // The kind the YAML keeps as "not built (ADR 0026)" has no example any more; its shape is unchanged.
    const sceneLayer = { ...SCENE_LAYER_ACCESS };
    expect(component('ModelAccessArcgis', 'required')).toEqual(Object.keys(sceneLayer));
    expect(component('ModelAccessArcgis', 'required')).toEqual(
      Object.keys(shared.modelAccessArcgisSchema.shape),
    );
    // A token, a URN and a region are never empty, here and in the YAML.
    for (const [name, key] of [
      ['ModelAccessAps', 'urn'],
      ['ModelAccessAps', 'region'],
      ['ModelAccessAps', 'token'],
      ['ModelAccessArcgis', 'token'],
    ] as const) {
      expect(component(name, 'properties', key, 'minLength')).toBe(1);
    }
    refuses(shared.modelAccessApsSchema, { ...aps, region: '' });
    // The stored `provider_ref` of an `aps_viewable` version is the URN and the region, and nothing else.
    const providerRef = { urn: aps['urn'], region: aps['region'] };
    strictCase(shared.apsProviderRefSchema, providerRef);
    refuses(shared.apsProviderRefSchema, { ...providerRef, token: aps['token'] });
    refuses(shared.apsProviderRefSchema, { urn: aps['urn'] });
    refuses(shared.apsProviderRefSchema, { ...providerRef, urn: '' });
    // A URN is unpadded base64url, here and in the YAML: nothing that could change the viewer call.
    expect(component('ModelAccessAps', 'properties', 'urn', 'pattern')).toBe(
      shared.MODEL_URN_PATTERN.source,
    );
    for (const urn of ['dXJuOmFkc2s', 'a', 'A-b_9', 'x'.repeat(2000)]) {
      accepts(shared.apsProviderRefSchema, { ...providerRef, urn });
      accepts(shared.modelAccessApsSchema, { ...aps, urn });
    }
    for (const urn of [
      'dXJuOmFkc2s=',
      'dXJu+mFkc2s',
      'dXJu/mFkc2s',
      'urn:adsk.wipprod:fs.file:vf.x?version=1',
      'dXJu OmFkc2s',
      'dXJuOmFkc2s\n',
      '../dXJu',
      'dXJu%2F',
      'x'.repeat(2001),
    ]) {
      refuses(shared.apsProviderRefSchema, { ...providerRef, urn });
      refuses(shared.modelAccessApsSchema, { ...aps, urn });
    }
    // The provider_ref values of the database test (db/test/bim.test.ts, migration 0031_bim_delivery): one file,
    // read by both, so the CHECK model_version_provider_ref_chk and this schema take and refuse the same values.
    const cases = JSON.parse(
      readFileSync(
        new URL('../../../db/test/fixtures/provider-ref-cases.json', import.meta.url),
        'utf8',
      ),
    ) as { accepted: unknown[]; refused: unknown[] };
    const expandCase = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(expandCase);
      if (value === null || typeof value !== 'object') return value;
      const repeat = (value as { $repeat?: unknown }).$repeat;
      if (Array.isArray(repeat) && Object.keys(value).length === 1) {
        return String(repeat[0]).repeat(Number(repeat[1]));
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, below]) => [key, expandCase(below)]),
      );
    };
    expect(cases.accepted.length).toBeGreaterThan(3);
    expect(cases.refused.length).toBeGreaterThan(20);
    for (const [wanted, values] of [
      [true, cases.accepted],
      [false, cases.refused],
    ] as const) {
      values.map(expandCase).forEach((ref, index) => {
        expect(
          shared.apsProviderRefSchema.safeParse(ref).success,
          `${wanted ? 'accepted' : 'refused'} ${String(index)}`,
        ).toBe(wanted);
      });
    }
    // The region is a short ASCII code, here, in the YAML and in the database CHECK.
    expect(component('ModelAccessAps', 'properties', 'region', 'pattern')).toBe(
      shared.MODEL_REGION_PATTERN.source,
    );
    refuses(shared.modelAccessApsSchema, { ...aps, region: 'ÉMEA' });
    refuses(shared.modelAccessApsSchema, { ...aps, region: 'EU West' });
    // The access answer is exactly: the kind, the version, the provider_ref, a token and its expiry.
    expect(Object.keys(shared.modelAccessApsSchema.shape)).toEqual([
      'delivery',
      'versionId',
      ...Object.keys(shared.apsProviderRefSchema.shape),
      'token',
      'expiresAt',
      'expiresInSeconds',
    ]);
    // The seconds are the server's count: a whole number, at least 1, the same bounds here and in the YAML.
    const seconds = component('ModelAccessAps', 'properties', 'expiresInSeconds') as Json;
    expect([seconds['type'], seconds['minimum'], seconds['maximum']]).toEqual([
      'integer',
      1,
      shared.MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX,
    ]);
    expect(aps['expiresInSeconds']).toBeGreaterThanOrEqual(15 * 60);
    refuses(shared.modelAccessApsSchema, without(aps, 'expiresInSeconds'));
    for (const bad of [0, -1, 1.5, '3540', null, shared.MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX + 1]) {
      refuses(shared.modelAccessApsSchema, { ...aps, expiresInSeconds: bad });
    }
    expect(component('ModelAccessAps', 'required')).toEqual(
      Object.keys(shared.modelAccessApsSchema.shape),
    );
    expect(Object.keys(component('ModelAccessAps', 'properties') as Json)).toEqual(
      Object.keys(shared.modelAccessApsSchema.shape),
    );
    expect(enumOf('ProblemCodePhase2')).toContain('model_host_unavailable');
    refuses(shared.modelAccessArcgisSchema, { ...sceneLayer, token: '' });
    refuses(shared.modelAccessApsSchema, sceneLayer);
    refuses(shared.modelAccessArcgisSchema, aps);
    answerCase(shared.modelAccessSchema, sceneLayer);
    answerCase(shared.modelAccessArcgisSchema, sceneLayer);
    // The uploaded GLB answer is gone (ADR 0026).
    refuses(shared.modelAccessSchema, { ...sceneLayer, delivery: 'blob_glb' });
    refuses(shared.modelAccessSchema, { ...sceneLayer, delivery: 'none' });
    refuses(shared.modelAccessSchema, { ...sceneLayer, serviceUrl: 'not a url' });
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

  it('path parameters', () => {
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
    // ADR 0026: the list is synced, not imported, and nobody picks a tone.
    expect(component('MaterialsSummary', 'required')).toEqual(
      Object.keys(shared.materialsSummarySchema.shape),
    );
    refuses(shared.materialsSummarySchema, without(body, 'lastSyncAt'));
    accepts(shared.materialsSummarySchema, { ...body, lastSyncAt: null });
    expect(shared.materialsSummarySchema.parse({ ...body, lastImportAt: AT })).not.toHaveProperty(
      'lastImportAt',
    );
    expect((body['byStatus'] as Json[]).map((s) => s['statusTone'])).toEqual([
      'neutral',
      'neutral',
      'neutral',
    ]);
    // Q371: a viewer route never shows the name of the person who did an action (imported, published,
    // created). The example has none, and the schema drops one.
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
      },
      { at: AT, change: 'created', status: 'On time', sourceUpdatedAt: null, changedFields: null },
    ];
    answerCase(shared.materialDetailSchema, { ...material, history });
    answerCase(shared.materialHistoryItemSchema, history[0] as Json);
    refuses(shared.materialHistoryItemSchema, { ...history[0], change: 'deleted' });
    // A history is there only when the source gives one (ADR 0026); no import is named.
    accepts(shared.materialDetailSchema, material);
    expect(shared.materialDetailSchema.parse(material)).not.toHaveProperty('history');
    refuses(shared.materialDetailSchema, { ...material, history: 'none' });
    expect(
      shared.materialHistoryItemSchema.parse({ ...history[0], importId: IMPORT_ID }),
    ).not.toHaveProperty('importId');
    expect(component('MaterialHistoryItem', 'properties')).not.toHaveProperty('importId');
    const detail = example('GET /v1/projects/{projectId}/materials/{materialId} 200#sourceHistory');
    answerCase(shared.materialDetailSchema, detail);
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
      from: '2027-01-14T08:00:00+04:00',
      to: '2027-01-14T04:30:00Z',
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
    // ADR 0026: nobody places a camera by hand. The body is the two app settings of the YAML and nothing else.
    const properties = at(
      bodySchema('/v1/admin/projects/{projectId}/cameras/{cameraId}', 'patch'),
      'properties',
    ) as Json;
    expect(Object.keys(properties).sort()).toEqual(['displayOrder', 'enabled']);
    refuses(shared.adminCameraPatchSchema, { latitude: null, longitude: null });
    refuses(shared.adminCameraPatchSchema, { latitude: 25.0452, longitude: 55.2621 });
    refuses(shared.adminCameraPatchSchema, { enabled: true, headingDeg: 90 });
    refuses(shared.adminCameraPatchSchema, { enabled: true, levelId: ID });
    refuses(shared.adminCameraPatchSchema, { enabled: true, zoneId: null });
    refuses(shared.adminCameraPatchSchema, { enabled: true, buildingId: ID });
    refuses(shared.adminCameraPatchSchema, { displayOrder: 100001 });
    refuses(shared.adminCameraPatchSchema, { displayOrder: -1 });
    refuses(shared.adminCameraPatchSchema, { displayOrder: 1.5 });
    accepts(shared.adminCameraPatchSchema, { displayOrder: 3 });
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

  /** The schema of every example of the YAML, by its id. `request` ids are strict; the others are answers. */
  const EXAMPLE_SCHEMAS: Record<string, z.ZodType> = {
    'GET /v1/config 200': shared.configResponseSchema,
    'GET /v1/admin/integrations/health 200': healthNotShownExampleSchema,
    'GET /v1/admin/integrations/sources 200': shared.integrationSourceListSchema,
    'GET /v1/projects 200': shared.projectLivePageSchema,
    'GET /v1/projects/{projectId} 200': shared.projectLiveDetailSchema,
    'GET /v1/projects/{projectId}/modules 200': shared.projectModulesSchema,
    'GET /v1/projects/{projectId}/overview 200': shared.projectOverviewSchema,
    'GET /v1/projects/{projectId}/buildings 200': shared.buildingListSchema,
    'GET /v1/projects/{projectId}/models 200': shared.modelListSchema,
    'POST /v1/projects/{projectId}/models/{modelId}/access 200#autodeskViewer':
      shared.modelAccessSchema,
    'GET /v1/projects/{projectId}/trips/summary 200': shared.tripsSummarySchema,
    'GET /v1/projects/{projectId}/trips/series 200': shared.factSeriesSchema,
    'GET /v1/projects/{projectId}/trips/dimensions 200': shared.factDimensionsSchema,
    'GET /v1/projects/{projectId}/manpower/summary 200': shared.manpowerSummarySchema,
    'GET /v1/projects/{projectId}/materials/summary 200': shared.materialsSummarySchema,
    'GET /v1/projects/{projectId}/materials 200': shared.materialPageSchema,
    'GET /v1/projects/{projectId}/cameras 200': shared.cameraListSchema,
    'POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets request':
      shared.streamTicketRequestSchema,
    'POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets 201':
      shared.streamTicketSchema,
    'PATCH /v1/admin/projects/{projectId}/cameras/{cameraId} request':
      shared.adminCameraPatchSchema,
    'GET /v1/projects/{projectId}/zones 200': shared.zoneListSchema,
    'POST /v1/projects/{projectId}/models/{modelId}/access 429': shared.problemDetailsSchema,
    'POST /v1/projects/{projectId}/models/{modelId}/access 503': shared.problemDetailsSchema,
    'GET /v1/projects/{projectId}/materials/{materialId} 200#noHistory':
      shared.materialDetailSchema,
    'GET /v1/projects/{projectId}/materials/{materialId} 200#sourceHistory':
      shared.materialDetailSchema,
    'POST /v1/client-timings request': shared.clientTimingsBodySchema,
    'POST /v1/client-timings 429': shared.problemDetailsSchema,
  };

  it('has a schema for every example of the YAML, and no entry for an example that is gone', () => {
    expect(examples.size).toBeGreaterThan(15);
    expect(Object.keys(EXAMPLE_SCHEMAS).sort()).toEqual([...examples.keys()].sort());
  });

  it('has no path that lets a person enter or change project data (ADR 0026)', () => {
    const writes: string[] = [];
    for (const [path, operations] of Object.entries(openapi.paths)) {
      for (const method of HTTP_METHODS) {
        if (method !== 'get' && operations[method] !== undefined) {
          writes.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    // What is left: asking for access or a ticket, ending a session, two app settings of a camera, the
    // gateway's own question on its private listener, and the viewer's timing marks (P2-36a: written to the
    // log only, never to project data).
    expect(writes.sort()).toEqual([
      'DELETE /v1/projects/{projectId}/cameras/{cameraId}/stream-sessions/{sessionId}',
      'PATCH /v1/admin/projects/{projectId}/cameras/{cameraId}',
      'POST /internal/media/authorize',
      'POST /v1/client-timings',
      'POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets',
      'POST /v1/projects/{projectId}/models/{modelId}/access',
    ]);
    // The admin routes are read routes and that one camera setting.
    expect(
      Object.keys(openapi.paths)
        .filter((path) => path.startsWith('/v1/admin/'))
        .sort(),
    ).toEqual([
      '/v1/admin/integrations/health',
      '/v1/admin/integrations/sources',
      '/v1/admin/projects/{projectId}/cameras',
      '/v1/admin/projects/{projectId}/cameras/{cameraId}',
    ]);
    // An operation the ADR keeps as "not built" says so; no other operation is deprecated.
    const deprecated: string[] = [];
    for (const operations of Object.values(openapi.paths)) {
      for (const method of HTTP_METHODS) {
        const operation = operations[method];
        if (operation?.['deprecated'] !== true) continue;
        deprecated.push(String(operation['operationId']));
        expect(String(operation['x-adr-0026'])).toContain('Not built');
      }
    }
    expect(deprecated).toEqual(['listElementLinks']);
  });

  it('the material detail has a history only in the example of a source that gives one (ADR 0026)', () => {
    const id = 'GET /v1/projects/{projectId}/materials/{materialId} 200';
    const usual = example(`${id}#noHistory`);
    const withHistory = example(`${id}#sourceHistory`);
    expect(usual).not.toHaveProperty('history');
    expect((withHistory['history'] as Json[]).length).toBeGreaterThan(0);
    expect(without(withHistory, 'history')).toEqual(usual);
    // The mock serves the first example, so the practice server shows the usual case.
    const named = at(
      openapi.paths['/v1/projects/{projectId}/materials/{materialId}']?.['get'],
      'responses',
      '200',
      'content',
      'application/json',
      'examples',
    ) as Json;
    expect(Object.keys(named)).toEqual(['noHistory', 'sourceHistory']);
    expect(usual['statusTone']).toBe('neutral');
  });

  it('the "model unavailable" sample is the coded 503 the model panel shows (P2-40)', () => {
    const problem = example('POST /v1/projects/{projectId}/models/{modelId}/access 503');
    expect(problem['status']).toBe(503);
    expect(problem['code']).toBe('model_host_unavailable');
    accepts(shared.problemCodeSchema, problem['code']);
    // No token, URN or address in an error.
    expect(Object.keys(problem).sort()).toEqual(
      ['code', 'correlationId', 'detail', 'status', 'title', 'type'].sort(),
    );
  });

  it('the rate limit of model access is the coded 429 with Retry-After, at the shared number (P2-40 H1)', () => {
    const problem = example('POST /v1/projects/{projectId}/models/{modelId}/access 429');
    expect(problem['status']).toBe(429);
    expect(problem['code']).toBe('model_access_rate_limited');
    accepts(shared.problemCodeSchema, problem['code']);
    expect(Object.keys(problem).sort()).toEqual(
      ['code', 'correlationId', 'detail', 'status', 'title', 'type'].sort(),
    );
    expect(shared.MODEL_ACCESS_MAX_PER_USER_PER_MINUTE).toBe(30);
    const operation = (
      (openapi.paths as Json)['/v1/projects/{projectId}/models/{modelId}/access'] as Json
    )['post'] as Json;
    expect(String(operation['description'])).toContain(
      `${shared.MODEL_ACCESS_MAX_PER_USER_PER_MINUTE} calls a minute`,
    );
    const tooMany = (operation['responses'] as Json)['429'] as Json;
    expect(String(tooMany['description'])).toContain(
      `more than ${shared.MODEL_ACCESS_MAX_PER_USER_PER_MINUTE} times in a minute`,
    );
    expect(Object.keys(tooMany['headers'] as Json)).toEqual(['Retry-After']);
  });

  it.each(Object.keys(EXAMPLE_SCHEMAS))('%s: its schema accepts the example', (id) => {
    const schema = EXAMPLE_SCHEMAS[id] as z.ZodType;
    if (/ request(#|$)/.test(id)) strictCase(schema, example(id));
    else answerCase(schema, example(id));
  });
});

describe('fixes from the review of P2-01', () => {
  const ticket = example('POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets 201');

  it('an address in an answer is https, or http on this machine, and never another scheme', () => {
    // Addresses a browser calls: https, or http for localhost and 127.0.0.1.
    const answers: [z.ZodType, Json, string][] = [
      [shared.modelAccessSchema, { ...SCENE_LAYER_ACCESS }, 'serviceUrl'],
      [shared.streamTicketSchema, ticket, 'url'],
      [shared.streamTicketSchema, ticket, 'nativeUrl'],
    ];
    const https = [
      'https://host.example/a/b',
      'HTTPS://host.example/a/b',
      'https://Host.Example:8443/a?b=c#d',
      'https://host.example',
      // Exactly 2,000 characters.
      `https://host.example/${'a'.repeat(2000 - 'https://host.example/'.length)}`,
    ];
    const loopback = [
      'http://localhost:3001/a/',
      'http://127.0.0.1:8888/a',
      'HTTP://LOCALHOST:3001/a',
    ];
    const TOO_LONG = `https://host.example/${'a'.repeat(2001 - 'https://host.example/'.length)}`;
    // Taken in an answer too: https to this machine or to an IP address. (No address is stored by an admin any
    // more, ADR 0026, so there is no stricter rule left to test.)
    const notANamedHost = [
      'https://localhost/a',
      'https://LOCALHOST:8443/a',
      'https://fake.localhost/a',
      'https://127.0.0.1/a',
      'https://0.0.0.0/a',
      'https://10.0.0.5/a',
      'https://192.168.1.10:6443/a',
      'https://169.254.169.254/latest/meta-data',
    ];
    const bad = [
      // Not printable ASCII: a Kelvin sign for a K, NEL, a zero-width space, a right-to-left override.
      'https://\u212aost.example/a',
      'https://host.example/a\u0085b',
      'https://host.example/a\u200bb',
      'https://host.example/a\u202eb',
      'https://host.example/caf\u00e9',
      // A host is letters, digits, dots and hyphens, with no empty label.
      'https://host.example,evil.example/a',
      'https://host_name.example/a',
      'https://./a',
      'https://a..b/a',
      'https://.host.example/a',
      'https://host.example./a',
      // A port is 1 to 5 digits, up to 65535.
      'https://host.example:/a',
      'https://host.example:123456/a',
      'https://host.example:99999/a',
      'https://host.example:80a/a',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'http://host.example/a',
      'http://localhost.evil.example/a',
      'http://127.0.0.1.nip.io/a',
      'ftp://host.example/a',
      // A user name or a password, even an empty one.
      'https://user:secret@host.example/a',
      'https://user@host.example/a',
      'http://localhost@evil.example/a',
      'https://@host.example/a',
      'https://:@host.example/a',
      // Other spellings of 127.0.0.1 and of localhost: refused with http and with https.
      'http://127.1/a',
      'http://0x7f.0.0.1/a',
      'http://2130706433/a',
      'https://127.1/a',
      'https://0x7f.0.0.1/a',
      'https://2130706433/a',
      'http://\u24dbocalhost/a',
      'http://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54/a',
      'https://\uff48\uff4f\uff53\uff54.example/a',
      'https://%68ost.example/a',
      // No IPv6 literal, loopback or not.
      'http://[::1]:3001/a',
      'https://[::1]/a',
      'https://[2001:db8::1]/a',
      // Backslashes, which browsers read as slashes.
      'https:\\\\host.example/a',
      'https:/\\host.example/a',
      'https://host.example\\@evil.example/a',
      'https://host.example/a\\b',
      // Forms that `URL` repairs.
      'https:host.example',
      'https:/host.example',
      'https:///host.example',
      'https://',
      'https://:443/a',
      // White space and control characters.
      ' https://host.example/a',
      'https://host.example/a ',
      'https://host.example/a\n',
      'https://host.example/a b',
      'https://host.example/\ta',
      'https://host\u0000.example/a',
      TOO_LONG,
      '//host.example/a',
      'not a url',
    ];
    expect(https[4]).toHaveLength(2000);
    expect(TOO_LONG).toHaveLength(2001);
    for (const [schema, value, key] of answers) {
      for (const url of [...https, ...loopback, ...notANamedHost]) {
        accepts(schema, { ...value, [key]: url });
      }
      for (const url of bad) refuses(schema, { ...value, [key]: url });
    }
    expect(component('ModelAccessArcgis', 'properties', 'serviceUrl', 'maxLength')).toBe(2000);
    expect(
      at(z.toJSONSchema(shared.streamTicketSchema, { io: 'input' }), 'properties', 'url'),
    ).toMatchObject({ type: 'string', format: 'uri', maxLength: 2000 });
  });

  it('a display order has an upper limit', () => {
    const viewerCamera = (
      example('GET /v1/projects/{projectId}/cameras 200')['items'] as Json[]
    )[0] as Json;
    const adminCamera = {
      ...viewerCamera,
      enabled: true,
      displayOrder: 0,
      firstSeenAt: AT,
      retiredAt: null,
      openSessions: 0,
    };
    accepts(shared.adminCameraSchema, adminCamera);
    refuses(shared.adminCameraSchema, { ...adminCamera, displayOrder: 2147483647 + 1 });
  });

  it('a daily-fact dimension is one of the allow-list: `driver` is refused everywhere', () => {
    const summary = example('GET /v1/projects/{projectId}/trips/summary 200');
    const split = { dimension: 'driver', values: [{ value: 'A Person', count: 3 }] };
    refuses(shared.dimensionSplitSchema, split);
    refuses(shared.dimensionSplitSchema, { ...split, dimension: 'company' });
    refuses(shared.tripsSummarySchema, {
      ...summary,
      day: { ...(summary['day'] as Json), byDimension: [split] },
    });
    const series = example('GET /v1/projects/{projectId}/trips/series 200');
    refuses(shared.factSeriesSchema, { ...series, groupBy: 'driver' });
    accepts(shared.factSeriesSchema, { ...series, groupBy: 'trade' });
    accepts(shared.factSeriesSchema, { ...series, groupBy: null });
    refuses(shared.factDimensionsSchema, { dimensions: [{ key: 'driver', values: ['A Person'] }] });
    accepts(shared.factDimensionsSchema, {
      dimensions: [{ key: 'company', values: ['Company A'] }],
    });
    refuses(shared.factDimensionSchema, 'plate');
    expect([...shared.FACT_DIMENSIONS]).toEqual(
      component('Dimensions', 'properties', 'dimensions', 'items', 'properties', 'key', 'enum'),
    );
    expect([...shared.TRIP_DIMENSIONS]).toEqual(
      component('DimensionSplit', 'properties', 'dimension', 'enum'),
    );
    expect([...shared.FACT_DIMENSIONS, null]).toEqual(
      component('FactSeries', 'properties', 'groupBy', 'enum'),
    );
  });

  it('materials history: changed fields are a fixed list of fields, as text', () => {
    const item = { at: AT, change: 'changed' };
    const ok = { before: 'On time', after: null };
    accepts(shared.materialHistoryItemSchema, {
      ...item,
      changedFields: { status: ok, remarks: ok, package: ok },
    });
    // An answer is lenient: a key that is not a changed field is dropped, the rest of the detail stays.
    // `serialNo` is the identity of the row, so it is not a changed field either.
    const parsed = shared.materialHistoryItemSchema.parse({
      ...item,
      changedFields: { status: ok, unitPrice: ok, requestedBy: ok, serialNo: ok },
    });
    expect(parsed.changedFields).toEqual({ status: ok });
    refuses(shared.materialHistoryItemSchema, {
      ...item,
      changedFields: { status: { before: 1, after: 2 } },
    });
    refuses(shared.materialHistoryItemSchema, {
      ...item,
      changedFields: { status: { before: {}, after: 'x' } },
    });
    refuses(shared.materialHistoryItemSchema, {
      ...item,
      changedFields: { status: { after: 'x' } },
    });
    refuses(shared.materialHistoryItemSchema, {
      ...item,
      changedFields: { remarks: { before: null, after: 'x'.repeat(2001) } },
    });
    expect(
      component('MaterialHistoryItem', 'properties', 'changedFields', 'propertyNames', 'enum'),
    ).toEqual([...shared.MATERIAL_CHANGED_FIELDS]);
    expect(shared.MATERIAL_CHANGED_FIELDS).not.toContain('serialNo');
  });

  it('numbers stay inside what the database columns hold', () => {
    const tooBig = 2 ** 31;
    const building = example('GET /v1/projects/{projectId}/buildings 200');
    const storedLevel = ((building['items'] as Json[])[0] as { levels: Json[] }).levels[0] as Json;
    refuses(shared.levelSchema, { ...storedLevel, sortOrder: tooBig });
    refuses(shared.levelSchema, { ...storedLevel, sortOrder: 1.5 });
    refuses(shared.levelSchema, { ...storedLevel, arcgisLevelValue: -tooBig - 1 });
    refuses(shared.levelSchema, { ...storedLevel, elevationM: 100_001 });
    accepts(shared.levelSchema, { ...storedLevel, sortOrder: tooBig - 1, elevationM: -100_000 });
    const model = (
      example('GET /v1/projects/{projectId}/models 200')['items'] as Json[]
    )[0] as Json;
    const withGeo = (change: Json): Json => ({
      ...model,
      currentVersion: {
        ...(model['currentVersion'] as Json),
        georeference: { ...GEOREFERENCE, ...change },
      },
    });
    accepts(shared.modelSchema, withGeo({}));
    refuses(shared.modelSchema, withGeo({ scale: 1_000_001 }));
    refuses(shared.modelSchema, withGeo({ scale: 0 }));
    refuses(shared.modelSchema, withGeo({ headingDeg: 360 }));
    refuses(shared.modelSchema, withGeo({ anchor: { ...GEOREFERENCE.anchor, heightM: 100_001 } }));
    accepts(shared.modelSchema, withGeo({ scale: 0.001 }));
    // What the BIM team stated is not in the answer any more.
    expect(shared.georeferenceSchema.parse({ ...GEOREFERENCE, statedCrsEpsg: 3997 })).toEqual(
      GEOREFERENCE,
    );
    expect(Object.keys(component('Georeference', 'properties') as Json)).toEqual(
      Object.keys(shared.georeferenceSchema.shape),
    );
    accepts(shared.georeferenceSchema, GEOREFERENCE);
  });

  it('zone list query: scope=level needs a level, scope=site takes none', () => {
    refuses(shared.zoneListQuerySchema, { scope: 'level' });
    refuses(shared.zoneListQuerySchema, { scope: 'site', levelId: ID });
    accepts(shared.zoneListQuerySchema, { scope: 'site' });
    accepts(shared.zoneListQuerySchema, { scope: 'level', levelId: ID });
    accepts(shared.zoneListQuerySchema, { levelId: ID });
    accepts(shared.zoneListQuerySchema, { scope: 'all', levelId: ID });
  });

  it('a playback ticket needs from and to, with to after from', () => {
    const from = '2027-01-14T08:00:00Z';
    refuses(shared.streamTicketRequestSchema, { mode: 'playback' });
    refuses(shared.streamTicketRequestSchema, { mode: 'playback', from });
    refuses(shared.streamTicketRequestSchema, { mode: 'playback', to: from });
    refuses(shared.streamTicketRequestSchema, { mode: 'playback', from, to: from });
    refuses(shared.streamTicketRequestSchema, {
      mode: 'playback',
      from,
      to: '2027-01-14T07:59:59Z',
    });
    refuses(shared.streamTicketRequestSchema, {
      mode: 'playback',
      from,
      to: '2027-01-14T11:30:00+04:00',
    });
    accepts(shared.streamTicketRequestSchema, {
      mode: 'playback',
      from,
      to: '2027-01-14T08:30:00Z',
    });
  });

  it('a ring is closed only when its first and last position are the same, height included', () => {
    const ring2 = [
      [55.2621, 25.0451],
      [55.2629, 25.0451],
      [55.2629, 25.0457],
    ];
    accepts(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring2, [55.2621, 25.0451]]],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring2, [55.2621, 25.0451, 0]]],
    });
    const ring3 = ring2.map((p) => [...p, 4.5]);
    accepts(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring3, [55.2621, 25.0451, 4.5]]],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring3, [55.2621, 25.0451]]],
    });
    refuses(shared.zoneBoundarySchema, {
      type: 'Polygon',
      coordinates: [[...ring3, [55.2621, 25.0451, 9]]],
    });
  });

  it('the lists of query and body values equal the YAML', () => {
    const zones = '/v1/projects/{projectId}/zones';
    const materials = '/v1/projects/{projectId}/materials';
    const tickets = '/v1/projects/{projectId}/cameras/{cameraId}/stream-tickets';
    expect([...shared.ZONE_SCOPES]).toEqual(parameter(zones, 'get', 'scope')['enum']);
    expect(shared.zoneListQuerySchema.parse({}).scope).toBe(
      parameter(zones, 'get', 'scope')['default'],
    );
    expect([...shared.MATERIAL_SORTS]).toEqual(parameter(materials, 'get', 'sort')['enum']);
    expect(shared.materialListQuerySchema.parse({}).sort).toBe(
      parameter(materials, 'get', 'sort')['default'],
    );
    expect([...shared.STREAM_MODES]).toEqual(
      at(bodySchema(tickets, 'post'), 'properties', 'mode', 'enum'),
    );
    expect([...shared.TRIP_DIMENSIONS]).toEqual(
      parameter('/v1/projects/{projectId}/trips/series', 'get', 'groupBy')['enum'],
    );
    const manpower = '/v1/projects/{projectId}/manpower/series';
    expect([...shared.MANPOWER_DIMENSIONS]).toEqual(parameter(manpower, 'get', 'groupBy')['enum']);
    expect([...shared.MANPOWER_MEASURES]).toEqual(parameter(manpower, 'get', 'measure')['enum']);
    expect(
      shared.manpowerSeriesQuerySchema.parse({ from: '2027-01-01', to: '2027-01-02' }).measure,
    ).toBe(parameter(manpower, 'get', 'measure')['default']);
    expect([...shared.FACT_BUCKETS]).toEqual(
      at(openapi.components, 'parameters', 'bucket', 'schema', 'enum'),
    );
    expect(shared.TRIPS_DEFAULT_METRIC).toBe(
      parameter('/v1/projects/{projectId}/trips/summary', 'get', 'metric')['default'],
    );
    expect(shared.INTEGRATION_HEALTH_DEFAULT_SOURCE).toBe(
      parameter('/v1/admin/integrations/health', 'get', 'sourceSystem')['default'],
    );
  });

  it('the length and size limits equal the YAML', () => {
    const camera = bodySchema('/v1/admin/projects/{projectId}/cameras/{cameraId}', 'patch');
    const pairs: [number, unknown][] = [
      [shared.MODEL_SCALE_MAX, component('Georeference', 'properties', 'scale', 'maximum')],
      [shared.ELEVATION_M_MAX, component('Level', 'properties', 'elevationM', 'maximum')],
      [-shared.ELEVATION_M_MAX, component('Level', 'properties', 'elevationM', 'minimum')],
      [shared.SHAPE_METRE_STEP, component('Level', 'properties', 'elevationM', 'multipleOf')],
      [shared.SHAPE_METRE_STEP, component('Level', 'properties', 'heightM', 'minimum')],
      [shared.LEVEL_HEIGHT_M_MAX, component('Level', 'properties', 'heightM', 'maximum')],
      [-shared.ELEVATION_M_MAX, component('LevelSlice', 'properties', 'bottomM', 'minimum')],
      [shared.ELEVATION_M_MAX, component('LevelSlice', 'properties', 'bottomM', 'maximum')],
      [shared.SLICE_TOP_M_MAX, component('LevelSlice', 'properties', 'topM', 'maximum')],
      [shared.SHAPE_METRE_STEP, component('BuildingShape', 'properties', 'heightM', 'minimum')],
      [
        shared.BUILDING_HEIGHT_M_MAX,
        component('BuildingShape', 'properties', 'heightM', 'maximum'),
      ],
      [
        shared.BASE_ELEVATION_M_MIN,
        component('BuildingShape', 'properties', 'baseElevationM', 'minimum'),
      ],
      [
        shared.BASE_ELEVATION_M_MAX,
        component('BuildingShape', 'properties', 'baseElevationM', 'maximum'),
      ],
      [0, component('BuildingShape', 'properties', 'groundLevelElevationM', 'minimum')],
      [
        shared.ELEVATION_M_MAX,
        component('BuildingShape', 'properties', 'groundLevelElevationM', 'maximum'),
      ],
      [-shared.ELEVATION_M_MAX, component('BuildingShape', 'properties', 'drawOffsetM', 'minimum')],
      [
        shared.BASE_ELEVATION_M_MAX,
        component('BuildingShape', 'properties', 'drawOffsetM', 'maximum'),
      ],
      [
        shared.ELEVATION_M_MAX,
        component('Georeference', 'properties', 'anchor', 'properties', 'heightM', 'maximum'),
      ],
      [
        shared.ELEMENT_LINK_KEYS_QUERY_MAX,
        parameter('/v1/projects/{projectId}/models/{modelId}/element-links', 'get', 'keys')[
          'maxLength'
        ],
      ],
      [
        shared.MODULE_SUMMARY_MAX_LINES,
        component('ModuleSummary', 'properties', 'lines', 'maxItems'),
      ],
      [
        shared.FACT_DIMENSION_VALUES_MAX,
        component(
          'Dimensions',
          'properties',
          'dimensions',
          'items',
          'properties',
          'values',
          'maxItems',
        ),
      ],
      [
        shared.FACT_METRIC_MAX,
        parameter('/v1/projects/{projectId}/trips/series', 'get', 'metric')['maxLength'],
      ],
      [
        shared.MATERIAL_STATUS_MAX,
        parameter('/v1/projects/{projectId}/materials', 'get', 'status')['maxLength'],
      ],
      [
        shared.MATERIAL_CELL_TEXT_MAX,
        component(
          'MaterialHistoryItem',
          'properties',
          'changedFields',
          'additionalProperties',
          'properties',
          'before',
          'maxLength',
        ),
      ],
      [shared.CAMERA_DISPLAY_ORDER_MAX, at(camera, 'properties', 'displayOrder', 'maximum')],
      [shared.MAX_PAGE_LIMIT, at(openapi.components, 'parameters', 'limit', 'schema', 'maximum')],
      [
        shared.DEFAULT_PAGE_LIMIT,
        at(openapi.components, 'parameters', 'limit', 'schema', 'default'),
      ],
    ];
    for (const [ours, theirs] of pairs) {
      expect(typeof ours).toBe('number');
      expect(ours).toBe(theirs);
    }
  });
});

describe('client timings (P2-36a, 06 section 8.5)', () => {
  it('accepts the example of the YAML and refuses it with an unknown field', () => {
    const body = example('POST /v1/client-timings request');
    strictCase(shared.clientTimingsBodySchema, body);
    const mark = (body['marks'] as Json[])[1] as Json;
    strictCase(shared.clientTimingMarkSchema, mark);
  });

  it('keeps the marks, the enums and the required fields equal to the YAML', () => {
    expect([...shared.CLIENT_TIMING_MARKS]).toEqual(
      enumOf('ClientTimingMark', 'properties', 'mark'),
    );
    expect([...shared.CLIENT_TIMING_CACHES]).toEqual(
      enumOf('ClientTimingMark', 'properties', 'cache'),
    );
    expect([...shared.CLIENT_TIMING_NETWORKS]).toEqual(
      enumOf('ClientTimingMark', 'properties', 'network'),
    );
    expect([...shared.CLIENT_TIMING_DEVICES]).toEqual(
      enumOf('ClientTimingMark', 'properties', 'device'),
    );
    expect(component('ClientTimingMark', 'properties', 'delivery', '$ref')).toBe(
      '#/components/schemas/ModelDelivery',
    );
    expect([...(component('ClientTimingMark', 'required') as string[])].sort()).toEqual([
      'app',
      'cache',
      'delivery',
      'device',
      'mark',
      'ms',
      'network',
    ]);
    expect(Object.keys(component('ClientTimingMark', 'properties') as Json).sort()).toEqual(
      Object.keys(shared.clientTimingMarkSchema.shape).sort(),
    );
    expect(component('ClientTimingsBody', 'properties', 'marks', 'maxItems')).toBe(
      shared.CLIENT_TIMINGS_MAX_MARKS,
    );
    expect(bodySchema('/v1/client-timings', 'post')).toEqual({
      $ref: '#/components/schemas/ClientTimingsBody',
    });
  });

  it('holds every number to the bound of the YAML', () => {
    const bounds: [string, number, number][] = [
      ['ms', 0, shared.CLIENT_TIMING_MAX_MS],
      ['bytes', 0, shared.CLIENT_TIMING_MAX_BYTES],
      ['fps', 0, shared.CLIENT_TIMING_MAX_FPS],
      ['usedMemoryMb', 0, shared.CLIENT_TIMING_MAX_MEMORY_MB],
      ['quality', 0, 1],
      ['resourceVersion', 1, shared.CLIENT_TIMING_MAX_RESOURCE_VERSION],
    ];
    const base = (example('POST /v1/client-timings request')['marks'] as Json[])[1] as Json;
    for (const [field, min, max] of bounds) {
      expect(component('ClientTimingMark', 'properties', field, 'minimum'), field).toBe(min);
      expect(component('ClientTimingMark', 'properties', field, 'maximum'), field).toBe(max);
      accepts(shared.clientTimingMarkSchema, { ...base, [field]: min });
      accepts(shared.clientTimingMarkSchema, { ...base, [field]: max });
      refuses(shared.clientTimingMarkSchema, { ...base, [field]: min - 1 });
      refuses(shared.clientTimingMarkSchema, { ...base, [field]: max + 1 });
    }
    refuses(shared.clientTimingMarkSchema, { ...base, ms: 1.5 });
    // The build stamp (Q719): the package version, and optionally the commit; nothing else.
    for (const app of ['0.0.0', '1.4.0+3f999ed', `99999.99999.99999+${'f'.repeat(40)}`]) {
      accepts(shared.clientTimingMarkSchema, { ...base, app });
    }
    for (const app of [
      '1.4',
      '1.4.0-beta',
      '1.4.0+3f999e',
      '1.4.0+3F999ED',
      `1.4.0+${'a'.repeat(41)}`,
      '123456.0.0',
      'audit.write_failed',
      'nexus.migrate.failed',
    ]) {
      refuses(shared.clientTimingMarkSchema, { ...base, app });
    }
    expect(component('ClientTimingMark', 'properties', 'app', 'pattern')).toBe(
      shared.CLIENT_TIMING_APP_PATTERN.source,
    );
  });
});
