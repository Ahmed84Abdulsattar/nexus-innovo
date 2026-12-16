import { Link } from 'react-router';
import type { AdminSourceSiteLink } from '@nexus/shared';
import { hasPermission, useAccess } from '../../../auth';
import { Dash } from '../integrations/format';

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
