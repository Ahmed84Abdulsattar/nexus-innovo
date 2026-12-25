import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useHasSourceSites, useLinkTodos, useSourceSites } from '../../../api/queries';
import { ApiError } from '../../../api/client';
import { PageLayout } from '../../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { NotFound } from '../../../components/feedback';
import { PageHeading, Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui';
import { LinkTodosTab, todoFiltersFromParams } from './LinkTodosTab';
import { siteFiltersFromParams, SourceSitesTab } from './SourceSitesTab';

/** The API refuses a role without all projects (403), or hides the route (404). */
const isRefused = (error: unknown) =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

/**
 * Device linking (S3-05, D21-06h, R-62, ADR 0012): the to-do list of what the worker could not place, and the DATOMS
 * sites as the source lists them (`?tab=sites`). Both need `admin.integrations` and a role with all projects; the API
 * answers 403 or 404 for anyone else, and the page is then the not-found page. The sites tab is offered only when
 * Nexus holds a site (no empty placeholder, ADR 0014), when it was opened by a link, or when that could not be read.
 */
export function LinkingPage() {
  const access = useAccess();
  const sections = visible(access, ADMIN_DESTINATIONS);
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'sites' ? 'sites' : 'todo';
  const todoFilters = useMemo(() => todoFiltersFromParams(params), [params]);
  const siteFilters = useMemo(() => siteFiltersFromParams(params), [params]);
  const todos = useLinkTodos(todoFilters, tab === 'todo');
  const sites = useSourceSites(siteFilters, tab === 'sites');
  const hasSites = useHasSourceSites();

  if (isRefused(tab === 'sites' ? sites.error : todos.error)) return <NotFound />;

  const showSites = tab === 'sites' || hasSites.data === true || hasSites.isError;

  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={item.to === '/admin/linking' ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface aria-[current=page]:bg-selected"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      }
    >
      <PageHeading
        eyebrow="Administration"
        title="Device linking"
        description="Sites and assets the DATOMS source reports that Nexus could not place in a project on its own. Confirm a suggested project, or dismiss the item. Items are shown as the source reported them."
      />
      <Tabs
        className="mt-4"
        value={tab}
        onValueChange={(value) =>
          setParams(value === 'sites' ? { tab: 'sites' } : {}, { replace: true })
        }
      >
        <TabsList aria-label="Device linking sections">
          <TabsTrigger value="todo">Items to link</TabsTrigger>
          {showSites ? <TabsTrigger value="sites">DATOMS sites</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="todo">
          <LinkTodosTab filters={todoFilters} query={todos} />
        </TabsContent>
        {showSites ? (
          <TabsContent value="sites">
            <SourceSitesTab
              // Another person or scope starts afresh: the old dialog, notice and late answer do not pass on.
              key={JSON.stringify([
                access.userId,
                access.scopeKey,
                access.signOuts,
                access.allProjects,
              ])}
              filters={siteFilters}
              query={sites}
            />
          </TabsContent>
        ) : null}
      </Tabs>
    </PageLayout>
  );
}
