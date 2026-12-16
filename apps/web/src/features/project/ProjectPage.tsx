import type { ProjectAssetItem, ProjectDetail } from '@nexus/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/errors';
import {
  useEnergySummary,
  useEquipmentSummary,
  useProject,
  useProjectAssets,
} from '../../api/queries';
import { useLayoutMode } from '../../app/layout';
import {
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  REFRESH_FOCUS_TARGET,
  LoadingState,
  NotFound,
  RefreshFailedNote,
  showsErrorState,
} from '../../components/feedback';
import { MapView, ModeSwitch, iconForAssetType } from '../../components/map';
import { hasPermission, useAccess } from '../../auth';
import { useAccessLoss } from '../energy/useAccessLoss';
import { ProjectRecentEvents } from '../notifications';
import type { MapFocus, MapMarker, MapMode } from '../../components/map';
import { Button, PageHeading, SidePanel } from '../../components/ui';
import { AssetDetails } from './components/AssetDetails';
import { AssetList } from './components/AssetList';
import { EnergyBox } from './components/EnergyBox';
import { EquipmentBox } from './components/EquipmentBox';
import { ProjectPeople } from './components/ProjectPeople';
import { ProjectStateTag } from './components/ProjectStateTag';
import { panelId, ProjectViewTabs, tabId, type ProjectView } from './components/ProjectViewTabs';
import { SourceSites } from './components/SourceSites';
import { useAssetAccess } from './useAssetAccess';

/** The map centres on one asset at this zoom (a site is a few hundred metres wide). */
const ASSET_ZOOM = 17;
const SITE_ZOOM = 15;

/** The query-string key of the selected asset, so a link reproduces the open panel. */
const ASSET_PARAM = 'asset';

/** Pins: one per asset with a stored position. Assets without one are listed as "No position". */
function toMarkers(assets: readonly ProjectAssetItem[], selectedId: string | undefined) {
  return assets.flatMap((asset): MapMarker[] =>
    asset.latitude === null || asset.longitude === null
      ? []
      : [
          {
            id: asset.id,
            kind: 'asset',
            lat: asset.latitude,
            lng: asset.longitude,
            icon: iconForAssetType(asset.assetType),
            colorKey: asset.statusDisplay,
            label: asset.name,
            selected: asset.id === selectedId,
          },
        ],
  );
}

