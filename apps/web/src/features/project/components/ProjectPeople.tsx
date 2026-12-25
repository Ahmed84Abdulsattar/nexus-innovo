import type { ProjectDetail } from '@nexus/shared';
import { Missing } from '../../../components/data/Missing';

/**
 * Client, consultant and project manager under the project title (S2-04b, R-13). Innovo's own facts, entered by a
 * Nexus admin (Q62), so no source is named: they are not DATOMS data. "—" when an admin has not entered one.
 */
export function ProjectPeople({
  project,
}: {
  project: Pick<ProjectDetail, 'clientName' | 'consultantName' | 'managerName'>;
}) {
  const people = [
    ['Client', project.clientName],
    ['Consultant', project.consultantName],
    ['Project manager', project.managerName],
  ] as const;
  return (
    <dl
      aria-label="Project people"
      className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-fg-muted"
    >
      {people.map(([label, name]) => (
        <div key={label} className="min-w-0 [overflow-wrap:anywhere]">
          <dt className="inline">{label}: </dt>
          <dd className="inline text-fg">
            {name?.trim() ? <bdi>{name}</bdi> : <Missing srLabel="Not entered" />}
          </dd>
        </div>
      ))}
    </dl>
  );
}
