import { http, HttpResponse } from 'msw';
import type { components } from '../api/schema';
import { SAMPLE_PROJECTS } from './sampleProjects';

type UserDetail = components['schemas']['UserDetailDto_Output'];
type Mapping = components['schemas']['GroupRoleDto_Output'];
type Grant = components['schemas']['ProjectAccessDto_Output'];

const problem = (status: number, title: string, detail: string, errors?: unknown[]) =>
  HttpResponse.json(
    { type: 'about:blank', title, status, detail, ...(errors ? { errors } : {}) },
    {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    },
  );

export const ADMIN_GROUP_ID = '00000000-0000-4000-8000-00000000a001';
export const VIEWER_GROUP_ID = '00000000-0000-4000-8000-00000000a005';

/**
 * A small stateful fake of the S2-06 admin endpoints (docs/10), for component tests: the same
 * paths, the same answers for the cases the screen handles (409 when the last admin mapping goes,
 * 409 for a duplicate, 404 for an unknown thing, 422 for a bad GUID).
 */
export function createAdminFake() {
  const users: UserDetail[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      entraOid: '00000000-0000-4000-8000-00000000d001',
      displayName: 'Demo Admin',
      email: 'demo.admin@nexus.local',
      jobTitle: 'Administrator',
      isActive: true,
      lastSeenAt: '2026-11-24T08:30:00.000Z',
      createdAt: '2026-11-01T08:00:00.000Z',
      directRoles: [],
      roles: ['admin'],
      groups: [{ groupId: ADMIN_GROUP_ID, groupName: 'Demo: Nexus-Admins', roles: ['admin'] }],
      groupsSeenAt: '2026-11-20T08:00:00.000Z',
      projectAccess: [],
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      entraOid: '00000000-0000-4000-8000-00000000d005',
      displayName: 'Demo Viewer',
      email: 'demo.viewer@nexus.local',
      jobTitle: null,
      isActive: true,
      lastSeenAt: null,
      createdAt: '2026-11-02T08:00:00.000Z',
      directRoles: ['viewer'],
      roles: ['viewer'],
      groups: [],
      groupsSeenAt: null,
      projectAccess: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          projectName: 'Sample project 01',
          projectCode: 'SP-01',
          projectRetired: false,
          grantedAt: '2026-11-10T08:00:00.000Z',
        },
      ],
    },
  ];
  const mappings: Mapping[] = [
    {
      groupId: ADMIN_GROUP_ID,
      roleCode: 'admin',
      groupName: 'Demo: Nexus-Admins',
      createdAt: '2026-11-01T08:00:00.000Z',
      createdBy: null,
      seenInToken: true,
      seenUserCount: 1,
    },
    {
      groupId: VIEWER_GROUP_ID,
      roleCode: 'viewer',
      groupName: 'Demo: Nexus-Viewers',
      createdAt: '2026-11-01T08:00:00.000Z',
      createdBy: { userId: users[0]!.id, displayName: 'Demo Admin' },
      seenInToken: false,
      seenUserCount: 0,
    },
  ];
  const grants: Grant[] = [];
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let nextId = 1;

  const summary = ({ projectAccess: _ignored, ...rest }: UserDetail) => rest;
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const handlers = [
    http.get('*/v1/admin/users', ({ request }) => {
      const url = new URL(request.url);
      const q = url.searchParams.get('q')?.toLowerCase();
      const active = url.searchParams.get('active');
      const items = users
        .filter(
          (u) =>
            (!q ||
              (u.displayName ?? '').toLowerCase().includes(q) ||
              (u.email ?? '').toLowerCase().includes(q)) &&
            (!active || String(u.isActive) === active),
        )
        .map(summary);
      return HttpResponse.json({ items, nextCursor: null });
    }),
    http.get('*/v1/admin/users/:userId', ({ params }) => {
      const user = users.find((u) => u.id === params['userId']);
      return user ? HttpResponse.json(user) : problem(404, 'Not Found', 'No such user.');
    }),
    http.patch('*/v1/admin/users/:userId', async ({ params, request }) => {
      const user = users.find((u) => u.id === params['userId']);
      const body = (await request.json()) as { isActive: boolean };
      calls.push({ method: 'PATCH', path: `users/${params['userId']}`, body });
      if (!user) return problem(404, 'Not Found', 'No such user.');
      if (!body.isActive && user.roles.includes('admin')) {
        return problem(409, 'Conflict', 'This would leave Nexus without an admin.');
      }
      user.isActive = body.isActive;
      return HttpResponse.json(user);
    }),
    http.post('*/v1/admin/users/:userId/roles', async ({ params, request }) => {
      const user = users.find((u) => u.id === params['userId']);
      const body = (await request.json()) as { roleCode: string };
      calls.push({ method: 'POST', path: `users/${params['userId']}/roles`, body });
      if (!user) return problem(404, 'Not Found', 'No such user.');
      if (user.directRoles.includes(body.roleCode)) {
        return problem(409, 'Conflict', 'The user already holds this role.');
      }
      user.directRoles.push(body.roleCode);
      user.roles.push(body.roleCode);
      return HttpResponse.json(user, { status: 201 });
    }),
    http.delete('*/v1/admin/users/:userId/roles/:roleCode', ({ params }) => {
      const user = users.find((u) => u.id === params['userId']);
      calls.push({
        method: 'DELETE',
        path: `users/${params['userId']}/roles/${params['roleCode']}`,
      });
      if (!user || !user.directRoles.includes(String(params['roleCode']))) {
        return problem(404, 'Not Found', 'The user does not hold this role.');
      }
      user.directRoles = user.directRoles.filter((r) => r !== params['roleCode']);
      user.roles = user.roles.filter((r) => r !== params['roleCode']);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('*/v1/admin/group-roles', () =>
      HttpResponse.json({ items: mappings, nextCursor: null }),
    ),
    http.post('*/v1/admin/group-roles', async ({ request }) => {
      const body = (await request.json()) as {
        groupId: string;
        roleCode: string;
        groupName?: string;
      };
      calls.push({ method: 'POST', path: 'group-roles', body });
      if (!guid.test(body.groupId)) {
        return problem(422, 'Unprocessable Entity', 'Validation failed.', [
          { path: 'groupId', message: 'Invalid UUID' },
        ]);
      }
      if (mappings.some((m) => m.groupId === body.groupId && m.roleCode === body.roleCode)) {
        return problem(409, 'Conflict', 'That mapping already exists.');
      }
      const created: Mapping = {
        groupId: body.groupId,
        roleCode: body.roleCode,
        groupName: body.groupName ?? null,
        createdAt: '2026-11-25T08:00:00.000Z',
        createdBy: null,
        seenInToken: false,
        seenUserCount: 0,
      };
      mappings.push(created);
      return HttpResponse.json(created, { status: 201 });
    }),
    http.delete('*/v1/admin/group-roles/:groupId/:roleCode', ({ params }) => {
      calls.push({
        method: 'DELETE',
        path: `group-roles/${params['groupId']}/${params['roleCode']}`,
      });
      const index = mappings.findIndex(
        (m) => m.groupId === params['groupId'] && m.roleCode === params['roleCode'],
      );
      if (index < 0) return problem(404, 'Not Found', 'No such mapping.');
      if (
        mappings[index]!.roleCode === 'admin' &&
        mappings.filter((m) => m.roleCode === 'admin').length === 1
      ) {
        return problem(409, 'Conflict', 'This is the last mapping that gives an admin role.');
      }
      mappings.splice(index, 1);
      return new HttpResponse(null, { status: 204 });
    }),
    http.get('*/v1/admin/project-access', () =>
      HttpResponse.json({ items: grants, nextCursor: null }),
    ),
    http.post('*/v1/admin/project-access', async ({ request }) => {
      const body = (await request.json()) as {
        projectId: string;
        userId?: string;
        groupId?: string;
      };
      calls.push({ method: 'POST', path: 'project-access', body });
      const duplicate = grants.some(
        (g) =>
          g.projectId === body.projectId &&
          (g.userId ?? g.groupId) === (body.userId ?? body.groupId),
      );
      if (duplicate) return problem(409, 'Conflict', 'The grant already exists.');
      const user = users.find((u) => u.id === body.userId);
      const project = SAMPLE_PROJECTS.find((p) => p.id === body.projectId);
      const created: Grant = {
        id: `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`,
        projectId: body.projectId,
        projectName: project?.name ?? 'Unknown project',
        projectCode: project?.code ?? null,
        projectRetired: false,
        subjectType: body.userId ? 'user' : 'group',
        userId: body.userId ?? null,
        userDisplayName: user?.displayName ?? null,
        userEmail: user?.email ?? null,
        groupId: body.groupId ?? null,
        groupName: mappings.find((m) => m.groupId === body.groupId)?.groupName ?? null,
        grantedBy: null,
        grantedAt: '2026-11-25T08:00:00.000Z',
      };
      grants.push(created);
      return HttpResponse.json(created, { status: 201 });
    }),
    http.delete('*/v1/admin/project-access/:id', ({ params }) => {
      calls.push({ method: 'DELETE', path: `project-access/${params['id']}` });
      for (const u of users) {
        const at = u.projectAccess.findIndex((g) => g.id === params['id']);
        if (at >= 0) {
          u.projectAccess.splice(at, 1);
          return new HttpResponse(null, { status: 204 });
        }
      }
      const index = grants.findIndex((g) => g.id === params['id']);
      if (index < 0) return problem(404, 'Not Found', 'No such grant.');
      grants.splice(index, 1);
      return new HttpResponse(null, { status: 204 });
    }),
  ];

  return { handlers, users, mappings, grants, calls };
}
