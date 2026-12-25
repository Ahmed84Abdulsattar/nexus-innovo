import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { AdminSourceSite, AdminSourceSiteLink } from '@nexus/shared';
import type { SourceSiteFilters, useSourceSites } from '../../../api/queries';
import { useLayoutMode } from '../../../app/layout';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  LOAD_MORE_ITEM,
  LoadingState,
  useLoadMoreFocus,
} from '../../../components/feedback';
import { Button, Table, Tag, TBody, Td, Th, THead, Tr } from '../../../components/ui';
import { SEARCH_DEBOUNCE_MS, useUrlFilters } from '../../../lib/useUrlFilters';
import { Row, When } from '../integrations/format';
import { inputClass } from '../users/shared';
import { AdminProjectsLink, LINK_METHODS, ProjectLink, SitePosition, SourceText } from './fields';
import { useRetireSite } from './RetireSite';

const STATUS_LABELS: Record<SourceSiteFilters['status'], string> = {
  // Not "listed": a site missing from the list stays active until it is retired.
  active: 'Active (not retired)',
  missing: 'Missing from the list',
  retired: 'No longer listed',
  all: 'All',
};
const STATUSES = ['active', 'missing', 'retired', 'all'] as const;

/** Filters live in the URL (`?tab=sites&status=retired&linked=false&q=...`), so a link reproduces the view. */
export function siteFiltersFromParams(params: URLSearchParams): SourceSiteFilters {
  const status = params.get('status');
  const linked = params.get('linked');
  return {
    status: STATUSES.find((s) => s === status) ?? 'active',
    linked: linked === 'true' || linked === 'false' ? linked : '',
    q: (params.get('q') ?? '').slice(0, 100),
  };
}

function paramsFromFilters(f: SourceSiteFilters): URLSearchParams {
  return new URLSearchParams({
    tab: 'sites',
    ...(f.status !== 'active' ? { status: f.status } : {}),
    ...(f.linked ? { linked: f.linked } : {}),
    ...(f.q ? { q: f.q } : {}),
  });
}

const NO_TYPE = 'The source gave no site type';

function SiteName({ site }: { site: AdminSourceSite }) {
  return <SourceText value={site.name} why="The source gave no name" />;
}

/** Opens the confirm of "retire this site"; absent for a person who may not retire one. */
type OnRetire = ((site: AdminSourceSite) => void) | undefined;

/**
 * Whether the source still lists the site, with the time Nexus retired the record. Under it, in the table and in the
 * card, the admin action "Retire this site" (Q123, D21-06j), only where the API says it would accept it (`retirable`:
 * missing from the last complete site lists).
 */
function SiteState({ site, onRetire }: { site: AdminSourceSite; onRetire: OnRetire }) {
  if (site.retiredAt === null) {
    if (site.retirable !== true) return <Tag label="Listed" />;
    return (
      <span className="flex flex-col items-start gap-2">
        <Tag label="Missing from the list" hollow />
        {onRetire ? (
          <Button variant="secondary" onClick={() => onRetire(site)}>
            Retire this site
            <span className="sr-only">
              : <bdi>{site.name ?? site.externalId}</bdi>
            </span>
          </Button>
        ) : null}
      </span>
    );
  }
  return (
    <span className="flex flex-col items-start gap-1">
      <Tag label="No longer listed" hollow />
      <span className="text-xs text-fg-muted">
        Retired in Nexus <When iso={site.retiredAt} />
      </span>
    </span>
  );
}

function SiteSeen({ site }: { site: AdminSourceSite }) {
  return (
    <>
      <span className="block">
        Last <When iso={site.lastSeenAt} />
      </span>
      <span className="block text-fg-muted">
        First <When iso={site.firstSeenAt} />
      </span>
    </>
  );
}

