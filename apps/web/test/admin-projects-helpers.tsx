import { QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { vi } from 'vitest';
import type {
  AdminAsset,
  AdminProject,
  AdminProjectAssetsAssign,
  AdminProjectSource,
  AdminSourceSite,
  PermissionKey,
} from '@nexus/shared';
import { createQueryClient } from '../src/app/queryClient';
import { useAdminProjectsGuard } from '../src/api/queries';
import { AccessProvider, type Access } from '../src/auth';
import { adminProjectsRoute } from '../src/features/admin';
import { server } from '../src/test/server';

/** A small stateful fake of the S3-09 admin project endpoints (docs/10) and what the Projects screen needs to open. */
export const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const A = ID(1);
export const B = ID(2);
export const MARINA = ID(501);
export const CREEK = ID(502);
const T = '2026-12-01T20:30:00.000Z';

export const source = (n: number, over: Partial<AdminProjectSource> = {}): AdminProjectSource => ({
  id: ID(n),
  projectId: A,
  sourceSystem: 'datoms',
  externalId: `S-${n}`,
  linkMethod: 'admin',
  feedsFields: false,
  sourceName: null,
  firstSeenAt: null,
  lastSeenAt: null,
  retiredAt: null,
  linkedAt: T,
  linkedBy: null,
  unlinkedAt: null,
  unlinkedBy: null,
  unlinkReason: null,
  active: true,
  sourceSite: null,
  ...over,
});

export const project = (over: Partial<AdminProject> = {}): AdminProject => ({
  id: A,
  name: 'Marina Tower',
  code: 'MT-01',
  state: 'active',
  stateOrigin: 'admin',
  type: 'Residential',
  districtId: MARINA,
  district: 'Dubai Marina',
  emirate: 'Dubai',
  address: null,
  latitude: 25.08,
  longitude: 55.14,
  locationOrigin: 'admin',
  typeOrigin: 'admin',
  timezone: 'Asia/Dubai',
  clientName: 'Client One',
  consultantName: null,
  managerName: null,
  retiredAt: null,
  createdAt: T,
  updatedAt: T,
  activeSourceCount: 0,
  assetCount: 0,
  awaitingSource: true,
  boundary: null,
  sources: [],
  ...over,
});

export const asset = (n: number, over: Partial<AdminAsset> = {}): AdminAsset => ({
  id: ID(n),
  name: `Generator ${n}`,
  kind: 'physical',
  sourceSystem: 'datoms',
  externalId: String(n),
  sourceTypeName: 'DG Set',
  projectId: null,
  projectName: null,
  retired: false,
  ...over,
});

export const site = (n: number, over: Partial<AdminSourceSite> = {}): AdminSourceSite => ({
  id: ID(n),
  sourceSystem: 'datoms',
  externalId: `S-${n}`,
  name: `Site ${n}`,
  siteTypeId: null,
  siteTypeName: 'Depot',
  latitude: 25.1,
  longitude: 55.2,
  firstSeenAt: T,
  lastSeenAt: T,
  retiredAt: null,
  link: null,
  assetCount: 0,
  ...over,
});

export const problem = (status: number, code?: string, extra: object = {}) =>
  HttpResponse.json(
    {
      type: 'about:blank',
      title: 'API title',
      status,
      detail: 'RAW DETAIL',
      ...(code ? { code } : {}),
      ...extra,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export function mockAdminProjects(
  seed: { projects?: AdminProject[]; assets?: AdminAsset[]; sites?: AdminSourceSite[] } = {},
) {
  const projects = seed.projects ?? [project()];
  const assets = seed.assets ?? [];
  const sites = seed.sites ?? [];
  const calls: Call[] = [];
  /** Answers one request instead of the fake: `"PATCH /projects/<id>"` or just `"PATCH"`. */
  const refuse = new Map<string, () => Response | Promise<Response>>();

  const find = (id: unknown) => projects.find((p) => p.id === id);
  const counted = (p: AdminProject): AdminProject => {
    const active = p.sources.filter((s) => s.active).length;
    return {
      ...p,
      activeSourceCount: active,
      awaitingSource: active === 0,
      assetCount: assets.filter((a) => a.projectId === p.id && !a.retired).length,
    };
  };
  const page = <T,>(all: T[], query: URLSearchParams) => {
    const from = Number(query.get('cursor') ?? 0);
    const limit = Number(query.get('limit') ?? 50);
    return HttpResponse.json({
      items: all.slice(from, from + limit),
      nextCursor: from + limit < all.length ? String(from + limit) : null,
    });
  };

  const on = (
    method: 'get' | 'post' | 'patch',
    path: string,
    answer: (params: Record<string, unknown>, call: Call) => Response | Promise<Response>,
  ) =>
    http[method](`*/v1/admin${path}`, async ({ params, request }) => {
      const url = new URL(request.url);
      const call: Call = {
        method: method.toUpperCase(),
        path: url.pathname.replace(/^.*\/v1\/admin/, ''),
        query: url.searchParams,
        body: method === 'get' ? undefined : await request.json(),
      };
      calls.push(call);
      const refused = refuse.get(`${call.method} ${call.path}`) ?? refuse.get(call.method);
      return refused ? await refused() : answer(params, call);
    });

  server.use(
    on('get', '/projects', (_, { query }) => {
      const q = query.get('q')?.toLowerCase();
      const status = query.get('status') ?? 'active';
      const awaiting = query.get('awaitingSource');
      const all = projects
        .map(counted)
        .filter(
          (p) =>
            (status === 'all' || (status === 'retired') === (p.retiredAt !== null)) &&
            (!q || `${p.name} ${p.code ?? ''}`.toLowerCase().includes(q)) &&
            (!query.get('state') || p.state === query.get('state')) &&
            (!awaiting || String(p.awaitingSource) === awaiting),
        )
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ boundary, sources: _sources, ...item }) => ({
          ...item,
          hasBoundary: boundary !== null,
        }));
      return page(all, query);
    }),
    on('post', '/projects', (_, { body }) => {
      const made = project({
        id: ID(900),
        code: null,
        state: 'unknown',
        type: null,
        districtId: null,
        district: null,
        emirate: null,
        latitude: null,
        longitude: null,
        clientName: null,
        ...(body as object),
      });
      projects.push(made);
      return HttpResponse.json(made, { status: 201 });
    }),
    on('get', '/projects/:id', ({ id }) => {
      const found = find(id);
      return found ? HttpResponse.json(counted(found)) : problem(404);
    }),
    on('patch', '/projects/:id', ({ id }, { body }) => {
      const found = find(id)!;
      const { retired, ...fields } = body as { retired?: boolean } & Partial<AdminProject>;
      if (retired !== undefined) found.retiredAt = retired ? T : null;
      if ('latitude' in fields) found.locationOrigin = 'admin';
      if ('type' in fields) found.typeOrigin = 'admin';
      Object.assign(found, fields);
      return HttpResponse.json(counted(found));
    }),
    on('post', '/projects/:id/sources', ({ id }, { body }) => {
      const link = source(700 + calls.length, { projectId: String(id), ...(body as object) });
      find(id)!.sources.unshift(link);
      return HttpResponse.json(link, { status: 201 });
    }),
    on('patch', '/projects/:id/sources/:linkId', ({ id, linkId }, { body }) => {
      const link = find(id)!.sources.find((s) => s.id === linkId)!;
      Object.assign(link, body);
      return HttpResponse.json(link);
    }),
    on('post', '/projects/:id/sources/:linkId/unlink', ({ id, linkId }, { body }) => {
      const link = find(id)!.sources.find((s) => s.id === linkId)!;
      Object.assign(link, {
        active: false,
        feedsFields: false,
        unlinkedAt: T,
        unlinkReason: (body as { reason?: string }).reason ?? null,
        sourceSite: null,
      });
      return HttpResponse.json(link);
    }),
    on('post', '/projects/:id/assets', ({ id }, { body }) => {
      const { assetIds, expectedProjects = [] } = body as AdminProjectAssetsAssign;
      const chosen = assets.filter((a) => assetIds.includes(a.id));
      const changed = chosen.filter((a) => a.projectId !== id);
      const expected = new Map(expectedProjects.map((e) => [e.assetId, e.projectId]));
      if (changed.some((a) => expected.has(a.id) && expected.get(a.id) !== a.projectId)) {
        return problem(409, 'asset_project_changed');
      }
      for (const a of changed) {
        a.projectId = String(id);
        a.projectName = find(id)!.name;
      }
      return HttpResponse.json({
        changed: changed.map((a) => a.id),
        unchanged: chosen.filter((a) => !changed.includes(a)).map((a) => a.id),
      });
    }),
    on('post', '/projects/:id/assets/remove', (_, { body }) => {
      const { assetIds } = body as { assetIds: string[] };
      for (const a of assets.filter((x) => assetIds.includes(x.id))) {
        a.projectId = null;
        a.projectName = null;
      }
      return HttpResponse.json({ changed: assetIds, unchanged: [] });
    }),
    on('get', '/assets', (_, { query }) => {
      const q = query.get('q')?.toLowerCase();
      const unassigned = query.get('unassigned');
      const ids = query.get('ids')?.split(',');
      if (ids && (ids.length > 100 || new Set(ids).size !== ids.length)) return problem(422);
      return page(
        assets.filter(
          (a) =>
            (!ids || ids.includes(a.id)) &&
            (!query.get('projectId') || a.projectId === query.get('projectId')) &&
            (!unassigned || (unassigned === 'true') === (a.projectId === null)) &&
            (!q || a.name.toLowerCase().includes(q)) &&
            (query.get('includeRetired') === 'true' || !a.retired),
        ),
        query,
      );
    }),
    on('get', '/districts', () =>
      HttpResponse.json({
        items: [
          { id: MARINA, name: 'Dubai Marina', emirate: 'Dubai' },
          { id: CREEK, name: 'Al Reem', emirate: 'Abu Dhabi' },
        ],
      }),
    ),
    on('get', '/source-sites', (_, { query }) => {
      const q = query.get('q')?.toLowerCase();
      return page(
        sites.filter(
          (s) => s.link === null && (!q || `${s.externalId} ${s.name}`.toLowerCase().includes(q)),
        ),
        query,
      );
    }),
  );
  return {
    calls,
    projects,
    assets,
    refuse,
    /** The bodies sent by one kind of write, oldest first. */
    sent: (method: 'POST' | 'PATCH', path: string) =>
      calls.filter((c) => c.method === method && c.path === path).map((c) => c.body),
  };
}

