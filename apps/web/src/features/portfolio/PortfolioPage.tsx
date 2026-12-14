import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConfig, useProjectList, useProjectsSummary } from '../../api/queries';
import { FOCUS_RING, isAccessError, REFRESH_FOCUS_TARGET } from '../../components/feedback';
import { MapView, ModeSwitch } from '../../components/map';
import type { MapFocus, MapMarker, MapMode } from '../../components/map';
import { PageHeading } from '../../components/ui';
import { FilterBar } from './components/FilterBar';
import { ProjectCard } from './components/ProjectCard';
import { ProjectList } from './components/ProjectList';
import type { ProjectItem } from './components/ProjectRow';
import { SearchBox } from './components/SearchBox';
import { SummaryTiles } from './components/SummaryTiles';
import { panelId, tabId, ViewTabs, type PortfolioView } from './components/ViewTabs';
import { hasActiveFilters, usePortfolioFilters } from './filters';

/** The map centres on a picked project at this standard web-map zoom (a city district). */
const SELECT_ZOOM = 12;

/** Whether an element is laid out (not inside a hidden tab panel). */
function isShown(element: HTMLElement): boolean {
  return typeof element.checkVisibility === 'function' ? element.checkVisibility() : true;
}

/** Where focus goes when the card closes: what had it at the pick, and the phone tab then open. */
interface ReturnPoint {
  element: HTMLElement | null;
  view: PortfolioView;
  projectId: string;
}

/**
 * Portfolio (R-10, R-13): the UAE map and a side panel with summary tiles, search, filters and the
 * project list. Everything shown is what `GET /v1/projects` and `/summary` return; a missing value
 * is "—". Search, filters, sort and the selected project live in the URL, so a link reproduces the
 * view, and the map markers are the same filtered list as the rows.
 *
 * Picking a project, by its marker on the map or its row in the list, does the same thing: the row
 * is marked, the marker gets a ring, the map centres on it and a card with "Open project" opens
 * over the map (`?project=<id>`). Esc or the card's close button closes it and returns focus. The
 * list is the keyboard way to every project; clicking a cluster zooms in.
 */
