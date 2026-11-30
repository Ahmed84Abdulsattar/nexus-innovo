import type { KeyboardEvent } from 'react';

export type ProjectView = 'map' | 'list' | 'boxes';

const TABS: { value: ProjectView; label: string }[] = [
  { value: 'map', label: 'Map' },
  { value: 'list', label: 'List' },
  { value: 'boxes', label: 'Boxes' },
];

export const tabId = (view: ProjectView) => `project-tab-${view}`;
export const panelId = (view: ProjectView) => `project-panel-${view}`;

/**
 * Phone only (`md:hidden`, docs/11): the map, the asset list and the info boxes are tabs. All three
 * panels stay in the page (the others are only hidden), so switching never destroys the map view.
 * Arrow keys move between the tabs; each tab is 44 px high.
 */
export function ProjectViewTabs({
  view,
  onChange,
}: {
  view: ProjectView;
  onChange: (view: ProjectView) => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = TABS.findIndex((tab) => tab.value === view);
    const next =
      event.key === 'Home'
        ? TABS[0]!
        : event.key === 'End'
          ? TABS[TABS.length - 1]!
          : TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]!;
    onChange(next.value);
    document.getElementById(tabId(next.value))?.focus();
  }
  return (
    // The focusable tabs inside handle focus; the list only relays arrow keys to them.
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus
    <div
      role="tablist"
      aria-label="Project view"
      onKeyDown={onKeyDown}
      className="mt-4 flex gap-1 border-b border-border md:hidden"
    >
      {TABS.map((tab) => (
        <button
          key={tab.value}
          id={tabId(tab.value)}
          type="button"
          role="tab"
          aria-selected={view === tab.value}
          aria-controls={panelId(tab.value)}
          tabIndex={view === tab.value ? 0 : -1}
          onClick={() => onChange(tab.value)}
          className="-mb-px min-h-11 min-w-24 border-b-2 border-transparent px-4 text-sm font-medium text-fg-muted aria-selected:border-primary aria-selected:font-semibold aria-selected:text-fg"
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
