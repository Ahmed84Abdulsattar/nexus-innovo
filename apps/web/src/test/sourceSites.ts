import { http, HttpResponse } from 'msw';
import type { AdminSourceSite } from '@nexus/shared';

const problem = (status: number, code?: string) =>
  HttpResponse.json(
    {
      type: 'about:blank',
      title: 'API title',
      status,
      detail: 'RAW DETAIL',
      ...(code ? { code } : {}),
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

/** When the fake retires a site. */
export const RETIRED_AT = '2026-12-15T09:00:00.000Z';

/**
 * A small stateful fake of `/v1/admin/source-sites` (docs/10), for component tests: the list with its filters and
 * pages, and "retire this site" (D21-06j) with its answers: 404 for an unknown site, the site as it is when it is
 * already retired, 409 `source_site_not_missing` unless `retirable`, 409 `source_site_project_changed` when the link is not
 * the one of `expectedProjectId` (Q330), else the record and its link in force retired.
 */
export function sourceSitesFake(seed: readonly AdminSourceSite[]) {
  const sites = seed.map((site) => ({ ...site }));
  const lists: URLSearchParams[] = [];
  const retires: { id: string; body: unknown }[] = [];
  /** Answers the next retire calls instead of the fake, until it is set to null. */
  const answer: { retire: (() => Response | Promise<Response>) | null } = { retire: null };
  const handlers = [
    http.get('*/v1/admin/source-sites', ({ request }) => {
      const query = new URL(request.url).searchParams;
      lists.push(query);
      const status = query.get('status') ?? 'active';
      const linked = query.get('linked');
      const q = query.get('q')?.toLowerCase();
      const from = Number(query.get('cursor') ?? 0);
      const limit = Number(query.get('limit') ?? 50);
      const all = sites.filter(
        (s) =>
          (status === 'all' || (status === 'retired') === (s.retiredAt !== null)) &&
          (status !== 'missing' || s.retirable === true) &&
          (!linked || (linked === 'true') === (s.link !== null)) &&
          (!q || `${s.externalId} ${s.name ?? ''}`.toLowerCase().includes(q)),
      );
      return HttpResponse.json({
        items: all.slice(from, from + limit),
        nextCursor: from + limit < all.length ? String(from + limit) : null,
      });
    }),
    http.post('*/v1/admin/source-sites/:id/retire', async ({ params, request }) => {
      const body = (await request.json()) as { expectedProjectId?: string | null };
      retires.push({ id: String(params['id']), body });
      if (answer.retire) return answer.retire();
      const site = sites.find((s) => s.id === params['id']);
      if (!site) return problem(404);
      if (site.retiredAt === null) {
        if (site.retirable !== true) return problem(409, 'source_site_not_missing');
        if (
          body.expectedProjectId !== undefined &&
          body.expectedProjectId !== (site.link?.projectId ?? null)
        ) {
          return problem(409, 'source_site_project_changed');
        }
        site.retiredAt = RETIRED_AT;
        site.retirable = false;
        if (site.link && site.link.retiredAt === null) {
          site.link = { ...site.link, retiredAt: RETIRED_AT };
        }
      }
      return HttpResponse.json(site);
    }),
  ];
  return { handlers, sites, lists, retires, answer, problem };
}
