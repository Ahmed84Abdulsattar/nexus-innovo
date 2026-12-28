import { memo, useEffect, useRef } from 'react';
import type { ProjectItem as SharedProjectItem } from '@nexus/shared';
import { orDash, placeOf } from '../format';
import { StateTag } from './StateTag';

/**
 * A project as `useProjectList` returns it: the phase 1 item (`projectPageSchema`). The API also sends the phase 2
 * live fields (`live`, `lastDataAt`, `liveSources`, P2-03); this screen starts reading them in F-1, with
 * `projectLivePageSchema`.
 */
export type ProjectItem = SharedProjectItem;

function ProjectRowBase({
  project,
  stateLabel,
  selected,
  onSelect,
}: {
  project: ProjectItem;
  stateLabel: string | undefined;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // Selecting a pin on the map brings its row into view.
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  const onMap = project.latitude !== null && project.longitude !== null;
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onSelect(project.id)}
      aria-pressed={selected}
      data-project-id={project.id}
      className="flex min-h-14 w-full flex-col gap-1 rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-sm text-fg shadow-card transition hover:border-border-strong hover:shadow-pop aria-pressed:border-primary aria-pressed:bg-selected aria-pressed:ring-1 aria-pressed:ring-primary"
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{project.name}</span>
        <StateTag state={project.state} label={stateLabel} />
      </span>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
        <span>
          <span className="sr-only">Code </span>
          {orDash(project.code)}
        </span>
        <span>
          <span className="sr-only">District </span>
          {placeOf(project)}
        </span>
      </span>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
        <span>Type: {orDash(project.type)}</span>
        <span>{project.equipmentCount} equipment</span>
        {onMap ? null : <span className="font-medium text-fg">Not on map</span>}
      </span>
    </button>
  );
}

/** Memoised: a 500-row list must not redraw every row when one is selected elsewhere. */
export const ProjectRow = memo(ProjectRowBase);
