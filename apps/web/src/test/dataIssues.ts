import { http, HttpResponse } from 'msw';
import {
  createDataIssueBodySchema,
  DATA_ISSUE_DEFAULT_LIMIT,
  DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS,
  DATA_ISSUE_MARK_ALL_MAX,
  DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS,
  DATA_ISSUE_UNREAD_COUNT_CAP,
  dataIssueListQuerySchema,
  markDataIssuesReadBodySchema,
  updateDataIssueBodySchema,
  type CreateDataIssueBody,
  type DataIssueItem,
  type DataIssuePage,
  type DataIssueUnreadCount,
  type MyDataIssueItem,
  type MyDataIssuePage,
} from '@nexus/shared';
import { mockAssets } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. Fakes of the data issue API (DI-03, DI-04, docs/10), on the shared schemas of
 * `packages/shared/src/schemas/data-issues.ts`; the real-API check is e2e-api/data-issues-report.spec.ts.
 * - `POST /v1/data-issues`: 422 with `errors` from the shared body schema; 404 "Not found." for a project out of
 *   scope; 200 with the stored report for the same one again within 60 s; else 201. `fail` answers the next calls
 *   with a given problem instead, and stores nothing.
 * - `GET /v1/data-issues/mine`: newest first, `limit`, an offset cursor bound to the window, the last 90 days.
 * Imported only by src/test/, tests and the dev-only mock worker; never by the production build.
 */
const DAY = 86_400_000;
const DUPLICATE_MS = 60_000;

const PROJECT = SAMPLE_PROJECTS[0]!;
const ASSETS = mockAssets(PROJECT.id);

let serial = 0;
export function makeReport(minutesAgo: number, fields: Partial<MyDataIssueItem> = {}) {
  serial += 1;
  const item: MyDataIssueItem = {
    id: `d1000000-0000-4000-8000-${String(serial).padStart(12, '0')}`,
    reportedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    project: { id: PROJECT.id, name: PROJECT.name },
    asset: null,
    parameter: null,
    dataFrom: null,
    dataTo: null,
    context: 'project',
    description: 'Sample report',
    status: 'open',
    resolvedAt: null,
    resolutionNote: null,
    ...fields,
  };
  return item;
}

export interface FakeProblem {
  status: number;
  code?: string;
  errors?: { path: string; message: string }[];
  retryAfter?: number;
}

const problem = ({ status, code, errors, retryAfter }: FakeProblem) =>
  HttpResponse.json(
    {
      type: 'about:blank',
      title: 'Problem',
      status,
      detail: status === 404 ? 'Not found.' : 'Refused.',
      correlationId: 'mock-correlation-id',
      ...(code ? { code } : {}),
      ...(errors ? { errors } : {}),
    },
    {
      status,
      headers: {
        'Content-Type': 'application/problem+json',
        ...(retryAfter === undefined ? {} : { 'Retry-After': String(retryAfter) }),
      },
    },
  );

