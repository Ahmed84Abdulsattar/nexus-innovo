import 'reflect-metadata';
import { configResponseSchema, meResponseSchema, PERMISSION_KEYS } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { createTestApp, storedConfig, storedProfiles, type TestApp } from './helpers/auth.js';
import { scanHandlers } from './helpers/routes.js';

const ALICE = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const BOB = 'aaaaaaaa-0000-4000-8000-0000000000b2';
const P1 = 'cccccccc-0000-4000-8000-000000000001';
const P2 = 'cccccccc-0000-4000-8000-000000000002';

// Short name on purpose: the web no-secrets scan flags `ARCGIS_API_KEY: <8+ chars>` assignments.
const KEY = 'AAPK-test-key-not-real';
const OTHER_SECRET = 'datoms-secret-token-value';

describe('GET /v1/me', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    // Roles limited to their projects, the mechanism ADR 0024 keeps; open visibility is the last test.
    t.directory.usePerProjectAccess();
    t.directory.assignUserRole(ALICE, 'site_user');
    t.directory.grantProjectToUser(ALICE, P1);
    t.directory.assignUserRole(BOB, 'admin');
    storedProfiles.set(t.directory.ensureUser(ALICE).id, {
      name: 'Alice A',
      email: 'alice@innovo.example',
    });
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('is registered as @AnySignedIn', () => {
    const h = scanHandlers(t.app).find((x) => x.path === '/v1/me' || x.path === '/me');
    expect(h?.policy.kind).toBe('any-signed-in');
  });

  it('returns 401 without a token', async () => {
    const res = await t.get('/v1/me');
    expect(res.statusCode).toBe(401);
    expect(String(res.headers['content-type'])).toContain('application/problem+json');
  });

  it('returns 403 for a deactivated user', async () => {
    const oid = 'aaaaaaaa-0000-4000-8000-0000000000c3';
    t.directory.assignUserRole(oid, 'admin');
    t.directory.setActive(oid, false);
    expect((await t.get('/v1/me', await t.token({ claims: { oid } }))).statusCode).toBe(403);
  });

  it('returns the caller own id, profile, roles, permissions and project scope, and nothing else', async () => {
    const res = await t.get('/v1/me', await t.token({ claims: { oid: ALICE } }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = meResponseSchema.parse(res.json());
    expect(Object.keys(res.json() as object).sort()).toEqual([
      'email',
      'id',
      'name',
      'permissions',
      'projectScope',
      'roles',
    ]);
    expect(body).toEqual({
      id: t.directory.ensureUser(ALICE).id,
      name: 'Alice A',
      email: 'alice@innovo.example',
      roles: ['site_user'],
      permissions: [
        'asset.read',
        'data_issue.report', // migration 0021 (ADR 0016): every role may report
        'events.read',
        'portfolio.read',
        'project.read',
        'telemetry.history',
      ],
      projectScope: { all: false, projectIds: [P1] },
    });
  });

  it('returns null name and email when none is stored', async () => {
    const res = await t.get('/v1/me', await t.token({ claims: { oid: BOB } }));
    const body = meResponseSchema.parse(res.json());
    expect(body.name).toBeNull();
    expect(body.email).toBeNull();
  });

  it('an all-projects role gets all=true and an empty list', async () => {
    const res = await t.get('/v1/me', await t.token({ claims: { oid: BOB } }));
    const body = meResponseSchema.parse(res.json());
    expect(body.roles).toEqual(['admin']);
    expect(body.permissions).toEqual([...PERMISSION_KEYS].sort());
    expect(body.projectScope).toEqual({ all: true, projectIds: [] });
  });

  it("never shows another user's data (scope and profile)", async () => {
    t.directory.grantProjectToUser(BOB, P2); // ignored for an all-projects role, but must not reach Alice
    const alice = meResponseSchema.parse(
      (await t.get('/v1/me', await t.token({ claims: { oid: ALICE } }))).json(),
    );
    expect(alice.projectScope.projectIds).not.toContain(P2);
    expect(JSON.stringify(alice)).not.toContain('admin');
  });

  it('has no project route to scope: a project id in the query string changes nothing', async () => {
    const res = await t.get(`/v1/me?projectId=${P2}`, await t.token({ claims: { oid: ALICE } }));
    expect(meResponseSchema.parse(res.json()).projectScope.projectIds).toEqual([P1]);
  });

  it('open visibility (ADR 0024): a non-admin role has all projects, and a user with no role is a viewer', async () => {
    t.directory.useOpenVisibility();
    try {
      const alice = meResponseSchema.parse(
        (await t.get('/v1/me', await t.token({ claims: { oid: ALICE } }))).json(),
      );
      expect(alice.roles).toEqual(['site_user']);
      expect(alice.projectScope).toEqual({ all: true, projectIds: [] });
      expect(alice.permissions).not.toContain('admin.projects.manage');

      const nobody = meResponseSchema.parse(
        (
          await t.get(
            '/v1/me',
            await t.token({ claims: { oid: 'aaaaaaaa-0000-4000-8000-0000000000c9' } }),
          )
        ).json(),
      );
      expect(nobody.roles).toEqual(['viewer']);
      expect(nobody.permissions).toEqual([
        'asset.read',
        'data_issue.report',
        'portfolio.read',
        'project.read',
      ]);
      expect(nobody.projectScope).toEqual({ all: true, projectIds: [] });
    } finally {
      t.directory.usePerProjectAccess();
    }
  });
});

describe('GET /v1/config', () => {
  describe('with a key configured', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp({
        env: {
          ARCGIS_API_KEY: KEY,
          // Look-alike secrets that must never be echoed (the app does not read these names).
          DATOMS_API_TOKEN: OTHER_SECRET,
          AZURE_STORAGE_KEY: OTHER_SECRET,
        },
      });
      t.directory.assignUserRole(ALICE, 'viewer');
    });
    afterAll(async () => {
      await t.app.close();
    });

    it('is registered as @AnySignedIn', () => {
      const h = scanHandlers(t.app).find((x) => x.path === '/v1/config' || x.path === '/config');
      expect(h?.policy.kind).toBe('any-signed-in');
    });

    it('returns 401 without a token', async () => {
      expect((await t.get('/v1/config')).statusCode).toBe(401);
    });

    it('returns 403 for a deactivated user', async () => {
      const oid = 'aaaaaaaa-0000-4000-8000-0000000000d4';
      t.directory.setActive(oid, false);
      expect((await t.get('/v1/config', await t.token({ claims: { oid } }))).statusCode).toBe(403);
    });

    it('serves the ArcGIS key to any signed-in user, never cached', async () => {
      const res = await t.get('/v1/config', await t.token({ claims: { oid: ALICE } }));
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const body = configResponseSchema.parse(res.json());
      expect(body.arcgis.apiKey).toBe(KEY);
    });

    it('also answers a user without any role (any signed-in user)', async () => {
      const res = await t.get(
        '/v1/config',
        await t.token({ claims: { oid: 'aaaaaaaa-0000-4000-8000-0000000000e5' } }),
      );
      expect(res.statusCode).toBe(200);
    });

    it('returns only allow-listed keys and no other env value or secret', async () => {
      const res = await t.get('/v1/config', await t.token({ claims: { oid: ALICE } }));
      const json = res.json() as Record<string, Record<string, unknown>>;
      expect(Object.keys(json).sort()).toEqual(['arcgis', 'enums', 'featureFlags']);
      expect(Object.keys(json['arcgis']!).sort()).toEqual([
        'apiKey',
        'basemaps',
        'buildingShapes',
        'extent',
        'initialView',
      ]);
      expect(Object.keys(json['arcgis']!['buildingShapes'] as object).sort()).toEqual([
        'portfolioMaxProjects',
        'portfolioMinScale',
      ]);
      expect(Object.keys(json['enums']!).sort()).toEqual(['displayStatuses', 'projectStates']);

      const text = res.body;
      expect(text).not.toContain(OTHER_SECRET);
      expect(text).not.toContain(t.config.database.url);
      for (const forbidden of [
        t.config.auth.tenantId,
        t.config.auth.webClientId,
        ...t.config.auth.audiences,
        'postgres://',
        'DATABASE_URL',
      ])
        expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
      // The key appears exactly once, in arcgis.apiKey.
      expect(text.split(KEY)).toHaveLength(2);
    });

    it('gets enums and flags from data, labels made from the keys', async () => {
      storedConfig.displayStatusKeys = ['maintenance', 'running'];
      const body = configResponseSchema.parse(
        (await t.get('/v1/config', await t.token({ claims: { oid: ALICE } }))).json(),
      );
      expect(body.featureFlags).toEqual({ 'project.weather': false, 'explorer.csv_export': true });
      expect(body.enums.displayStatuses).toEqual([
        { key: 'maintenance', label: 'Maintenance' },
        { key: 'running', label: 'Running' },
        { key: 'unknown', label: 'Unknown' },
      ]);
      expect(body.enums.projectStates.map((s) => s.key)).toContain('central_store');
      expect(body.enums.projectStates.find((s) => s.key === 'central_store')?.label).toBe(
        'Central store',
      );
      storedConfig.displayStatusKeys = ['running', 'idle'];
    });

    it('returns the UAE extent and basemap ids', async () => {
      const body = configResponseSchema.parse(
        (await t.get('/v1/config', await t.token({ claims: { oid: ALICE } }))).json(),
      );
      expect(body.arcgis.basemaps.map2d).toBe('arcgis/light-gray');
      expect(body.arcgis.extent.xmin).toBeLessThan(body.arcgis.initialView.longitude);
      expect(body.arcgis.extent.xmax).toBeGreaterThan(body.arcgis.initialView.longitude);
      expect(body.arcgis.extent.ymin).toBeLessThan(body.arcgis.initialView.latitude);
      expect(body.arcgis.extent.ymax).toBeGreaterThan(body.arcgis.initialView.latitude);
    });
  });

  // P2-48a: the building shape settings. An addition: every phase 1 field is still there (the tests above).
  describe('arcgis.buildingShapes', () => {
    it('gives the defaults when the environment sets nothing', async () => {
      const t = await createTestApp({ env: { ARCGIS_API_KEY: '' } });
      try {
        const body = configResponseSchema.parse(
          (await t.get('/v1/config', await t.token())).json(),
        );
        expect(body.arcgis.buildingShapes).toEqual({
          portfolioMinScale: 10000,
          portfolioMaxProjects: 4,
        });
      } finally {
        await t.app.close();
      }
    });

    it('gives the numbers of the environment', async () => {
      const t = await createTestApp({
        env: { MAP_BUILDING_SHAPES_MIN_SCALE: '25000', MAP_BUILDING_SHAPES_MAX_PROJECTS: '7' },
      });
      try {
        const body = configResponseSchema.parse(
          (await t.get('/v1/config', await t.token())).json(),
        );
        expect(body.arcgis.buildingShapes).toEqual({
          portfolioMinScale: 25000,
          portfolioMaxProjects: 7,
        });
      } finally {
        await t.app.close();
      }
    });
  });

  describe('without a key', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp({ env: { ARCGIS_API_KEY: '' } });
    });
    afterAll(async () => {
      await t.app.close();
    });

    it('returns an empty key (the web shows "Map key not configured")', async () => {
      const res = await t.get('/v1/config', await t.token());
      expect(res.statusCode).toBe(200);
      expect(configResponseSchema.parse(res.json()).arcgis.apiKey).toBe('');
    });
  });

  it('treats a blank or whitespace key as not configured', () => {
    const base = {
      APP_ENV: 'local',
      ENTRA_TENANT_ID: '11111111-2222-4333-8444-555555555555',
      ENTRA_API_CLIENT_ID: '99999999-8888-4777-8666-555555555555',
      ENTRA_WEB_CLIENT_ID: '77777777-6666-4555-8444-333333333333',
      ENTRA_API_AUDIENCE: 'api://nexus-api',
      DATABASE_URL: 'postgres://x@127.0.0.1:1/x',
    };
    expect(loadConfig({ ...base, ARCGIS_API_KEY: '' }).arcgis.apiKey).toBeUndefined();
    expect(loadConfig({ ...base, ARCGIS_API_KEY: '   ' }).arcgis.apiKey).toBeUndefined();
    expect(loadConfig(base).arcgis.apiKey).toBeUndefined();
    expect(loadConfig({ ...base, ARCGIS_API_KEY: ' k ' }).arcgis.apiKey).toBe('k');
  });

  it('reads the building shape settings: defaults, blank as unset, and no value outside the contract', () => {
    const base = {
      APP_ENV: 'local',
      ENTRA_TENANT_ID: '11111111-2222-4333-8444-555555555555',
      ENTRA_API_CLIENT_ID: '99999999-8888-4777-8666-555555555555',
      ENTRA_WEB_CLIENT_ID: '77777777-6666-4555-8444-333333333333',
      ENTRA_API_AUDIENCE: 'api://nexus-api',
      DATABASE_URL: 'postgres://x@127.0.0.1:1/x',
    };
    const DEFAULTS = { portfolioMinScale: 10000, portfolioMaxProjects: 4 };
    expect(loadConfig(base).arcgis.buildingShapes).toEqual(DEFAULTS);
    expect(
      loadConfig({
        ...base,
        MAP_BUILDING_SHAPES_MIN_SCALE: '',
        MAP_BUILDING_SHAPES_MAX_PROJECTS: '',
      }).arcgis.buildingShapes,
    ).toEqual(DEFAULTS);
    expect(
      loadConfig({
        ...base,
        MAP_BUILDING_SHAPES_MIN_SCALE: '500',
        MAP_BUILDING_SHAPES_MAX_PROJECTS: '20',
      }).arcgis.buildingShapes,
    ).toEqual({ portfolioMinScale: 500, portfolioMaxProjects: 20 });
    // Never clipped: a value outside the bounds, or one that is not a whole number, stops the start.
    for (const bad of [
      { MAP_BUILDING_SHAPES_MIN_SCALE: '499' },
      { MAP_BUILDING_SHAPES_MIN_SCALE: '1000001' },
      { MAP_BUILDING_SHAPES_MIN_SCALE: '10000.5' },
      { MAP_BUILDING_SHAPES_MIN_SCALE: 'near' },
      { MAP_BUILDING_SHAPES_MAX_PROJECTS: '0' },
      { MAP_BUILDING_SHAPES_MAX_PROJECTS: '21' },
    ]) {
      expect(() => loadConfig({ ...base, ...bad }), JSON.stringify(bad)).toThrow();
    }
  });
});