export const ADMIN_KEYS: PermissionKey[] = [
  'admin.projects.manage',
  'admin.integrations',
  'project.read',
];

/** As in the app shell. */
function Guard() {
  useAdminProjectsGuard();
  return null;
}

export function openProjects(
  path: string,
  access: { permissions?: PermissionKey[]; allProjects?: boolean } = {},
) {
  const client = createQueryClient({ retry: false });
  let setAccess!: (next: Access) => void;
  function App() {
    const [value, change] = useState<Access>({
      status: 'signed-in',
      permissions: access.permissions ?? ADMIN_KEYS,
      allProjects: access.allProjects ?? true,
      userId: 'user-1',
      scopeKey: 'scope-1',
    });
    setAccess = change;
    return (
      <AccessProvider access={value}>
        <Guard />
        <Outlet />
      </AccessProvider>
    );
  }
  const router = createMemoryRouter(
    [
      {
        element: <App />,
        hydrateFallbackElement: <p>Opening</p>,
        children: [adminProjectsRoute],
      },
    ],
    { initialEntries: [path] },
  );
  const utils = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return {
    user: userEvent.setup(),
    router,
    client,
    /** `/v1/me` answered something else: another person, another scope, or signed out. */
    changeAccess: (next: Access) => act(() => setAccess(next)),
    ...utils,
  };
}

/** matchMedia at a width, so the page picks its phone, tablet or desktop layout. */
export function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

export const violations = async (node: HTMLElement) =>
  (await axe.run(node, { rules: { 'color-contrast': { enabled: false } } })).violations.map(
    (v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`,
  );
