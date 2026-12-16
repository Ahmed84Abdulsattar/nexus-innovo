import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { PROJECT_STATES, type AdminProjectListItem } from '@nexus/shared';
import { describeError } from '../../../api/errors';
import { useAdminProjects, useConfig, type AdminProjectFilters } from '../../../api/queries';
import { useLayoutMode } from '../../../app/layout';
import { useAccess } from '../../../auth';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  isAccessError,
  isRefreshFailure,
  LOAD_MORE_ITEM,
  LoadingState,
  NotFound,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  useLoadMoreFocus,
} from '../../../components/feedback';
import {
  Button,
  filterInputClass,
  filterLabelClass,
  PageHeading,
  SelectField,
  Table,
  Tag,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from '../../../components/ui';
import { SEARCH_DEBOUNCE_MS, useUrlFilters } from '../../../lib/useUrlFilters';
import { ProjectStateTag } from '../../project/components/ProjectStateTag';
import { Dash, Row, When } from '../integrations/format';
import { LoadMore, projectPath, PROJECTS_PATH, ProjectsLayout, searchText } from './shared';

const STATUSES = ['active', 'retired', 'all'] as const;
const STATUS_LABELS: Record<AdminProjectFilters['status'], string> = {
  active: 'Active',
  retired: 'Retired',
  all: 'Active and retired',
};

/** Filters live in the URL (`?q=&state=&status=retired&linked=false`), so a link reproduces the view. */
export function projectFiltersFromParams(params: URLSearchParams): AdminProjectFilters {
  const status = params.get('status');
  const state = params.get('state');
  const linked = params.get('linked');
  return {
    q: searchText(params.get('q') ?? '').trim(),
    state: PROJECT_STATES.find((s) => s === state) ?? '',
    status: STATUSES.find((s) => s === status) ?? 'active',
    awaitingSource: linked === 'false' ? 'true' : linked === 'true' ? 'false' : '',
  };
}

function paramsFromFilters(f: AdminProjectFilters): URLSearchParams {
  return new URLSearchParams({
    ...(f.q ? { q: f.q } : {}),
    ...(f.state ? { state: f.state } : {}),
    ...(f.status !== 'active' ? { status: f.status } : {}),
    ...(f.awaitingSource ? { linked: f.awaitingSource === 'true' ? 'false' : 'true' } : {}),
  });
}

function NameLink({ project }: { project: AdminProjectListItem }) {
  const { search } = useLocation();
  return (
    <Link
      to={projectPath(project.id)}
      // "Back to projects" on the project page returns to this view of the list.
      state={{ list: search }}
      className="inline-flex min-h-11 items-center font-medium underline underline-offset-2"
    >
      <bdi>{project.name}</bdi>
    </Link>
  );
}

function Code({ project }: { project: AdminProjectListItem }) {
  return project.code === null ? <Dash why="No code" /> : <bdi>{project.code}</bdi>;
}

function District({ project }: { project: AdminProjectListItem }) {
  return project.district === null ? <Dash why="No district" /> : <bdi>{project.district}</bdi>;
}

function Sites({ project }: { project: AdminProjectListItem }) {
  return project.awaitingSource ? <>None linked</> : <>{project.activeSourceCount}</>;
}

function Retired({ project }: { project: AdminProjectListItem }) {
  if (project.retiredAt === null) return null;
  return (
    <span className="mt-1 flex flex-col items-start gap-1 text-xs text-fg-muted">
      <Tag label="Retired" hollow />
      <When iso={project.retiredAt} />
    </span>
  );
}

function ProjectsTable({ projects }: { projects: readonly AdminProjectListItem[] }) {
  return (
    <Table label="Projects">
      <THead>
        <Tr>
          <Th className="w-[32%]">Project</Th>
          <Th>Code</Th>
          <Th>State</Th>
          <Th>District</Th>
          <Th className="text-right">DATOMS sites</Th>
          <Th className="text-right">Assets</Th>
        </Tr>
      </THead>
      <TBody>
        {projects.map((project) => (
          <Tr key={project.id} {...LOAD_MORE_ITEM} className={`align-middle ${FOCUS_RING}`}>
            <Td className="[overflow-wrap:anywhere]">
              <NameLink project={project} />
              <Retired project={project} />
            </Td>
            <Td className="[overflow-wrap:anywhere]">
              <Code project={project} />
            </Td>
            <Td>
              <ProjectStateTag state={project.state} />
            </Td>
            <Td className="[overflow-wrap:anywhere]">
              <District project={project} />
            </Td>
            <Td className="text-right tabular-nums">
              <Sites project={project} />
            </Td>
            <Td className="text-right tabular-nums">{project.assetCount}</Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function ProjectCard({ project }: { project: AdminProjectListItem }) {
  const titleId = `project-${project.id}`;
  return (
    <article
      aria-labelledby={titleId}
      className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card"
    >
      <h2 id={titleId} className="text-base font-semibold [overflow-wrap:anywhere]">
        <NameLink project={project} />
      </h2>
      <Retired project={project} />
      <dl className="mt-2">
        <Row label="Code">
          <Code project={project} />
        </Row>
        <Row label="State">
          <ProjectStateTag state={project.state} />
        </Row>
        <Row label="District">
          <District project={project} />
        </Row>
        <Row label="DATOMS sites">
          <Sites project={project} />
        </Row>
        <Row label="Assets">{project.assetCount}</Row>
      </dl>
    </article>
  );
}

/**
 * `/admin/projects` (S3-09, R-63): the projects in the caller's scope, retired ones on request, with how many DATOMS
 * sites are linked and how many assets are in each. Only a role with all projects is offered "New project".
 */
export function ProjectsListPage() {
  const { allProjects } = useAccess();
  const desktop = useLayoutMode() === 'desktop';
  const { filters, update, replace } = useUrlFilters(projectFiltersFromParams, paramsFromFilters);
  const query = useAdminProjects(filters);
  const config = useConfig();
  const states = (config.data?.enums.projectStates ?? []).map((entry) => ({
    value: entry.key,
    label: entry.label,
  }));
  // The names are not here (yet): the filter in force still stands in its box, by its key.
  if (filters.state && !states.some((entry) => entry.value === filters.state)) {
    states.unshift({ value: filters.state, label: filters.state.replaceAll('_', ' ') });
  }

  const [search, setSearch] = useState({ text: filters.q, url: filters.q, sent: filters.q });
  // A search that this box did not send ("Clear the filters", a link) replaces what was typed.
  if (search.url !== filters.q) {
    setSearch({
      ...search,
      text: filters.q === search.sent ? search.text : filters.q,
      url: filters.q,
    });
  }
  const typed = searchText(search.text).trim();
  useEffect(() => {
    if (typed === filters.q) return;
    const timer = setTimeout(() => {
      setSearch((s) => ({ ...s, sent: typed }));
      update({ q: typed });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed, filters.q]);

  const projects = useMemo(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
  );
  const loadMore = useLoadMoreFocus<HTMLDivElement>(projects.length, query.hasNextPage);
  const filtered = paramsFromFilters(filters).size > 0;

  if (isAccessError(query.error)) return <NotFound />;

  return (
    <ProjectsLayout>
      <PageHeading
        eyebrow="Administration"
        title="Projects"
        description="The projects Nexus holds: their fields, the DATOMS sites linked to them and their equipment."
        actions={
          allProjects ? (
            <Button asChild>
              <Link to={`${PROJECTS_PATH}/new`}>New project</Link>
            </Button>
          ) : undefined
        }
      />
      <form
        role="search"
        aria-label="Filter projects"
        onSubmit={(event) => event.preventDefault()}
        className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
      >
        <label className={filterLabelClass}>
          Search name or code
          <input
            type="search"
            dir="auto"
            value={search.text}
            onChange={(event) => setSearch((s) => ({ ...s, text: event.target.value }))}
            autoComplete="off"
            className={filterInputClass}
          />
        </label>
        <div>
          <SelectField
            label="State"
            allLabel="Any state"
            value={filters.state}
            options={states}
            onChange={(value) =>
              update({ state: PROJECT_STATES.find((state) => state === value) ?? '' })
            }
          />
          {config.isError ? (
            <p role="alert" className="mt-1 text-sm">
              The states could not be loaded. {describeError(config.error).message}
            </p>
          ) : null}
        </div>
        <label className={filterLabelClass}>
          Status
          <select
            className={filterInputClass}
            value={filters.status}
            onChange={(event) =>
              update({ status: STATUSES.find((s) => s === event.target.value) ?? 'active' })
            }
          >
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </label>
        <SelectField
          label="DATOMS site"
          allLabel="Any"
          value={filters.awaitingSource}
          options={[
            { value: 'true', label: 'No DATOMS site linked' },
            { value: 'false', label: 'Linked to a DATOMS site' },
          ]}
          onChange={(value) =>
            update({ awaitingSource: value === 'true' || value === 'false' ? value : '' })
          }
        />
      </form>

      <div className="mt-4 flex flex-col gap-4">
        {query.isPending ? <LoadingState label="Loading projects…" /> : null}
        {query.isError && query.data === undefined ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.data !== undefined && projects.length === 0 ? (
          filtered ? (
            <EmptyState
              title="No projects match"
              message="Change or clear the filters."
              action={
                <Button
                  variant="secondary"
                  onClick={() => replace(projectFiltersFromParams(new URLSearchParams()))}
                >
                  Clear the filters
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="No projects"
              message={
                allProjects
                  ? 'Nexus holds no active project yet. Create the first one with “New project”.'
                  : 'No active project is in your project access.'
              }
            />
          )
        ) : null}
        {projects.length > 0 ? (
          <div className="flex flex-col gap-4" {...REFRESH_FOCUS_TARGET}>
            <p className="text-sm text-fg-muted" aria-live="polite">
              {projects.length} {projects.length === 1 ? 'project' : 'projects'} shown, by name
              {query.hasNextPage ? ', more available' : ''}
            </p>
            {isRefreshFailure(query) && !query.isFetchNextPageError ? (
              <RefreshFailedNote query={query} label="Projects" />
            ) : null}
            <div ref={loadMore.list} tabIndex={-1} className={FOCUS_RING}>
              {desktop ? (
                <ProjectsTable projects={projects} />
              ) : (
                <ul aria-label="Projects" className="flex flex-col gap-3">
                  {projects.map((project) => (
                    <li key={project.id} {...LOAD_MORE_ITEM} className={FOCUS_RING}>
                      <ProjectCard project={project} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <LoadMore query={query} label="Load more projects" onPress={loadMore.pressed} />
          </div>
        ) : null}
      </div>
    </ProjectsLayout>
  );
}