export function PortfolioPage() {
  const config = useConfig();
  const summary = useProjectsSummary();
  const { filters, update, clear, selectedId, setSelectedId } = usePortfolioFilters();
  // The pins and rows refresh every 60 s while the tab is visible (ADR 0017); the camera, the
  // selected project and its card stay as they are.
  const list = useProjectList(filters, { refresh: true });
  const [mode, setMode] = useState<MapMode>('2d');
  const [view, setView] = useState<PortfolioView>('map');
  const [focus, setFocus] = useState<MapFocus | undefined>(undefined);

  // Access ended (a refresh of the list or the summary answered 403 or 404): cached projects are not
  // drawn any more, so no pins, no rows and no card (the project page rule, ADR 0017 item 4).
  const lost = isAccessError(list.error) || isAccessError(summary.error);
  const items = useMemo(
    () => (lost ? [] : (list.data?.pages.flatMap((page) => page.items) ?? [])),
    [lost, list.data],
  );
  const stateLabels = useMemo(
    () =>
      new Map((config.data?.enums.projectStates ?? []).map((entry) => [entry.key, entry.label])),
    [config.data],
  );
  const stateLabel = useCallback((state: string) => stateLabels.get(state), [stateLabels]);

  // Keyset paging: keep asking for the next page until the API has no more, so the pins are the
  // whole filtered list (a failed page stops the loop and shows "Load more projects").
  const { hasNextPage, isFetching, isFetchNextPageError, isPlaceholderData, fetchNextPage } = list;
  // The page count is a dependency on purpose: a fast page can finish inside one render, so the
  // flags alone would look unchanged and the loop would stall.
  const pageCount = list.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError && !isPlaceholderData) {
      void fetchNextPage();
    }
  }, [hasNextPage, isFetching, isFetchNextPageError, isPlaceholderData, fetchNextPage, pageCount]);

  // A project without coordinates is listed ("Not on map") but never placed on the map. The
  // marker colour is the project state from the API; the site glyph is the same for every project.
  const markers = useMemo<MapMarker[]>(
    () =>
      items.flatMap((p) =>
        p.latitude === null || p.longitude === null
          ? []
          : [
              {
                id: p.id,
                kind: 'project' as const,
                lat: p.latitude,
                lng: p.longitude,
                icon: 'site',
                colorKey: p.state,
                label: p.name,
                selected: p.id === selectedId,
              },
            ],
      ),
    [items, selectedId],
  );

  // When the search or filters change, frame the pins of the new result once it is complete.
  const fitted = useRef('');
  const filterKey = [filters.q, filters.state, filters.type, filters.district].join('|');
  const settled = list.status === 'success' && !hasNextPage && !isFetching;
  useEffect(() => {
    if (settled && markers.length > 0 && fitted.current !== filterKey) {
      fitted.current = filterKey;
      if (hasActiveFilters(filters)) setFocus({ fitTo: 'markers' });
    }
  }, [settled, markers.length, filterKey, filters]);

  const selected = items.find((p) => p.id === selectedId);

  const centreOn = useCallback((p: ProjectItem | undefined) => {
    if (p && p.latitude !== null && p.longitude !== null) {
      setFocus({ lat: p.latitude, lng: p.longitude, zoom: SELECT_ZOOM });
    }
  }, []);

  // A link with ?project= opens the card and centres the map on the project once it is loaded.
  // After this (or after any pick) the camera follows picks only.
  const centred = useRef(false);
  useEffect(() => {
    if (!settled || centred.current || !selected) return;
    centred.current = true;
    centreOn(selected);
  }, [settled, selected, centreOn]);

  // The open tab, read by `select` through a ref so the callback (and with it every memoised row)
  // does not change when the tab does.
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  const returnTo = useRef<ReturnPoint | undefined>(undefined);
  // Bumped on every pick, so the card takes focus even when the same project is picked again.
  const [cardFocusKey, setCardFocusKey] = useState(0);

  // A pick from a marker or a row: select, ring, centre and open the card. On a phone a pick from
  // the List tab shows the Map tab, where the card is.
  const select = useCallback(
    (id: string) => {
      const active = document.activeElement;
      // A pick while focus is in the card keeps the first return point (the card is replaced).
      const inCard = active instanceof HTMLElement && active.closest('[data-project-card]');
      if (!inCard) {
        returnTo.current = {
          element: active instanceof HTMLElement && active !== document.body ? active : null,
          view: viewRef.current,
          projectId: id,
        };
      }
      centred.current = true;
      setSelectedId(id);
      setView('map');
      setCardFocusKey((key) => key + 1);
      centreOn(items.find((item) => item.id === id));
    },
    [items, setSelectedId, centreOn],
  );

  // Closing returns to the tab the pick came from; focus is restored after that render.
  const restore = useRef<ReturnPoint | undefined>(undefined);
  const mapPanel = useRef<HTMLDivElement>(null);
  const closeCard = useCallback(() => {
    const back = returnTo.current ?? {
      element: null,
      view: viewRef.current,
      projectId: selectedId ?? '',
    };
    returnTo.current = undefined;
    restore.current = { ...back, projectId: selectedId ?? back.projectId };
    setView(back.view);
    setSelectedId(undefined);
  }, [selectedId, setSelectedId]);

  // Focus goes to the element that opened the card if it is still on screen, else the project's
  // row (when the list is shown), else the map panel.
  useEffect(() => {
    const back = restore.current;
    if (!back || selectedId) return;
    restore.current = undefined;
    const row = [
      ...document.querySelectorAll<HTMLElement>(`#${panelId('list')} [data-project-id]`),
    ].find((el) => el.dataset['projectId'] === back.projectId);
    const target = [back.element, row].find((el) => el?.isConnected && isShown(el));
    (target ?? mapPanel.current)?.focus();
  }, [selectedId, view]);

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading
        eyebrow="Innovo Nexus"
        title="Portfolio"
        description="Construction sites across the UAE."
      />
      <div className="mt-4">
        <SummaryTiles stateLabel={stateLabel} />
      </div>
      <ViewTabs view={view} onChange={setView} />
      <div className="mt-4 grid gap-4 md:gap-6 lg:grid-cols-[1fr_24rem]">
        <div
          ref={mapPanel}
          id={panelId('map')}
          role="tabpanel"
          tabIndex={-1}
          aria-labelledby={tabId('map')}
          className={`min-w-0 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${view === 'map' ? '' : 'max-md:hidden'}`}
        >
          <MapView
            label="Project map"
            mode={mode}
            markers={markers}
            cluster
            focus={focus}
            onMarkerClick={(marker) => select(marker.id)}
            className="h-[60vh] min-h-80 lg:h-[calc(100dvh-14rem)]"
            overlays={
              <>
                <ModeSwitch mode={mode} onChange={setMode} className="absolute top-3 left-3" />
                {selected ? (
                  <ProjectCard
                    project={selected}
                    stateLabel={stateLabel(selected.state)}
                    focusKey={cardFocusKey}
                    onClose={closeCard}
                  />
                ) : null}
              </>
            }
          />
        </div>
        <section
          id={panelId('list')}
          role="tabpanel"
          aria-labelledby={tabId('list')}
          // Focus lands here when "Try again" of a failed list refresh succeeds.
          {...REFRESH_FOCUS_TARGET}
          className={`min-w-0 rounded-lg border border-border bg-surface p-4 ${FOCUS_RING} ${view === 'list' ? '' : 'max-md:hidden'}`}
        >
          <h2 className="mb-3 text-lg font-semibold tracking-tight">Projects</h2>
          <div className="flex flex-col gap-3">
            <SearchBox value={filters.q} onSearch={(q) => update({ q })} />
            <FilterBar
              filters={filters}
              summary={lost ? undefined : summary.data}
              states={config.data?.enums.projectStates ?? []}
              onChange={update}
              onClear={clear}
            />
            {/* The previous result stays visible while a new search loads. */}
            <div
              aria-busy={list.isPlaceholderData}
              className={list.isPlaceholderData ? 'opacity-60' : ''}
            >
              <ProjectList
                query={list}
                items={items}
                onMapCount={markers.length}
                filtered={hasActiveFilters(filters)}
                onClear={clear}
                selectedId={selected?.id}
                onSelect={select}
                stateLabel={stateLabel}
              />
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
