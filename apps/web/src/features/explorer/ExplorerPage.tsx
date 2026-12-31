import { useCallback, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { EXPLORER_MAX_SERIES, type ExplorerSeriesRef } from '@nexus/shared';
import { useExplorerProjects, useExplorerQuery } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { ChartBusyOverlay, EmptyState, LoadingState, NotFound } from '../../components/feedback';
import { Button, Card, CardTitle, PageHeading } from '../../components/ui';
import type { ReportTarget } from '../data-issues';
import { AddSeries } from './components/AddSeries';
import { ExplorerChart } from './components/ExplorerChart';
import { ExplorerError } from './components/ExplorerError';
import { ExportButton } from './components/ExportButton';
import { ParameterTiles } from './components/ParameterTiles';
import { DeviceSelect, ProjectSelect } from './components/Pickers';
import { RangeBar } from './components/RangeBar';
import { SeriesBar } from './components/SeriesBar';
import { describeQueryError } from './errors';
import { utcMsToDubaiLocal } from './time';
import {
  queryBody,
  readSelection,
  sameSeries,
  windowOf,
  writeSelection,
  type Selection,
} from './selection';

/** Presets end at the minute the range was picked or refreshed, so the request is stable. */
const nowToMinute = () => Math.floor(Date.now() / 60_000) * 60_000;

/** Brings the chart into view after a tile is picked when it is off screen (phone and tablet). */
function reveal(element: HTMLElement | null) {
  if (!element || typeof element.getBoundingClientRect !== 'function') return;
  const top = element.getBoundingClientRect().top;
  if (top < 0 || top > window.innerHeight * 0.6) element.scrollIntoView?.({ block: 'start' });
}

/**
 * Data explorer (S7-03, R-50): pick a site and a device, see the latest value of every parameter it
 * reports, and chart any of them over 24 h, 7 days, 30 days or a custom Dubai range, with up to 8
 * series from any device in scope and the previous period. Values are Nexus's stored rollups of what
 * DATOMS reported (min / avg / max per bucket); nothing is summed across series and gaps stay gaps.
 */
export function ExplorerPage() {
  const access = useAccess();
  const [params, setParams] = useSearchParams();
  const selection = useMemo(() => readSelection(params), [params]);
  const [anchor, setAnchor] = useState(nowToMinute);
  const chartRef = useRef<HTMLDivElement>(null);

  const canUse = hasPermission(access, 'explorer.use');
  const canExport = hasPermission(access, 'explorer.export');
  const canReadAssets = hasPermission(access, 'asset.read');
  // The site picker's own list (one cached query): the project names a data issue report shows.
  const canListProjects = hasPermission(access, 'portfolio.read');
  const projects = useExplorerProjects(canUse && canListProjects);

  const update = useCallback(
    (patch: Partial<Selection>) =>
      setParams(writeSelection({ ...readSelection(params), ...patch }), { replace: true }),
    [params, setParams],
  );

  const timeWindow = windowOf(selection, anchor);
  const body = queryBody(selection, timeWindow);
  const query = useExplorerQuery(canUse ? body : undefined);

  const labelOf = useCallback(
    (ref: ExplorerSeriesRef) => {
      const s = query.data?.series.find((item) => sameSeries(item, ref));
      return s ? `${s.assetName} · ${s.displayName ?? s.parameter}` : ref.parameter;
    },
    [query.data],
  );

  if (!canUse) return <NotFound />;

  /** The series' project, device, parameter and the chart's range; nothing when the project or range is not known. */
  const reportTargetOf = (ref: ExplorerSeriesRef): ReportTarget | undefined => {
    const projectId =
      selection.projectOf[ref.assetId] ??
      (ref.assetId === selection.asset ? selection.project : undefined);
    if (projectId === undefined || 'error' in timeWindow) return undefined;
    const series = query.data?.series.find((item) => sameSeries(item, ref));
    const listed = canListProjects
      ? projects.data?.pages.flatMap((page) => page.items).find((item) => item.id === projectId)
      : undefined;
    return {
      context: 'explorer',
      project: { id: projectId, name: listed?.name ?? null },
      asset: { id: ref.assetId, name: series?.assetName ?? null },
      parameter: { key: ref.parameter, displayName: series?.displayName ?? null },
      dataFrom: timeWindow.from,
      dataTo: timeWindow.to,
    };
  };

  const chartedKeys = new Set(
    selection.series.filter((s) => s.assetId === selection.asset).map((s) => s.parameter),
  );
  const full = selection.series.length >= EXPLORER_MAX_SERIES;

  const chartOnly = (parameter: string) => {
    if (!selection.asset) return;
    update({
      series: [{ assetId: selection.asset, parameter }],
      projectOf: selection.project ? { [selection.asset]: selection.project } : {},
    });
    reveal(chartRef.current);
  };
  const add = (ref: ExplorerSeriesRef, projectId: string | undefined) => {
    if (full || selection.series.some((s) => sameSeries(s, ref))) return;
    update({
      series: [...selection.series, ref],
      projectOf: {
        ...selection.projectOf,
        ...(projectId ? { [ref.assetId]: projectId } : {}),
      },
    });
  };

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading
        eyebrow="Data"
        title="Data explorer"
        description="Every value DATOMS reports for the devices of your projects, as Nexus stored it. Times are Dubai time."
      />
      <div className="mt-4 grid gap-4 md:gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:grid-rows-[auto_1fr] lg:items-start">
        <Card aria-labelledby="explorer-pick" className="min-w-0 lg:col-start-1 lg:row-start-1">
          <CardTitle id="explorer-pick">Site and device</CardTitle>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
            <ProjectSelect
              id="explorer-project"
              value={selection.project}
              onChange={(project) => update({ project, asset: undefined })}
            />
            <DeviceSelect
              id="explorer-device"
              projectId={selection.project}
              value={selection.asset}
              canReadAssets={canReadAssets}
              onChange={(asset) => update({ asset })}
            />
          </div>
        </Card>

        <Card
          aria-labelledby="explorer-chart"
          className="min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1"
        >
          <div ref={chartRef} className="scroll-mt-4" />
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
            <CardTitle id="explorer-chart" className="mb-0">
              Chart
            </CardTitle>
            {canExport ? <ExportButton key={JSON.stringify(body)} body={body} /> : null}
          </div>
          <div className="space-y-4">
            <SeriesBar
              series={selection.series}
              labelOf={labelOf}
              reportTargetOf={reportTargetOf}
              onRemove={(ref) =>
                update({ series: selection.series.filter((s) => !sameSeries(s, ref)) })
              }
              onClear={() => update({ series: [] })}
            />
            <RangeBar
              key={`range:${selection.from ?? ''}|${selection.to ?? ''}`}
              selection={selection}
              windowError={'error' in timeWindow ? timeWindow.error : undefined}
              onRange={(range) => {
                if (range === 'custom') {
                  // Start from the window on screen, so the fields are never empty.
                  const shown = 'error' in timeWindow ? undefined : timeWindow;
                  update({
                    range,
                    from: selection.from ?? (shown && utcMsToDubaiLocal(Date.parse(shown.from))),
                    to: selection.to ?? (shown && utcMsToDubaiLocal(Date.parse(shown.to))),
                  });
                  return;
                }
                setAnchor(nowToMinute());
                update({ range });
              }}
              onCustom={(from, to) => update({ range: 'custom', from, to })}
              onResolution={(resolution) => update({ resolution })}
              onCompare={(compare) => update({ compare })}
              onRefresh={() => setAnchor(nowToMinute())}
              refreshing={body !== undefined && query.isFetching}
            />
            {selection.series.length === 0 ? (
              <EmptyState
                title="Nothing charted yet"
                message="Pick a site and a device, then choose a parameter tile to chart it."
              />
            ) : body === undefined ? null : query.isPending ? (
              <LoadingState label="Loading the chart data…" />
            ) : query.isError ? (
              <ExplorerError
                view={describeQueryError(query.error)}
                retrying={query.isFetching}
                onRetry={() => void query.refetch()}
                action={
                  <Button variant="secondary" onClick={() => update({ series: [] })}>
                    Remove all series
                  </Button>
                }
              />
            ) : (
              <ChartBusyOverlay busy={query.isFetching} label="Updating the chart…">
                <ExplorerChart
                  response={query.data}
                  compare={selection.compare}
                  resolutionChosen={selection.resolution !== 'auto'}
                />
              </ChartBusyOverlay>
            )}
            <AddSeries
              key={`add:${selection.project ?? ''}|${selection.asset ?? ''}`}
              series={selection.series}
              initialProject={selection.project}
              initialAsset={selection.asset}
              canReadAssets={canReadAssets}
              onAdd={add}
            />
          </div>
        </Card>

        <Card aria-labelledby="explorer-tiles" className="min-w-0 lg:col-start-1 lg:row-start-2">
          <CardTitle id="explorer-tiles">Latest values</CardTitle>
          {selection.asset ? (
            <ParameterTiles
              assetId={selection.asset}
              canReadLatest={canReadAssets}
              chartedKeys={chartedKeys}
              canAdd={!full}
              showAdd={selection.series.length > 0}
              onChart={chartOnly}
              onAdd={(parameter) =>
                add({ assetId: selection.asset!, parameter }, selection.project)
              }
            />
          ) : (
            <EmptyState
              title="No device chosen"
              message="Choose a site and a device to see the latest value of every parameter it reports."
            />
          )}
        </Card>
      </div>
    </main>
  );
}
