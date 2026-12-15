import { http, HttpResponse } from 'msw';
import {
  createDataIssueBodySchema,
  DATA_ISSUE_DEFAULT_LIMIT,
  DATA_ISSUE_MINE_DEFAULT_RANGE_DAYS,
  type CreateDataIssueBody,
  type MyDataIssueItem,
  type MyDataIssuePage,
} from '@nexus/shared';
import { mockAssets } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. A fake of the reporter's side of the data issue API (DI-03, docs/10), on the shared schemas of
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

export function dataIssueHandlers(fake: DataIssuesFake = createDataIssuesFake()) {
  return [
    http.post('*/v1/data-issues', ({ request }) => fake.create(request)),
    http.get('*/v1/data-issues/mine', ({ request }) => fake.mine(request)),
  ];
}
