import type { ProjectAssetItem, ProjectDetail } from '@nexus/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/errors';
import { useProject, useProjectAssets } from '../../api/queries';
import { ErrorState, LoadingState, NotFound } from '../../components/feedback';
import { MapView, ModeSwitch, iconForAssetType } from '../../components/map';
import type { MapFocus, MapMarker, MapMode } from '../../components/map';
import { Button, PageHeading } from '../../components/ui';
import { AssetList } from './components/AssetList';
import { EnergyBox } from './components/EnergyBox';
import { EquipmentBox } from './components/EquipmentBox';
import { ProjectStateTag } from './components/ProjectStateTag';
import { panelId, ProjectViewTabs, tabId, type ProjectView } from './components/ProjectViewTabs';
import { useAssetAccess } from './useAssetAccess';

/** The map centres on one asset at this zoom (a site is a few hundred metres wide). */
const ASSET_ZOOM = 17;
const SITE_ZOOM = 15;

/** The query-string key of the selected asset, so a link reproduces the selection. */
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

function ProjectView({ project }: { project: ProjectDetail }) {
  const access = useAssetAccess();
  const assets = useProjectAssets(project.id, access.allowed && !access.resolving);
  const [params, setParams] = useSearchParams();
  const [mode, setMode] = useState<MapMode>('2d');
  const [view, setView] = useState<ProjectView>('map');
  const [focus, setFocus] = useState<MapFocus | undefined>(undefined);

  const items = useMemo(
    () => assets.data?.pages.flatMap((page) => page.items) ?? [],
    [assets.data],
  );
  const selectedId = params.get(ASSET_PARAM) ?? undefined;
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
      if (asset && asset.latitude !== null && asset.longitude !== null) {
        setFocus({ lat: asset.latitude, lng: asset.longitude, zoom: ASSET_ZOOM });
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

  const place = [project.district, project.emirate].filter(Boolean).join(', ');

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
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
        actions={
          <Button asChild variant="secondary">
            <Link to="/">Back to portfolio</Link>
          </Button>
        }
      />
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
          <div
            id={panelId('boxes')}
            role="tabpanel"
            aria-labelledby={tabId('boxes')}
            className={`grid min-w-0 gap-4 md:grid-cols-2 lg:grid-cols-1 ${view === 'boxes' ? '' : 'max-md:hidden'}`}
          >
            <EquipmentBox projectId={project.id} />
            <EnergyBox projectId={project.id} />
          </div>
          <section
            id={panelId('list')}
            role="tabpanel"
            aria-labelledby={tabId('list')}
            className={`min-w-0 rounded-lg border border-border bg-surface p-4 ${view === 'list' ? '' : 'max-md:hidden'}`}
          >
            <h2 className="mb-3 text-lg font-semibold tracking-tight">Assets</h2>
            {!access.allowed ? (
              <p className="text-sm text-fg-muted">The asset list is not available to your role.</p>
            ) : assets.isPending ? (
              <LoadingState label="Loading assets" />
            ) : assets.isError && !assets.isFetchNextPageError ? (
              <ErrorState
                error={assets.error}
                retrying={assets.isFetching}
                onRetry={() => void assets.refetch()}
              />
            ) : (
              <>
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
  const project = useProject(projectId);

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
  if (project.isError) {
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
  return <ProjectView key={project.data.id} project={project.data} />;
}
