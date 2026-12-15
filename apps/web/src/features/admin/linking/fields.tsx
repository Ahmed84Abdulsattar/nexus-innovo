import { Link } from 'react-router';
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