export function createDataIssuesFake(options: { reports?: MyDataIssueItem[] } = {}) {
  const reports = [...(options.reports ?? [])];
  /** Every POST body as received, and every `mine` query. */
  const posted: unknown[] = [];
  const listed: Record<string, string>[] = [];
  const fails: (FakeProblem | 'network')[] = [];
  const sentBodies = new Map<string, MyDataIssueItem>();

  const create = async (request: Request) => {
    const raw: unknown = await request.json();
    posted.push(raw);
    const failure = fails.shift();
    if (failure === 'network') return HttpResponse.error();
    if (failure) return problem(failure);
    const parsed = createDataIssueBodySchema.safeParse(raw);
    if (!parsed.success) {
      return problem({
        status: 422,
        errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const body: CreateDataIssueBody = parsed.data;
    const project = SAMPLE_PROJECTS.find((p) => p.id === body.projectId);
    if (!project) return problem({ status: 404 });
    const key = JSON.stringify(body);
    const again = sentBodies.get(key);
    const report =
      again && Date.now() - Date.parse(again.reportedAt) < DUPLICATE_MS
        ? again
        : makeReport(0, {
            project: { id: project.id, name: project.name },
            asset: body.assetId
              ? {
                  id: body.assetId,
                  name: ASSETS.find((a) => a.id === body.assetId)?.name ?? 'Sample asset',
                }
              : null,
            parameter: body.parameterKey ? { key: body.parameterKey, displayName: null } : null,
            dataFrom: body.dataFrom ?? null,
            dataTo: body.dataTo ?? null,
            context: body.context,
            description: body.description,
          });
    if (report !== again) {
      reports.push(report);
      sentBodies.set(key, report);
    }
    return HttpResponse.json(
      { id: report.id, reportedAt: report.reportedAt, status: report.status },
      { status: report === again ? 200 : 201 },
    );
  };

  const mine = (request: Request) => {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    listed.push(query);
    const limit = Number(query['limit'] ?? DATA_ISSUE_DEFAULT_LIMIT);
    // One minute ahead: a report of this very moment is inside the window.
    const to = query['to'] ?? new Date(Date.now() + 60_000).toISOString();
    const from =
      query['from'] ??
      new Date(Date.parse(to) - DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS * DAY).toISOString();
    const [offsetText, cursorTo] = (query['cursor'] ?? `0|${to}`).split('|');
    if (cursorTo !== to) return problem({ status: 422 });
    const offset = Number(offsetText);
    const rows = reports
      .filter((r) => r.reportedAt >= from && r.reportedAt < to)
      .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || b.id.localeCompare(a.id));
    const body: MyDataIssuePage = {
      items: rows.slice(offset, offset + limit),
      nextCursor: offset + limit < rows.length ? `${offset + limit}|${to}` : null,
      window: { from, to },
    };
    return HttpResponse.json(body);
  };

  return {
    reports,
    posted,
    listed,
    /** The next POST answers this instead (several calls queue up). */
    failNext: (failure: FakeProblem | 'network') => fails.push(failure),
    create,
    mine,
  };
}

export type DataIssuesFake = ReturnType<typeof createDataIssuesFake>;

/** The signed-in recipient of the fake below. */
export const RECIPIENT = {
  id: 'f1000000-0000-4000-8000-000000000001',
  displayName: 'Demo Project manager',
};
export const REPORTER = { id: 'f1000000-0000-4000-8000-0000000000aa', displayName: 'Demo Viewer' };

/** One report as a recipient gets it: open, unread, sent by REPORTER. */
export const makeReceived = (
  minutesAgo: number,
  fields: Partial<DataIssueItem> = {},
): DataIssueItem => ({
  ...makeReport(minutesAgo),
  asset: null,
  reporter: REPORTER,
  resolvedBy: null,
  read: false,
  ...fields,
});

/**
 * The recipients' side (DI-04, docs/10): the list, the unread count, mark read and the PATCH, for RECIPIENT. `reports`
 * is what the API stores and the caller may see; change it to play another person. `markAllMax` stands for the API's
 * limit per call. `failNext` answers the next write instead.
 */
export function createReceivedFake(
  options: { reports?: DataIssueItem[]; windowDays?: number; markAllMax?: number } = {},
) {
  const reports = [...(options.reports ?? [])];
  const windowDays = options.windowDays ?? 30;
  const markAllMax = options.markAllMax ?? DATA_ISSUE_MARK_ALL_MAX;
  const listed: Record<string, string>[] = [];
  const marked: unknown[] = [];
  const patched: { id: string; body: unknown }[] = [];
  const fails: (FakeProblem | 'network')[] = [];
  const refuse = () => {
    const failure = fails.shift();
    return failure === 'network' ? HttpResponse.error() : failure ? problem(failure) : undefined;
  };
  const known = (projectId: string | undefined) =>
    projectId === undefined || SAMPLE_PROJECTS.some((p) => p.id === projectId);
  const unread = (r: DataIssueItem) =>
    !r.read && Date.parse(r.reportedAt) >= Date.now() - windowDays * DAY;
  const openUnread = (projectId: string | undefined) =>
    reports.filter(
      (r) =>
        r.status === 'open' && unread(r) && (projectId === undefined || r.project.id === projectId),
    );

  const list = (request: Request) => {
    const query = Object.fromEntries(new URL(request.url).searchParams);
    listed.push(query);
    const parsed = dataIssueListQuerySchema.safeParse(query);
    if (!parsed.success) return problem({ status: 422 });
    const q = parsed.data;
    if (!known(q.projectId)) return problem({ status: 404 });
    const to = q.to ?? new Date(Date.now() + 60_000).toISOString();
    const days = q.unread === 'true' ? windowDays : DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS;
    const from = q.from ?? new Date(Date.parse(to) - days * DAY).toISOString();
    const [offsetText, cursorTo] = (q.cursor ?? `0|${to}`).split('|');
    if (cursorTo !== to) return problem({ status: 422 });
    const offset = Number(offsetText);
    const found = reports
      .filter(
        (r) =>
          r.reportedAt >= from &&
          r.reportedAt < to &&
          (q.projectId === undefined || r.project.id === q.projectId) &&
          (q.status === 'all' || r.status === q.status) &&
          (q.unread !== 'true' || unread(r)),
      )
      .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || b.id.localeCompare(a.id));
    const body: DataIssuePage = {
      items: found.slice(offset, offset + q.limit),
      nextCursor: offset + q.limit < found.length ? `${offset + q.limit}|${to}` : null,
      window: { from, to },
    };
    return HttpResponse.json(body);
  };

  const unreadCount = () => {
    const found = openUnread(undefined).length;
    const body: DataIssueUnreadCount = {
      count: Math.min(found, DATA_ISSUE_UNREAD_COUNT_CAP),
      capped: found >= DATA_ISSUE_UNREAD_COUNT_CAP,
      windowDays,
    };
    return HttpResponse.json(body);
  };

  const setRead = (wanted: readonly DataIssueItem[]) => {
    for (const report of wanted) reports[reports.indexOf(report)] = { ...report, read: true };
    return wanted.length;
  };
  const markRead = async (request: Request) => {
    const raw: unknown = await request.json();
    marked.push(raw);
    const refused = refuse();
    if (refused) return refused;
    const parsed = markDataIssuesReadBodySchema.safeParse(raw);
    if (!parsed.success) return problem({ status: 422 });
    const { ids, projectId } = parsed.data;
    if (ids !== undefined) {
      // Unknown ids are ignored silently.
      const wanted = reports.filter((r) => ids.includes(r.id) && !r.read);
      return HttpResponse.json({ marked: setRead(wanted), more: false });
    }
    if (!known(projectId)) return problem({ status: 404 });
    const wanted = openUnread(projectId);
    return HttpResponse.json({
      marked: setRead(wanted.slice(0, markAllMax)),
      more: wanted.length > markAllMax,
    });
  };

  const patch = async (request: Request, id: string) => {
    const raw: unknown = await request.json();
    patched.push({ id, body: raw });
    const refused = refuse();
    if (refused) return refused;
    const parsed = updateDataIssueBodySchema.safeParse(raw);
    if (!parsed.success)
      return problem({
        status: 422,
        errors: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    const at = reports.findIndex((r) => r.id === id);
    const stored = reports[at];
    if (!stored) return problem({ status: 404 });
    // The same status changes nothing, not even the note: the first resolution stays.
    if (stored.status === parsed.data.status) return HttpResponse.json(stored);
    const resolved = parsed.data.status === 'resolved';
    const now: DataIssueItem = {
      ...stored,
      status: parsed.data.status,
      resolvedAt: resolved ? new Date().toISOString() : null,
      resolvedBy: resolved ? RECIPIENT : null,
      resolutionNote: resolved ? (parsed.data.note ?? null) : null,
      // Whoever changes the status has read the report (Q210).
      read: true,
    };
    reports[at] = now;
    return HttpResponse.json(now);
  };

  return {
    reports,
    /** Every list query, mark-read body and PATCH, as received. */
    listed,
    marked,
    patched,
    failNext: (failure: FakeProblem | 'network') => fails.push(failure),
    list,
    unreadCount,
    markRead,
    patch,
  };
}

export type ReceivedFake = ReturnType<typeof createReceivedFake>;

export function receivedHandlers(fake: ReceivedFake = createReceivedFake()) {
  return [
    http.get('*/v1/data-issues', ({ request }) => fake.list(request)),
    http.get('*/v1/data-issues/unread-count', () => fake.unreadCount()),
    http.post('*/v1/data-issues/read', ({ request }) => fake.markRead(request)),
    http.patch('*/v1/data-issues/:id', ({ request, params }) =>
      fake.patch(request, String(params['id'])),
    ),
  ];
}

export function dataIssueHandlers(fake: DataIssuesFake = createDataIssuesFake()) {
  return [
    http.post('*/v1/data-issues', ({ request }) => fake.create(request)),
    http.get('*/v1/data-issues/mine', ({ request }) => fake.mine(request)),
  ];
}
