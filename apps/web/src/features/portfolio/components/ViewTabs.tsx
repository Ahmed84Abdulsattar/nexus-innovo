import type { KeyboardEvent } from 'react';

export type PortfolioView = 'map' | 'list';

const TABS: { value: PortfolioView; label: string }[] = [
  { value: 'map', label: 'Map' },
  { value: 'list', label: 'List' },
];

export const tabId = (view: PortfolioView) => `portfolio-tab-${view}`;
export const panelId = (view: PortfolioView) => `portfolio-panel-${view}`;

/**
 * Phone only (`md:hidden`, docs/11): the map and the project list are tabs. Both panels stay in
 * the page (the map is only hidden), so switching never destroys the map view. Arrow keys move
 * between the tabs; each tab is 44 px high.
 */
export function ViewTabs({
  view,
  onChange,
}: {
  view: PortfolioView;
  onChange: (view: PortfolioView) => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next: PortfolioView =
      event.key === 'Home' ? 'map' : event.key === 'End' ? 'list' : view === 'map' ? 'list' : 'map';
    onChange(next);
    document.getElementById(tabId(next))?.focus();
  }
  return (
    // The focusable tabs inside handle focus; the list only relays arrow keys to them.
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus
    <div
      role="tablist"
      aria-label="Portfolio view"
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