function ProjectView({
  project,
  onGone,
  headerNote,
}: {
  project: ProjectDetail;
  onGone: () => void;
  /** The "could not refresh" note of the header's own read, if its last refresh failed. */
  headerNote: ReactNode;
}) {
  const layout = useLayoutMode();
  const access = useAssetAccess();
  const canReadEvents = hasPermission(useAccess(), 'events.read');
  // Pins, list and panel: status and position refresh every 60 s while the tab is visible (ADR
  // 0017). The adapter updates the changed pins in place, so the view, zoom and selection stay.
  const assets = useProjectAssets(project.id, access.allowed && !access.resolving, {
    refresh: true,
  });
  // The boxes own their refresh; these readers of the same queries only watch for lost access.
  const equipment = useEquipmentSummary(project.id);
  const energy = useEnergySummary(project.id);
  // A refresh that answers 404 (the project left the caller's scope) shows not-found; a 403 or 404
  // stops drawing the cached pins (ADR 0017 item 4).
  const lost = useAccessLoss({
    projectId: project.id,
    errors: [assets.error, equipment.error, energy.error],
    assetIds: [],
    onGone,
  });
  const [params, setParams] = useSearchParams();
  const [mode, setMode] = useState<MapMode>('2d');
  const [view, setView] = useState<ProjectView>('map');
  const [focus, setFocus] = useState<MapFocus | undefined>(undefined);

  // Cached data must not outlive the permission: without asset.read there are no items, so no
  // pins, no list rows and no panel.
  const items = useMemo(
    () => (access.allowed && !lost ? (assets.data?.pages.flatMap((page) => page.items) ?? []) : []),
    [access.allowed, lost, assets.data],
  );
  const selectedId = params.get(ASSET_PARAM) ?? undefined;
  const selected = items.find((asset) => asset.id === selectedId);
  const markers = useMemo(() => toMarkers(items, selectedId), [items, selectedId]);

  const select = useCallback(
    (id: string | undefined) => {
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (id) next.set(ASSET_PARAM, id);
          else next.delete(ASSET_PARAM);
          return next;
        },
        { replace: true },
      );
      const asset = items.find((entry) => entry.id === id);
      // Centre on the pin and keep a site-level zoom, so its neighbours stay in view.
      if (asset && asset.latitude !== null && asset.longitude !== null) {
        setFocus({ centerOn: { lat: asset.latitude, lng: asset.longitude } });
      }
    },
    [items, setParams],
  );

  // Frame the site once the asset list is complete: the pins, or the project's own position when
  // there are none (or the list is not available to this user).
  const fitted = useRef(false);
  const settled =
    !access.allowed ||
    assets.isError ||
    (assets.isSuccess && !assets.hasNextPage && !assets.isFetching);
  useEffect(() => {
    if (!settled || fitted.current) return;
    fitted.current = true;
    const first = markers[0];
    if (markers.length === 1 && first) {
      setFocus({ lat: first.lat, lng: first.lng, zoom: ASSET_ZOOM });
    } else if (markers.length > 1) {
      setFocus({ fitTo: 'markers' });
    } else if (project.latitude !== null && project.longitude !== null) {
      setFocus({ lat: project.latitude, lng: project.longitude, zoom: SITE_ZOOM });
    }
  }, [settled, markers, project.latitude, project.longitude]);

  // On a tablet the panel sits below the map: bring it into view when an asset is picked.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selected && layout === 'tablet') panelRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, layout]);

  const place = [project.district, project.emirate].filter(Boolean).join(', ');
  const phone = layout === 'mobile';

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      {/* The header and its "could not refresh" note; focus lands here after a good retry. */}
      <div {...REFRESH_FOCUS_TARGET} className={`rounded-lg ${FOCUS_RING}`}>
        <PageHeading
          eyebrow="Innovo Nexus"
          title={project.name}
          description={
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <ProjectStateTag state={project.state} />
              <span>
                <span className="sr-only">Code </span>
                {project.code ?? '—'}
              </span>
              <span>
                <span className="sr-only">District </span>
                {place === '' ? '—' : place}
              </span>
            </span>
          }
          below={
            <>
              <ProjectPeople project={project} />
              <SourceSites sites={project.sourceSites} />
            </>
          }
          actions={
            <Button asChild variant="secondary">
              <Link to="/">Back to portfolio</Link>
            </Button>
          }
        />
        {headerNote}
      </div>
      <ProjectViewTabs view={view} onChange={setView} />
      <div className="mt-4 grid gap-4 md:gap-6 lg:grid-cols-[minmax(0,13fr)_minmax(0,7fr)]">
        <div
          id={panelId('map')}
          role="tabpanel"
          aria-labelledby={tabId('map')}
          className={`min-w-0 lg:sticky lg:top-4 lg:self-start ${view === 'map' ? '' : 'max-md:hidden'}`}
        >
          <MapView
            label="Site map"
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
        </div>
        <div className="contents lg:flex lg:min-w-0 lg:flex-col lg:gap-4">
          {selected && !phone ? (
            <section
              ref={panelRef}
              aria-label="Selected asset"
              className="min-w-0 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-4 shadow-card"
            >
              <div className="mb-2 flex items-start justify-between gap-2">
                <h2 className="min-w-0 text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">
                  {selected.name}
                </h2>
                <Button
                  variant="secondary"
                  aria-label="Close asset panel"
                  onClick={() => select(undefined)}
                >
                  <span aria-hidden="true">×</span>
                </Button>
              </div>
              <AssetDetails asset={selected} project={project} />
            </section>
          ) : null}
          <div
            id={panelId('boxes')}
            role="tabpanel"
            aria-labelledby={tabId('boxes')}
            className={`grid min-w-0 gap-4 md:grid-cols-2 lg:grid-cols-1 ${view === 'boxes' ? '' : 'max-md:hidden'}`}
          >
            <EquipmentBox project={project} />
            <EnergyBox project={project} />
            {canReadEvents ? (
              <section
                aria-labelledby="recent-events-title"
                className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card md:col-span-2 lg:col-span-1"
              >
                <h2 id="recent-events-title" className="mb-3 text-lg font-semibold tracking-tight">
                  Recent events
                </h2>
                <ProjectRecentEvents projectId={project.id} limit={5} />
              </section>
            ) : null}
          </div>
          <section
            id={panelId('list')}
            role="tabpanel"
            aria-labelledby={tabId('list')}
            {...REFRESH_FOCUS_TARGET}
            className={`min-w-0 rounded-lg border border-border bg-surface p-4 ${FOCUS_RING} ${view === 'list' ? '' : 'max-md:hidden'}`}
          >
            <h2 className="mb-3 text-lg font-semibold tracking-tight">Assets</h2>
            {!access.allowed ? (
              <p className="text-sm text-fg-muted">The asset list is not available to your role.</p>
            ) : assets.isPending ? (
              <LoadingState label="Loading assets" />
            ) : assets.isError && !assets.isFetchNextPageError && showsErrorState(assets) ? (
              <ErrorState
                error={assets.error}
                retrying={assets.isFetching}
                onRetry={() => void assets.refetch()}
              />
            ) : (
              <>
                {/* A failed refresh keeps the rows, the pins and the search (they stay in step). */}
                {isRefreshFailure(assets) && !assets.isFetchNextPageError ? (
                  <RefreshFailedNote query={assets} label="Assets" className="mb-3" />
                ) : null}
                <AssetList assets={items} selectedId={selectedId} onSelect={select} />
                {assets.isFetchNextPageError ? (
                  <div className="mt-3">
                    <Button variant="secondary" onClick={() => void assets.fetchNextPage()}>
                      Load more assets
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>
      </div>
      {phone && selected ? (
        <SidePanel
          open
          onOpenChange={(open) => {
            if (!open) select(undefined);
          }}
          title={selected.name}
          description="Selected asset"
        >
          <AssetDetails asset={selected} project={project} />
        </SidePanel>
      ) : null}
    </main>
  );
}

/**
 * Project page (R-20 to R-25, S4-04): the site map, the equipment and energy boxes and the asset
 * list, all read from the Nexus API. A project outside the user's scope answers 404 and shows the
 * not-found page.
 *
 * TODO(S2-01): the 404 view must not tell a missing project from an out-of-scope one (hard rule 6);
 * the API sends the same problem body for both.
 */
export function ProjectPage() {
  const { projectId = '' } = useParams();
  // The header (name, state, district) refreshes with the rest of the page (ADR 0017).
  const project = useProject(projectId, { refresh: true });
  // Set when a refresh answers 404 (access removed while the page is open).
  const [goneId, setGoneId] = useState<string | null>(null);
  const onGone = useCallback(() => setGoneId(projectId), [projectId]);

  if (goneId === projectId) {
    return (
      <NotFound
        title="Project not found"
        message="This project does not exist, or it is not available to you."
      />
    );
  }
  if (project.isPending) {
    return (
      <main className="mx-auto w-full max-w-[110rem] p-4 md:p-6">
        <PageHeading eyebrow="Innovo Nexus" title="Project" />
        <div className="mt-6">
          <LoadingState label="Loading project" />
        </div>
      </main>
    );
  }
  // A failed first load, or access ended (403/404). A failed refresh keeps the header (below).
  if (project.data === undefined || showsErrorState(project)) {
    if (describeError(project.error).kind === 'not-found') {
      return (
        <NotFound
          title="Project not found"
          message="This project does not exist, or it is not available to you."
        />
      );
    }
    return (
      <main className="mx-auto w-full max-w-[110rem] p-4 md:p-6">
        <PageHeading eyebrow="Innovo Nexus" title="Project" />
        <div className="mt-6">
          <ErrorState
            error={project.error}
            retrying={project.isFetching}
            onRetry={() => void project.refetch()}
          />
        </div>
      </main>
    );
  }
  return (
    <ProjectView
      key={project.data.id}
      project={project.data}
      onGone={onGone}
      headerNote={
        isRefreshFailure(project) ? (
          <RefreshFailedNote query={project} label="Project details" className="mt-3" />
        ) : null
      }
    />
  );
}