function SiteProject({ link }: { link: AdminSourceSiteLink | null }) {
  if (link === null) return <>Not linked</>;
  return (
    <>
      <ProjectLink id={link.projectId} name={link.projectName} />
      <span className="block text-xs text-fg-muted">
        {LINK_METHODS[link.linkMethod]}
        {link.feedsFields
          ? '. DATOMS fills its position and type, unless an administrator set them'
          : ''}
      </span>
      {link.retiredAt ? (
        <span className="block text-xs text-fg-muted">
          Link retired <When iso={link.retiredAt} />
        </span>
      ) : null}
      <AdminProjectsLink project={{ id: link.projectId, name: link.projectName }} />
    </>
  );
}

function SitesTable({
  sites,
  onRetire,
}: {
  sites: readonly AdminSourceSite[];
  onRetire: OnRetire;
}) {
  return (
    <Table label="DATOMS sites">
      <THead>
        <Tr>
          <Th className="w-[24%]">Site</Th>
          <Th className="w-[16%]">Site type</Th>
          <Th>Position</Th>
          <Th>In the DATOMS list</Th>
          <Th className="w-[22%]">Linked project</Th>
          <Th className="text-right">Assets reporting this site</Th>
        </Tr>
      </THead>
      <TBody>
        {sites.map((site) => (
          <Tr key={site.id} {...LOAD_MORE_ITEM} className={`align-top ${FOCUS_RING}`}>
            <Td className="[overflow-wrap:anywhere]">
              <span className="block font-medium">
                <SiteName site={site} />
              </span>
              <code className="text-xs">{site.externalId}</code>
            </Td>
            <Td className="[overflow-wrap:anywhere]">
              <SourceText value={site.siteTypeName} why={NO_TYPE} />
            </Td>
            <Td>
              <SitePosition latitude={site.latitude} longitude={site.longitude} />
            </Td>
            <Td className="whitespace-nowrap">
              <SiteState site={site} onRetire={onRetire} />
              <span className="mt-1 block text-xs">
                <SiteSeen site={site} />
              </span>
            </Td>
            <Td className="[overflow-wrap:anywhere]">
              <SiteProject link={site.link} />
            </Td>
            <Td className="text-right tabular-nums">{site.assetCount}</Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function SiteCard({ site, onRetire }: { site: AdminSourceSite; onRetire: OnRetire }) {
  const titleId = `site-${site.id}`;
  return (
    <article
      aria-labelledby={titleId}
      className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card"
    >
      <h2 id={titleId} className="text-base font-semibold [overflow-wrap:anywhere]">
        <SiteName site={site} />
      </h2>
      <dl className="mt-2">
        <Row label="Site id">
          <code className="text-xs">{site.externalId}</code>
        </Row>
        <Row label="Site type">
          <SourceText value={site.siteTypeName} why={NO_TYPE} />
        </Row>
        <Row label="Position">
          <SitePosition latitude={site.latitude} longitude={site.longitude} />
        </Row>
        <Row label="In the DATOMS list">
          <SiteState site={site} onRetire={onRetire} />
        </Row>
        <Row label="Seen">
          <SiteSeen site={site} />
        </Row>
        <Row label="Linked project">
          <SiteProject link={site.link} />
        </Row>
        <Row label="Assets reporting this site">{site.assetCount}</Row>
      </dl>
    </article>
  );
}

/**
 * The DATOMS sites as the source last listed them (D21-06h, R-62): `GET /v1/admin/source-sites` row by row, "—" for
 * what the source did not give. A table on desktop, cards below. A position is shown as numbers, never on a map.
 * `query` is read by LinkingPage, which also handles a refusal.
 */
export function SourceSitesTab({
  filters,
  query,
}: {
  filters: SourceSiteFilters;
  query: ReturnType<typeof useSourceSites>;
}) {
  const desktop = useLayoutMode() === 'desktop';
  const [search, setSearch] = useState(filters.q);

  const { update: setFilters } = useUrlFilters(siteFiltersFromParams, paramsFromFilters);

  // Typing is debounced into the URL, as on the to-do tab.
  useEffect(() => {
    if (search.trim() === filters.q) return;
    const timer = setTimeout(() => setFilters({ q: search.trim() }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, filters.q]);

  const sites = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const loadMore = useLoadMoreFocus<HTMLDivElement>(sites.length, query.hasNextPage);
  const retire = useRetireSite(sites);
  const filtered = filters.status !== 'active' || filters.linked !== '' || filters.q !== '';

  return (
    <>
      <p className="max-w-prose text-sm text-fg-muted">
        Every site in the DATOMS site list, as DATOMS last gave it to Nexus. “—” means DATOMS gave
        no value.
      </p>
      <form
        role="search"
        aria-label="Filter DATOMS sites"
        onSubmit={(event) => event.preventDefault()}
        className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
      >
        <div>
          <label htmlFor="site-status" className="mb-1 block text-sm font-medium">
            In the DATOMS list
          </label>
          <select
            id="site-status"
            value={filters.status}
            onChange={(e) => setFilters({ status: e.target.value as SourceSiteFilters['status'] })}
            className={inputClass}
          >
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="site-linked" className="mb-1 block text-sm font-medium">
            Project
          </label>
          <select
            id="site-linked"
            value={filters.linked}
            onChange={(e) => setFilters({ linked: e.target.value as SourceSiteFilters['linked'] })}
            className={inputClass}
          >
            <option value="">Any</option>
            <option value="true">Linked to a project</option>
            <option value="false">Not linked</option>
          </select>
        </div>
        <div>
          <label htmlFor="site-q" className="mb-1 block text-sm font-medium">
            Search id or name
          </label>
          <input
            id="site-q"
            type="search"
            dir="auto"
            value={search}
            onChange={(e) => setSearch(e.target.value.slice(0, 100))}
            placeholder="Site id or name"
            autoComplete="off"
            className={inputClass}
          />
        </div>
      </form>

      <div className="mt-4 flex flex-col gap-4">
        {retire.notice}
        {query.isPending ? <LoadingState label="Loading DATOMS sites…" /> : null}
        {query.isError && !query.isFetchNextPageError ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.isSuccess && sites.length === 0 ? (
          filters.status === 'missing' && filters.linked === '' && filters.q === '' ? (
            <EmptyState
              title="No missing sites"
              message="A site is here when the last complete site lists of DATOMS left it out. None is missing now, or Nexus read no complete list in the last 24 hours."
            />
          ) : filtered ? (
            <EmptyState title="No sites match" message="Change or clear the filters." />
          ) : (
            <EmptyState
              title="No DATOMS sites"
              message="Nexus holds no site that DATOMS lists now. Integration health says whether the site list is read."
              action={
                <Button asChild variant="secondary">
                  <Link to="/admin/integrations">Open integration health</Link>
                </Button>
              }
            />
          )
        ) : null}
        {sites.length > 0 ? (
          <>
            <p className="text-sm text-fg-muted" aria-live="polite">
              {sites.length} {sites.length === 1 ? 'site' : 'sites'} shown, by name
              {query.hasNextPage ? ', more available' : ''}
            </p>
            <div ref={loadMore.list} tabIndex={-1} className={FOCUS_RING}>
              {desktop ? (
                <SitesTable sites={sites} onRetire={retire.start} />
              ) : (
                <ul aria-label="DATOMS sites" className="flex flex-col gap-3">
                  {sites.map((site) => (
                    <li key={site.id} {...LOAD_MORE_ITEM} className={FOCUS_RING}>
                      <SiteCard site={site} onRetire={retire.start} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {query.isFetchNextPageError ? (
              <ErrorState
                error={query.error}
                retrying={query.isFetchingNextPage}
                onRetry={() => void query.fetchNextPage()}
              />
            ) : query.hasNextPage ? (
              <div>
                <Button
                  variant="secondary"
                  // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
                  aria-disabled={query.isFetchingNextPage || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                  onClick={(event) => {
                    if (query.isFetchingNextPage) return;
                    loadMore.pressed(event.currentTarget);
                    void query.fetchNextPage();
                  }}
                >
                  {query.isFetchingNextPage ? 'Loading…' : 'Load more sites'}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {retire.dialog}
    </>
  );
}
