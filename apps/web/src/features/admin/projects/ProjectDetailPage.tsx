import { useState } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import type { AdminProject } from '@nexus/shared';
import { useAdminProject } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import {
  ErrorState,
  isAccessError,
  isRefreshFailure,
  LoadingState,
  NotFound,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
} from '../../../components/feedback';
import {
  Button,
  PageHeading,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tag,
} from '../../../components/ui';
import { isUuid } from '../../equipment/ids';
import { ProjectStateTag } from '../../project/components/ProjectStateTag';
import { Dash } from '../integrations/format';
import { DetailsTab, hasUnsavedEdits, type DetailsEdits } from './DetailsTab';
import { EquipmentTab } from './EquipmentTab';
import { RetireProject } from './RetireProject';
import { PROJECTS_PATH, ProjectsLayout } from './shared';
import { SourcesTab } from './SourcesTab';

const TABS = ['details', 'sites', 'equipment'] as const;

/** What another page put in the navigation: the list view to go back to, or that the project was just made. */
function navigationState(state: unknown): { list: string; created: boolean } {
  const given = (state ?? {}) as { list?: unknown; created?: unknown };
  return {
    list: typeof given.list === 'string' ? given.list : '',
    created: given.created === true,
  };
}

/**
 * `/admin/projects/:projectId` (S3-09, R-63): one project, its DATOMS sites and its equipment (`?tab=`). Everything on
 * the page belongs to one project id: another id in the URL starts a new page, so an open dialog, an edit or a late
 * answer never reaches another project.
 */
export function ProjectDetailPage() {
  const id = useParams()['projectId']?.toLowerCase();
  // Not a UUID: not-found at once, with no request (the API would answer 404 anyway).
  return isUuid(id) ? <ProjectLoader key={id} projectId={id} /> : <NotFound />;
}

function ProjectLoader({ projectId }: { projectId: string }) {
  const query = useAdminProject(projectId);
  if (isAccessError(query.error)) return <NotFound />;
  if (query.data) {
    return (
      <ProjectsLayout>
        <div {...REFRESH_FOCUS_TARGET}>
          {isRefreshFailure(query) ? (
            <RefreshFailedNote query={query} label="Project" className="mb-4" />
          ) : null}
          <ProjectPage project={query.data} />
        </div>
      </ProjectsLayout>
    );
  }
  return (
    <ProjectsLayout>
      <PageHeading eyebrow="Administration" title="Project" />
      <div className="mt-4">
        {query.isError ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : (
          <LoadingState label="Loading project…" />
        )}
      </div>
    </ProjectsLayout>
  );
}

function ProjectPage({ project }: { project: AdminProject }) {
  const access = useAccess();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find((t) => t === params.get('tab')) ?? 'details';
  const { list, created } = navigationState(location.state);
  const retired = project.retiredAt !== null;
  const [edits, setEdits] = useState<DetailsEdits>({});
  // The fields of a retired project are closed: they show what is stored, not what was typed and never saved.
  const [dropped, setDropped] = useState(false);
  if (retired && Object.keys(edits).length > 0) {
    setDropped(hasUnsavedEdits(project, edits));
    setEdits({});
  }
  if (!retired && dropped) setDropped(false);

  return (
    <>
      <PageHeading
        eyebrow="Administration"
        title={project.name}
        below={
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <ProjectStateTag state={project.state} />
            {retired ? <Tag label="Retired" hollow /> : null}
            <span className="text-fg-muted [overflow-wrap:anywhere]">
              Code: {project.code === null ? <Dash why="No code" /> : <bdi>{project.code}</bdi>}
            </span>
          </div>
        }
        actions={
          <>
            <Button asChild variant="secondary">
              <Link to={`${PROJECTS_PATH}${list}`}>Back to projects</Link>
            </Button>
            {/* A retired project has no page for users: its address is not found. */}
            {!retired && hasPermission(access, 'project.read') ? (
              <Button asChild variant="secondary">
                <Link to={`/projects/${encodeURIComponent(project.id)}`}>
                  Open the project page
                </Link>
              </Button>
            ) : null}
          </>
        }
      />
      {created ? (
        <p role="status" className="mt-3 text-sm font-medium">
          The project was created. Next, link its DATOMS site or add its equipment.
        </p>
      ) : null}
      <Tabs
        className="mt-4"
        value={tab}
        onValueChange={(value) =>
          setParams(value === 'details' ? {} : { tab: value }, {
            replace: true,
            // "Back to projects" still returns to the same view of the list.
            state: { list },
          })
        }
      >
        <TabsList aria-label="Project sections">
          <TabsTrigger value="details">Details</TabsTrigger>
          <TabsTrigger value="sites">DATOMS sites</TabsTrigger>
          <TabsTrigger value="equipment">Equipment</TabsTrigger>
        </TabsList>
        {/* Kept mounted, so edits that are not saved yet survive a look at another tab. */}
        <TabsContent value="details" forceMount hidden={tab !== 'details'}>
          <DetailsTab project={project} edits={edits} setEdits={setEdits} dropped={dropped} />
        </TabsContent>
        <TabsContent value="sites">
          <SourcesTab project={project} />
        </TabsContent>
        <TabsContent value="equipment">
          <EquipmentTab project={project} />
        </TabsContent>
      </Tabs>
      <RetireProject project={project} unsaved={hasUnsavedEdits(project, edits)} list={list} />
    </>
  );
}
