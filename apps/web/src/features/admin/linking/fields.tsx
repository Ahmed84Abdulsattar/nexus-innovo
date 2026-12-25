import { Link } from 'react-router';
import type { AdminSourceSiteLink } from '@nexus/shared';
import { hasPermission, useAccess } from '../../../auth';
import { Dash } from '../integrations/format';
import { needsProjects, type LinkProblem } from './reasons';

/** A link to a project's page, with its name as Nexus holds it. */
export function ProjectLink({ id, name }: { id: string; name: string | null | undefined }) {
  return (
    <Link
      to={`/projects/${encodeURIComponent(id)}`}
      className="inline-flex min-h-11 items-center font-medium underline underline-offset-2"
    >
      <bdi>{name ?? 'Unnamed project'}</bdi>
    </Link>
  );
}

/**
 * The way to the admin Projects screen, where a site is linked or unlinked, a project restored and equipment moved:
 * the list, or one project on its DATOMS sites. Nothing for a person who may not open it.
 */
export function AdminProjectsLink({
  project,
}: {
  project?: { id: string; name: string | null | undefined };
}) {
  if (!hasPermission(useAccess(), 'admin.projects.manage')) return null;
  return (
    <Link
      to={
        project ? `/admin/projects/${encodeURIComponent(project.id)}?tab=sites` : '/admin/projects'
      }
      className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-2"
    >
      {project ? (
        <>
          Manage in Admin, Projects
          <span className="sr-only">: {project.name ?? 'Unnamed project'}</span>
        </>
      ) : (
        'Open Admin, Projects'
      )}
    </Link>
  );
}

/** How the link was made, in words (ADR 0012 section 4). */
export const LINK_METHODS: Record<AdminSourceSiteLink['linkMethod'], string> = {
  created: 'Nexus created the project from this site',
  auto_name: 'Nexus linked them by the same name',
  admin: 'Linked by an administrator',
};

/** A name or type as the source gave it (any script: `bdi` keeps its direction to itself), or "—". */
export function SourceText({ value, why }: { value: string | null | undefined; why: string }) {
  return value === null || value === undefined ? <Dash why={why} /> : <bdi>{value}</bdi>;
}

/** A position exactly as the source gave it: the stored numbers, not rounded and not drawn on a map. */
export function SitePosition({
  latitude,
  longitude,
}: {
  latitude: number | null | undefined;
  longitude: number | null | undefined;
}) {
  if (typeof latitude !== 'number' || typeof longitude !== 'number') {
    return <Dash why="The source gave no position" />;
  }
  return (
    <span className="tabular-nums">
      <span className="whitespace-nowrap">Latitude {String(latitude)},</span>{' '}
      <span className="whitespace-nowrap">longitude {String(longitude)}</span>
    </span>
  );
}

/** What linking a site to a project does to its equipment. Every confirm that links a site says this. */
export function LinkConsequences() {
  return (
    <>
      <p className="mt-2 font-medium text-fg">
        At the next catalogue run, the equipment of this site that was never in a project joins this
        one. Everyone who can see this project then also sees its earlier readings.
      </p>
      <p className="mt-2">
        Unlinking the site later does not take that equipment out again. Equipment that is in a
        project, or was taken out of one, does not move.
      </p>
    </>
  );
}

/** Why the API refused a change, inside the dialog. */
export function Refused({ problem }: { problem: LinkProblem }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm"
    >
      <p className="font-semibold">{problem.title}</p>
      <p className="mt-1">{problem.message}</p>
      {needsProjects(problem.message) ? <AdminProjectsLink /> : null}
      {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
    </div>
  );
}
