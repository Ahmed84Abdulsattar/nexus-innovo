import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { eventPageSchema, PERMISSION_KEYS, type EventItem, type EventPage } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessContext } from '../src/common/auth/access-context.js';
import type { AuthPrincipal } from '../src/common/auth/request.js';
import { EventsService } from '../src/modules/events/events.service.js';
import {
  A,
  B,
  C,
  DAY,
  HOUR,
  NO_SUCH,
  R,
  createEventsFixture,
  type EventsFixture,
  type StoredEvent,
} from './helpers/events-fixture.js';

/**
 * D21-04a: GET /v1/events and GET /v1/assets/{assetId}/events (ADR 0015 section 5, docs/08 section 4, docs/10).
 * The scope matrix of the plan (docs/sprints/D21-events.md section 3): asset X in A until T then in B, events before,
 * after and exactly at T (half-open), an asset with no project, an asset assigned after its events, a retired
 * project, site events of A and B, and an unresolved event; each user sees exactly the expected set and the project
 * returned is always one of the caller's projects.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('events API, read side (PostgreSQL)', () => {
  let f: EventsFixture;
  let T: Date;
  const ids: Record<string, StoredEvent> = {};
  let X = '';
  let Y = '';
  let Z = '';
  let W = '';
  /** The matrix window: every matrix event, none of the redaction events below. */
  let matrix = '';

  const page = (res: { statusCode: number; body: string }): EventPage => {
    expect(res.statusCode, res.body).toBe(200);
    return eventPageSchema.parse(JSON.parse(res.body));
  };
  const names = (items: EventItem[]): string[] =>
    items
      .map((i) => Object.keys(ids).find((k) => ids[k]?.id === i.id) ?? `?${i.externalId}`)
      .sort();
  const bodyOf = (res: { body: string }): Record<string, unknown> => {
    const body = JSON.parse(res.body) as Record<string, unknown>;
    delete body['correlationId'];
    return body;
  };

  beforeAll(async () => {
    f = await createEventsFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    const now = f.now.getTime();
    T = new Date(now - 3 * DAY);
    X = await f.addAsset({ project: A, name: 'DG moved' });
    await f.moveAsset(X, A, B, T);
    ids['e1'] = await f.addEvent({ at: new Date(T.getTime() - HOUR), asset: X, category: 'fault' });
    ids['e3'] = await f.addEvent({
      at: new Date(T.getTime() - 1),
      asset: X,
      category: 'violation',
    });
    ids['e2'] = await f.addEvent({
      at: T,
      asset: X,
      category: 'violation',
      trigger: 'revocation',
    });
    ids['e4'] = await f.addEvent({
      at: new Date(T.getTime() + HOUR),
      asset: X,
      category: 'activity',
    });
    Y = await f.addAsset({ project: null, name: 'DG nowhere' });
    ids['e5'] = await f.addEvent({ at: new Date(now - 2 * DAY), asset: Y });
    // Assigned after its events: the first period starts at least(created_at, first_seen_at), 10 days ago.
    Z = await f.addAsset({ project: null, name: 'DG late', createdAgo: 10 });
    ids['e6'] = await f.addEvent({
      at: new Date(now - 5 * DAY),
      asset: Z,
      category: 'maintenance',
    });
    await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [Z, C]);
    W = await f.addAsset({ project: R, name: 'DG retired' });
    ids['e7'] = await f.addEvent({ at: new Date(now - DAY), asset: W });
    await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);
    ids['e8'] = await f.addEvent({ at: new Date(now - DAY), project: A, category: 'fault' });
    // A site event of B; the site link was unlinked later (the event keeps the project it was stored with).
    ids['e9'] = await f.addEvent({
      at: new Date(now - 2 * DAY),
      project: B,
      category: 'inspection',
      trigger: 'escalation',
      message: '',
    });
    ids['e10'] = await f.addEvent({ at: new Date(now - DAY) }); // unresolved: no asset, no project
    matrix = `from=${new Date(now - 5 * DAY - HOUR).toISOString()}&to=${new Date(now + HOUR).toISOString()}`;
  }, 180_000);
  afterAll(async () => {
    await f?.close();
  });

  const EXPECTED: Record<string, { sees: string[]; projects: Record<string, string | null> }> = {
    admin: {
      sees: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'],
      projects: { e1: A, e3: A, e2: B, e4: B, e5: null, e6: C, e7: R, e8: A, e9: B },
    },
    leadership: {
      sees: ['e1', 'e2', 'e3', 'e4', 'e6', 'e8', 'e9'],
      projects: { e1: A, e3: A, e2: B, e4: B, e6: C, e8: A, e9: B },
    },
    project_manager: {
      sees: ['e1', 'e3', 'e6', 'e8'],
      projects: { e1: A, e3: A, e6: C, e8: A },
    },
    site_user: {
      sees: ['e2', 'e4', 'e6', 'e9'],
      projects: { e2: B, e4: B, e6: C, e9: B },
    },
  };

  describe('the scope matrix', () => {
    it.each(Object.keys(EXPECTED))(
      '%s sees exactly the expected events, each with its in-scope project',
      async (user) => {
        const res = page(await f.get(`/v1/events?${matrix}&limit=200`, user));
        const expected = EXPECTED[user] as (typeof EXPECTED)[string];
        expect(names(res.items)).toEqual(expected.sees);
        for (const item of res.items) {
          const name = names([item])[0] as string;
          expect(item.project?.id ?? null, name).toBe(expected.projects[name]);
        }
      },
    );

    it('splits the moved asset at the move instant (half-open): T itself belongs to the new project', async () => {
      const pm = page(await f.get(`/v1/events?assetId=${X}&${matrix}`, 'project_manager'));
      expect(names(pm.items)).toEqual(['e1', 'e3']);
      const su = page(await f.get(`/v1/events?assetId=${X}&${matrix}`, 'site_user'));
      expect(names(su.items)).toEqual(['e2', 'e4']);
    });

    it('never returns an unresolved event, to anybody', async () => {
      for (const user of Object.keys(EXPECTED)) {
        const res = page(await f.get(`/v1/events?${matrix}&limit=200`, user));
        expect(res.items.map((i) => i.id)).not.toContain(ids['e10']?.id);
      }
    });

    describe('callers without a dev user (the service with a hand-made access context)', () => {
      const ctx = (over: Partial<AccessContext>): AuthPrincipal => ({
        oid: 'x',
        userId: '00000000-0000-4000-8000-0000000000ff',
        access: {
          userId: '00000000-0000-4000-8000-0000000000ff',
          roles: [],
          permissions: new Set(['events.read']),
          allProjects: false,
          projectIds: new Set<string>(),
          ...over,
        },
      });
      const list = async (auth: AuthPrincipal): Promise<string[]> => {
        const service = f.app.get(EventsService);
        const res = await service.list(
          auth,
          {},
          {
            limit: 200,
            from: new Date(f.now.getTime() - 5 * DAY - HOUR).toISOString(),
            to: new Date(f.now.getTime() + HOUR).toISOString(),
          },
        );
        return names(res.items);
      };

      it('a user of A only', async () => {
        expect(await list(ctx({ projectIds: new Set([A]) }))).toEqual(['e1', 'e3', 'e8']);
      });

      it('a user of B only', async () => {
        expect(await list(ctx({ projectIds: new Set([B]) }))).toEqual(['e2', 'e4', 'e9']);
      });

      it('a user of A and B sees both sides of the move, each with its own project', async () => {
        const service = f.app.get(EventsService);
        const res = await service.list(
          ctx({ projectIds: new Set([A, B]) }),
          {},
          {
            limit: 200,
            from: new Date(f.now.getTime() - 5 * DAY - HOUR).toISOString(),
            to: new Date(f.now.getTime() + HOUR).toISOString(),
          },
        );
        expect(names(res.items)).toEqual(['e1', 'e2', 'e3', 'e4', 'e8', 'e9']);
        for (const i of res.items) expect([A, B]).toContain(i.project?.id);
      });

      it('a scoped admin (admin.projects.manage, project A only): no retired projects, no unassigned time', async () => {
        const all = new Set(PERMISSION_KEYS);
        expect(
          await list(ctx({ roles: ['admin'], permissions: all, projectIds: new Set([A, R]) })),
        ).toEqual(['e1', 'e3', 'e8']);
      });

      it('a user with no projects sees nothing', async () => {
        expect(await list(ctx({}))).toEqual([]);
      });
    });
  });

  describe('errors: 401, 403 and one 404 body', () => {
    it('401 without a token, 403 for the viewer (no events.read), on both routes', async () => {
      for (const url of ['/v1/events', `/v1/assets/${X}/events`]) {
        expect((await f.get(url, null)).statusCode, url).toBe(401);
        const viewer = await f.get(url, 'viewer');
        expect(viewer.statusCode, url).toBe(403);
        expect(viewer.body).not.toContain(ids['e1']?.id);
      }
    });

    it('projectId out of scope, unknown or retired (non-admin) is 404 with the same body', async () => {
      const outOfScope = await f.get(`/v1/events?projectId=${B}`, 'project_manager');
      const unknown = await f.get(`/v1/events?projectId=${NO_SUCH}`, 'project_manager');
      const retired = await f.get(`/v1/events?projectId=${R}`, 'project_manager');
      for (const res of [outOfScope, unknown, retired]) {
        expect(res.statusCode).toBe(404);
        expect(res.headers['content-type']).toContain('application/problem+json');
      }
      expect(bodyOf(outOfScope)).toEqual(bodyOf(unknown));
      expect(bodyOf(retired)).toEqual(bodyOf(unknown));
      // Leadership sees all projects, but not a retired one.
      expect((await f.get(`/v1/events?projectId=${R}`, 'leadership')).statusCode).toBe(404);
      // The all-projects admin reads the retired project's events.
      expect(
        names(page(await f.get(`/v1/events?projectId=${R}&${matrix}`, 'admin')).items),
      ).toEqual(['e7']);
    });

    it('an invisible, unknown or malformed asset is 404 with the same body on both routes', async () => {
      const bodies = [
        await f.get(`/v1/events?assetId=${Y}`, 'project_manager'), // no project: admin only
        await f.get(`/v1/events?assetId=${NO_SUCH}`, 'project_manager'),
        await f.get(`/v1/events?assetId=${W}`, 'project_manager'), // only a retired project's period
        await f.get(`/v1/assets/${Y}/events`, 'leadership'),
        await f.get(`/v1/assets/${NO_SUCH}/events`, 'project_manager'),
        await f.get(`/v1/assets/not-a-uuid/events`, 'project_manager'),
      ];
      for (const res of bodies) expect(res.statusCode, res.body).toBe(404);
      for (const res of bodies) expect(bodyOf(res)).toEqual(bodyOf(bodies[0] as never));
    });
  });

  describe('GET /v1/assets/{assetId}/events', () => {
    it.each([
      ['admin', ['e1', 'e2', 'e3', 'e4']],
      ['leadership', ['e1', 'e2', 'e3', 'e4']],
      ['project_manager', ['e1', 'e3']],
      ['site_user', ['e2', 'e4']],
    ])('%s gets the moved asset events of its own periods only', async (user, expected) => {
      const res = page(await f.get(`/v1/assets/${X}/events?${matrix}`, user));
      expect(names(res.items)).toEqual(expected);
    });

    it('an all-projects admin opens an unassigned asset (no project returned) and a retired project asset', async () => {
      const y = page(await f.get(`/v1/assets/${Y}/events?${matrix}`, 'admin'));
      expect(names(y.items)).toEqual(['e5']);
      expect(y.items[0]?.project).toBeNull();
      expect(y.items[0]?.asset?.id).toBe(Y);
      expect(names(page(await f.get(`/v1/assets/${W}/events?${matrix}`, 'admin')).items)).toEqual([
        'e7',
      ]);
    });

    it('a first assignment after the events: the first project sees them', async () => {
      const res = page(await f.get(`/v1/assets/${Z}/events?${matrix}`, 'site_user'));
      expect(names(res.items)).toEqual(['e6']);
      expect(res.items[0]?.project?.id).toBe(C);
    });

    it('takes no projectId or assetId (422)', async () => {
      expect((await f.get(`/v1/assets/${X}/events?projectId=${A}`)).statusCode).toBe(422);
    });
  });

  describe('filters', () => {
    it('project filter: only that project, site events included', async () => {
      const res = page(await f.get(`/v1/events?projectId=${A}&${matrix}`, 'project_manager'));
      expect(names(res.items)).toEqual(['e1', 'e3', 'e8']);
      const both = page(await f.get(`/v1/events?projectId=${A}&assetId=${X}&${matrix}`, 'admin'));
      expect(names(both.items)).toEqual(['e1', 'e3']);
    });

    it('category: exact match, a comma list, unknown values raw, injection-looking text is plain text', async () => {
      const get = async (q: string) =>
        names(page(await f.get(`/v1/events?${matrix}&category=${q}`)).items);
      expect(await get('fault')).toEqual(['e1', 'e5', 'e7', 'e8']);
      expect(await get('Fault')).toEqual([]);
      expect(await get('fault,violation')).toEqual(['e1', 'e2', 'e3', 'e5', 'e7', 'e8']);
      expect(await get(encodeURIComponent("x' OR '1'='1"))).toEqual([]);
      const inspection = page(await f.get(`/v1/events?${matrix}&category=inspection`)).items[0];
      expect(inspection?.category).toBe('inspection');
      expect(inspection?.triggerType).toBe('escalation');
    });

    it('422 for a bad category list, window or limit', async () => {
      const now = f.now.getTime();
      const iso = (t: number) => new Date(t).toISOString();
      const bad = [
        `category=${Array.from({ length: 11 }, (_, i) => `c${i}`).join(',')}`,
        'category=fault,,violation',
        `category=${'x'.repeat(65)}`,
        `from=${iso(now)}&to=${iso(now - DAY)}`,
        `from=${iso(now)}&to=${iso(now)}`,
        `from=${iso(now - 93 * DAY)}&to=${iso(now)}`,
        'from=1999-12-31T00:00:00Z&to=2000-01-02T00:00:00Z',
        'to=2000-01-03T00:00:00Z', // the default window would start in 1999
        'to=2101-01-02T00:00:00Z',
        'from=yesterday',
        'limit=0',
        'limit=201',
        'unread=yes',
        'projectId=not-a-uuid',
      ];
      for (const q of bad) {
        const res = await f.get(`/v1/events?${q}`);
        expect(res.statusCode, q).toBe(422);
      }
      expect(
        (await f.get(`/v1/events?from=${iso(now - 92 * DAY)}&to=${iso(now)}`)).statusCode,
      ).toBe(200);
    });

    it('defaults to the last 7 days and says which window it read', async () => {
      const res = page(await f.get('/v1/events'));
      const span = Date.parse(res.window.to) - Date.parse(res.window.from);
      expect(span).toBe(7 * DAY);
      expect(Math.abs(Date.parse(res.window.to) - Date.now())).toBeLessThan(60_000);
    });
  });

  describe('keyset paging', () => {
    it('walks every event once, newest first, with a cursor bound to the filters', async () => {
      const seen: EventItem[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const url: string = `/v1/events?${matrix}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
        const res = page(await f.get(url));
        seen.push(...res.items);
        cursor = res.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 20);
      expect(names(seen)).toEqual(EXPECTED['admin']?.sees);
      const times = seen.map((i) => i.occurredAt);
      expect([...times].sort().reverse()).toEqual(times);
      expect(new Set(seen.map((i) => i.id)).size).toBe(seen.length);
    });

    it('keeps the default window between pages', async () => {
      const first = page(await f.get('/v1/events?limit=1'));
      expect(first.nextCursor).not.toBeNull();
      const second = page(await f.get(`/v1/events?limit=1&cursor=${first.nextCursor}`));
      expect(second.window).toEqual(first.window);
    });

    it('422 for a cursor used with other filters, a tampered or a malformed cursor', async () => {
      const first = page(await f.get(`/v1/events?${matrix}&limit=1`));
      const cursor = first.nextCursor as string;
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Record<
        string,
        string
      >;
      const reencode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const cases = [
        `/v1/events?${matrix}&limit=1&category=fault&cursor=${cursor}`,
        `/v1/events?${matrix}&limit=1&projectId=${A}&cursor=${cursor}`,
        `/v1/events?${matrix}&limit=1&unread=true&cursor=${cursor}`,
        `/v1/events?limit=1&from=${new Date(f.now.getTime() - DAY).toISOString()}&cursor=${cursor}`,
        `/v1/assets/${X}/events?${matrix}&limit=1&cursor=${cursor}`,
        `/v1/events?${matrix}&limit=1&cursor=${reencode({ ...decoded, h: '0000000000000000' })}`,
        `/v1/events?${matrix}&limit=1&cursor=${reencode({ ...decoded, a: '2026-02-31T00:00:00.000000Z' })}`,
        `/v1/events?${matrix}&limit=1&cursor=${reencode({ ...decoded, i: "1' OR 1=1" })}`,
        `/v1/events?${matrix}&limit=1&cursor=${reencode({ ...decoded, extra: 1 })}`,
        `/v1/events?${matrix}&limit=1&cursor=not-base64-json`,
      ];
      for (const url of cases) expect((await f.get(url)).statusCode, url).toBe(422);
    });
  });

  describe('the item, as stored', () => {
    it('returns every field of an asset event and of a site event; "" stays ""', async () => {
      const res = page(await f.get(`/v1/events?${matrix}&limit=200`));
      const e1 = res.items.find((i) => i.id === ids['e1']?.id) as EventItem;
      expect(e1).toMatchObject({
        externalId: ids['e1']?.externalId,
        sourceSystem: 'datoms',
        occurredAt: ids['e1']?.occurredAt,
        recordedAt: new Date(T.getTime() - HOUR).toISOString(),
        category: 'fault',
        triggerType: 'violation',
        entityType: 'asset',
        asset: { id: X, name: 'DG moved' },
        project: { id: A, name: 'Sample project 01' },
        ruleTemplateName: 'Rule',
        message: 'Message',
        ruleParams: [],
        positionWithheld: false,
        messageWithheld: false,
        ruleNameWithheld: false,
        read: false,
      });
      expect(e1.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      const e9 = res.items.find((i) => i.id === ids['e9']?.id) as EventItem;
      expect(e9).toMatchObject({
        asset: null,
        entityType: 'site',
        message: '',
        project: { id: B },
      });
    });

    it('is never cached', async () => {
      for (const url of ['/v1/events', `/v1/assets/${X}/events`]) {
        expect((await f.get(url)).headers['cache-control']).toBe('no-store');
      }
    });
  });

  describe('rule parameters and location redaction at read (ADR 0015 section 7)', () => {
    // Events six days ago, outside the matrix window.
    let base = 0;
    let window = '';
    const at = (minutes: number) => new Date(base + minutes * 60_000);
    const LAT = { param: 'lat', value: 25.2048, operator: 'gt', threshold: 25, unit: 'deg' };
    const TEMP = { param: 'nx_temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' };
    const MODE = {
      param: 'nx_mode',
      value: 'auto',
      operator: 'eq',
      threshold: 'manual',
      unit: null,
    };
    const assets: Record<string, string> = {};
    const ev: Record<string, StoredEvent> = {};
    const item = async (key: string, user = 'admin'): Promise<EventItem> => {
      const res = page(await f.get(`/v1/events?${window}&limit=200`, user));
      const found = res.items.find((i) => i.id === ev[key]?.id);
      expect(found, key).toBeDefined();
      return found as EventItem;
    };

    beforeAll(async () => {
      base = f.now.getTime() - 6 * DAY;
      window = `from=${new Date(base - HOUR).toISOString()}&to=${new Date(base + 2 * HOUR).toISOString()}`;
      await f.admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit)
         VALUES ('datoms', 'DG Set', 'nx_temp', 'Coolant temperature', '°C'),
                ('datoms', 'Fuel Tank', 'nx_temp', 'Fuel temperature', '°C')`,
      );
      assets['reviewed'] = await f.addAsset({ project: A, name: 'DG reviewed' }); // 18
      assets['tank'] = await f.addAsset({
        project: A,
        name: 'Tank',
        typeId: '71',
        typeName: 'Fuel Tank',
      });
      assets['car'] = await f.addAsset({ project: A, name: 'Car', typeId: '67', typeName: 'Car' });
      assets['unreviewed'] = await f.addAsset({
        project: A,
        name: 'Pickup',
        typeId: '999',
        typeName: 'Pickup',
      });
      assets['nocat'] = await f.addAsset({
        project: A,
        name: 'Unknown',
        typeId: null,
        typeName: null,
      });
      const common = { ruleName: 'Geo rule' };
      ev['reviewed'] = await f.addEvent({
        at: at(1),
        asset: assets['reviewed'],
        ruleParams: [LAT, TEMP, MODE],
        message: 'Near 25.2048, 55.2708',
        ...common,
      });
      ev['tank'] = await f.addEvent({
        at: at(2),
        asset: assets['tank'],
        ruleParams: [TEMP, { ...TEMP, param: 'nx_other' }],
      });
      ev['car'] = await f.addEvent({
        at: at(3),
        asset: assets['car'],
        ruleParams: [LAT, TEMP, MODE],
        message: 'Engine hot',
        ...common,
      });
      ev['unreviewedCoords'] = await f.addEvent({
        at: at(4),
        asset: assets['unreviewed'],
        ruleParams: [TEMP],
        message: 'Truck at 25.2048, 55.2708',
        ruleName: 'Overheat',
      });
      ev['unreviewedPlain'] = await f.addEvent({
        at: at(5),
        asset: assets['unreviewed'],
        ruleParams: [TEMP],
        message: 'Engine hot',
        ruleName: 'Overheat',
      });
      ev['unreviewedLat'] = await f.addEvent({
        at: at(6),
        asset: assets['unreviewed'],
        ruleParams: [LAT, TEMP],
        message: 'Left the yard',
        ruleName: 'Fence',
      });
      ev['nocat'] = await f.addEvent({ at: at(7), asset: assets['nocat'], message: 'Engine hot' });
      ev['siteLat'] = await f.addEvent({
        at: at(8),
        project: A,
        ruleParams: [LAT],
        message: 'Gate',
      });
      ev['sitePlain'] = await f.addEvent({
        at: at(9),
        project: A,
        ruleParams: [TEMP],
        message: 'Generator fault',
      });
      ev['ingest'] = await f.addEvent({
        at: at(10),
        asset: assets['reviewed'],
        message: null,
        ruleName: null,
        payload: { redaction: { positionParamsRemoved: 1, messageWithheld: true } },
      });
      ev['junk'] = await f.addEvent({
        at: at(11),
        asset: assets['reviewed'],
        ruleParams: [
          {
            param: 'nx_temp',
            value: { nested: 1 },
            operator: 'x'.repeat(17),
            threshold: [1],
            unit: null,
          },
        ],
        message: 'ok',
      });
      ev['carEmpty'] = await f.addEvent({
        at: at(12),
        asset: assets['car'],
        ruleParams: [TEMP],
        message: '',
        ruleName: null,
      });
    });

    it('a reviewed category keeps everything, with the display name of its own source type', async () => {
      const i = await item('reviewed');
      expect(i.ruleParams.map((p) => p.param)).toEqual(['lat', 'nx_temp', 'nx_mode']);
      expect(i.ruleParams[1]).toEqual({
        param: 'nx_temp',
        displayName: 'Coolant temperature',
        value: 4.8,
        operator: 'gt',
        threshold: 4,
        unit: '°C',
      });
      expect(i.ruleParams[2]?.displayName).toBeNull(); // no dictionary row: the raw key
      expect(i.ruleParams[2]?.value).toBe('auto'); // text values of a shown category stay
      expect(i.message).toBe('Near 25.2048, 55.2708');
      expect(i.ruleTemplateName).toBe('Geo rule');
      expect(i.positionWithheld).toBe(false);
    });

    it('a key shared by two source types gets each type its own name', async () => {
      const i = await item('tank');
      expect(i.ruleParams.map((p) => [p.param, p.displayName])).toEqual([
        ['nx_temp', 'Fuel temperature'],
        ['nx_other', null],
      ]);
    });

    it('a withheld category loses position elements, every text, the message and the rule name', async () => {
      const i = await item('car');
      expect(i.ruleParams.map((p) => p.param)).toEqual(['nx_temp', 'nx_mode']);
      // `operator` and `unit` are free text too (Q87; D21-04a security review M1).
      expect(i.ruleParams[1]).toMatchObject({
        value: null,
        threshold: null,
        operator: null,
        unit: null,
      });
      expect(i.ruleParams[0]).toMatchObject({
        value: 4.8,
        threshold: 4,
        operator: null,
        unit: null,
      });
      expect(i.message).toBeNull();
      expect(i.ruleTemplateName).toBeNull();
      expect(i.positionWithheld).toBe(true);
      expect(i.messageWithheld).toBe(true);
      expect(i.ruleNameWithheld).toBe(true);
    });

    it('an unreviewed category: coordinates in the message are removed, other text is shown as reported', async () => {
      const coords = await item('unreviewedCoords');
      expect(coords.message).toBeNull();
      expect(coords.ruleTemplateName).toBe('Overheat');
      expect(coords.positionWithheld).toBe(true);
      expect(coords.messageWithheld).toBe(true);
      expect(coords.ruleNameWithheld).toBe(false);
      const plain = await item('unreviewedPlain');
      expect(plain.message).toBe('Engine hot');
      expect(plain.positionWithheld).toBe(false);
      expect(plain.messageWithheld).toBe(false);
      const lat = await item('unreviewedLat');
      expect(lat.ruleParams.map((p) => p.param)).toEqual(['nx_temp']);
      expect(lat.message).toBeNull();
      expect(lat.ruleTemplateName).toBeNull();
      expect(lat.positionWithheld).toBe(true);
    });

    it('an asset of unknown category counts as withheld (fail closed)', async () => {
      const i = await item('nocat');
      expect(i.message).toBeNull();
      expect(i.positionWithheld).toBe(true);
      expect(i.ruleNameWithheld).toBe(true);
    });

    it('for a withheld category the flags do not tell whether DATOMS sent any text', async () => {
      const i = await item('carEmpty'); // message '' and no rule name
      expect(i.message).toBeNull();
      expect(i.ruleTemplateName).toBeNull();
      expect(i.messageWithheld).toBe(true);
      expect(i.ruleNameWithheld).toBe(true);
      expect(i.ruleParams[0]).toMatchObject({ value: 4.8, operator: null, unit: null });
    });

    it('a site event has no category: position elements go, and the message with them', async () => {
      const lat = await item('siteLat');
      expect(lat.ruleParams).toEqual([]);
      expect(lat.message).toBeNull();
      expect(lat.positionWithheld).toBe(true);
      const plain = await item('sitePlain');
      expect(plain.message).toBe('Generator fault');
      expect(plain.ruleParams[0]?.displayName).toBeNull(); // a site has no source type
      expect(plain.positionWithheld).toBe(false);
    });

    it('says when the worker removed something before storing', async () => {
      const i = await item('ingest');
      expect(i.message).toBeNull();
      expect(i.ruleTemplateName).toBeNull();
      expect(i.positionWithheld).toBe(true);
      expect(i.messageWithheld).toBe(true); // payload.redaction.messageWithheld
      expect(i.ruleNameWithheld).toBe(false); // none recorded: DATOMS sent no rule name
    });

    it('returns a value that is not a scalar, and an over-long text, as null (never a 500)', async () => {
      const i = await item('junk');
      expect(i.ruleParams[0]).toMatchObject({ value: null, threshold: null, operator: null });
    });

    it('hides a category withheld AFTER the event was stored (the current category and settings apply)', async () => {
      await f.setSetting('privacy.location_withheld_category_ids', ['67', '18']);
      try {
        const i = await item('reviewed');
        expect(i.ruleParams.map((p) => p.param)).toEqual(['nx_temp', 'nx_mode']);
        expect(i.message).toBeNull();
        expect(i.positionWithheld).toBe(true);
      } finally {
        await f.setSetting('privacy.location_withheld_category_ids', ['67']);
      }
    });

    it('an unreadable privacy setting hides positions for everybody (fail closed)', async () => {
      await f.setSetting('privacy.location_reviewed_category_ids', 'everything');
      try {
        const i = await item('reviewed');
        expect(i.ruleParams.map((p) => p.param)).not.toContain('lat');
        expect(i.positionWithheld).toBe(true);
      } finally {
        await f.setSetting('privacy.location_reviewed_category_ids', ['18', '71']);
      }
    });
  });

  it('the events module never imports DATOMS code (hard rule 2)', () => {
    const dir = fileURLToPath(new URL('../src/modules/events/', import.meta.url));
    for (const file of readdirSync(dir)) {
      const text = readFileSync(`${dir}${file}`, 'utf8');
      expect(text, file).not.toMatch(/@nexus\/(datoms-client|connectors)/);
    }
  });
});
