import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useConfig, useProjectList, useProjectsSummary } from '../../api/queries';
import { MapView, ModeSwitch } from '../../components/map';
import type { MapFocus, MapMarker, MapMode } from '../../components/map';
import { PageHeading } from '../../components/ui';
import { FilterBar } from './components/FilterBar';
import { ProjectList } from './components/ProjectList';
import { SearchBox } from './components/SearchBox';
import { StateTag } from './components/StateTag';
import { SummaryTiles } from './components/SummaryTiles';
import { panelId, tabId, ViewTabs, type PortfolioView } from './components/ViewTabs';
import { hasActiveFilters, usePortfolioFilters } from './filters';

/**
 * Portfolio (R-10, R-13): the UAE map and a side panel with summary tiles, search, filters and the
 * project list. Everything shown is what `GET /v1/projects` and `/summary` return; a missing value
 * is "—". Search, filters and sort live in the URL, so a link reproduces the view, and the map pins
 * are the same filtered list as the rows. Selecting a row or a pin selects the same project.
 */
export function PortfolioPage() {
  const config = useConfig();
  const summary = useProjectsSummary();
  const { filters, update, clear } = usePortfolioFilters();
  const list = useProjectList(filters);
  const [mode, setMode] = useState<MapMode>('2d');
  const [view, setView] = useState<PortfolioView>('map');
  const [focus, setFocus] = useState<MapFocus | undefined>(undefined);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);

  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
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

  // A project without coordinates is listed ("Not on map") but never placed on the map.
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
                icon: 'generic',
                colorKey: p.state,
                label: p.name,
              },
            ],
      ),
    [items],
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

  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
      const p = items.find((item) => item.id === id);
      if (p && p.latitude !== null && p.longitude !== null) {
        setFocus({ lat: p.latitude, lng: p.longitude, zoom: 12 });
      }
    },
    [items],
  );
  const selected = items.find((p) => p.id === selectedId);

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
          id={panelId('map')}
          role="tabpanel"
          aria-labelledby={tabId('map')}
          className={`min-w-0 ${view === 'map' ? '' : 'max-md:hidden'}`}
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
              <ModeSwitch mode={mode} onChange={setMode} className="absolute top-3 left-3" />
            }
          />
          {selected ? (
            <p
              className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-selected p-3 text-sm"
              aria-live="polite"
            >
              <span>Selected: {selected.name}</span>
              <StateTag state={selected.state} label={stateLabel(selected.state)} />
              <Link
                className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
                to={`/projects/${selected.id}`}
              >
                Open project
              </Link>
            </p>
          ) : null}
        </div>
        <section
          id={panelId('list')}
          role="tabpanel"
          aria-labelledby={tabId('list')}
          className={`min-w-0 rounded-lg border border-border bg-surface p-4 ${view === 'list' ? '' : 'max-md:hidden'}`}
        >
          <h2 className="mb-3 text-lg font-semibold tracking-tight">Projects</h2>
          <div className="flex flex-col gap-3">
            <SearchBox value={filters.q} onSearch={(q) => update({ q })} />
            <FilterBar
              filters={filters}
              summary={summary.data}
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
                selectedId={selectedId}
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
