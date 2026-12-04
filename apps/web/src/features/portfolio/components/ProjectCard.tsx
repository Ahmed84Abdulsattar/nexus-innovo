import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { Button } from '../../../components/ui';
import { orDash, placeOf } from '../format';
import type { ProjectItem } from './ProjectRow';
import { StateTag } from './StateTag';

/**
 * The card of the selected project, docked over the portfolio map (bottom left; full width on a
 * phone, above the map attribution). Built in React, outside the map: ArcGIS popups stay disabled,
 * and every value (the name comes from the database) is rendered as text, never as HTML. It shows
 * the name, the code, the state as text with its token, the place as the list shows it, and
 * "Open project". Esc or the close button closes it; the page returns focus.
 *
 * `focusKey` moves focus into the card when it changes (a pick from the map or the list), so a
 * keyboard or screen reader user lands on it; a card opened by a link does not take focus.
 */
export function ProjectCard({
  project,
  stateLabel,
  focusKey,
  onClose,
}: {
  project: ProjectItem;
  stateLabel: string | undefined;
  focusKey: number;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusKey === 0) return;
    // Scroll only as far as needed: a plain focus() centres the card and moves the map up the page.
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focusKey]);

  // Esc anywhere in the card (the card itself, the close button, the link) closes it.
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    element.addEventListener('keydown', onKeyDown);
    return () => element.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="Selected project"
      data-project-card={project.id}
      className="pointer-events-auto absolute inset-x-2 bottom-8 flex flex-col gap-2 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-3 text-fg shadow-pop focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:inset-x-auto sm:left-3 sm:w-80"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-medium text-fg-muted">Selected project</p>
          <h2 className="font-semibold tracking-tight [overflow-wrap:anywhere]">{project.name}</h2>
        </div>
        <Button
          variant="ghost"
          className="-mt-1 -mr-1 shrink-0 px-0"
          aria-label="Close project card"
          onClick={onClose}
        >
          <span aria-hidden="true" className="text-lg leading-none">
            ×
          </span>
        </Button>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <StateTag state={project.state} label={stateLabel} />
        <span>
          <span className="text-fg-muted">Code </span>
          {orDash(project.code)}
        </span>
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="sr-only">Location </span>
          {placeOf(project)}
        </span>
      </p>
      <Button asChild className="w-full sm:w-auto sm:self-start">
        <Link to={`/projects/${project.id}`}>Open project</Link>
      </Button>
    </section>
  );
}
