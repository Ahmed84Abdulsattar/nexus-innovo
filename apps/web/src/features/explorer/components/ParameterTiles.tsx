import type { AssetParametersResponse, DeviceCard, DeviceValue } from '@nexus/shared';
import { useAssetLatest, useAssetParameters } from '../../../api/queries';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button } from '../../../components/ui';
import { cn } from '../../../components/ui/cn';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { formatByHint, type DisplayFormat } from '../../../lib/format-reported';
import { formatDubaiShort } from '../time';

/** One parameter of the device: its metadata and, when the latest packet holds it, its value. */
export interface Tile {
  key: string;
  displayName: string | null;
  unit: string | null;
  /** The API's display hint (Q84): a Unix time or a duration in seconds; null = as reported. */
  displayFormat: DisplayFormat | null;
  category: string | null;
  /** Only numbers are charted (the API does not chart text). */
  chartable: boolean;
  lastSeenAt: string | null;
  value: DeviceValue | undefined;
}

export interface TileGroup {
  category: string | null;
  tiles: Tile[];
}

/**
 * Every parameter the device reports: the parameter list (`/assets/{id}/parameters`) plus any key of
 * the latest packet that the list does not hold yet. Grouped by the category the API gives, groups
 * in name order and the keys without a category last. Hidden and withheld position keys are left out
 * by the API, so they never appear here.
 */
export function buildTiles(
  parameters: AssetParametersResponse['items'],
  latest: readonly DeviceValue[],
): TileGroup[] {
  const byKey = new Map(latest.map((v) => [v.key, v]));
  const tiles: Tile[] = parameters.map((p) => ({
    key: p.key,
    displayName: p.displayName ?? byKey.get(p.key)?.displayName ?? null,
    unit: p.unit ?? byKey.get(p.key)?.unit ?? null,
    displayFormat: p.displayFormat ?? byKey.get(p.key)?.displayFormat ?? null,
    category: p.category ?? byKey.get(p.key)?.category ?? null,
    chartable: p.dataType === 'number',
    lastSeenAt: p.lastSeenAt,
    value: byKey.get(p.key),
  }));
  const listed = new Set(parameters.map((p) => p.key));
  for (const v of latest) {
    if (listed.has(v.key)) continue;
    tiles.push({
      key: v.key,
      displayName: v.displayName,
      unit: v.unit,
      displayFormat: v.displayFormat ?? null,
      category: v.category,
      chartable: typeof v.value === 'number',
      lastSeenAt: null,
      value: v,
    });
  }
  const groups = new Map<string | null, Tile[]>();
  for (const tile of tiles) {
    const list = groups.get(tile.category) ?? [];
    list.push(tile);
    groups.set(tile.category, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([category, list]) => ({ category, tiles: list }));
}

type ValueState = 'loaded' | 'loading' | 'unavailable';

function TileValue({ tile, state, stale }: { tile: Tile; state: ValueState; stale: boolean }) {
  if (state === 'loading') return <span className="text-sm text-fg-muted">Loading…</span>;
  if (state === 'unavailable') return <span className="text-sm text-fg-muted">Not loaded</span>;
  if (!tile.value) {
    const seen = formatDubaiShort(tile.lastSeenAt);
    return (
      <span className="flex flex-col">
        <span className="text-xl font-semibold">
          <span aria-hidden="true">—</span>
          <span className="sr-only">No value in the latest packet</span>
        </span>
        {seen ? (
          <span className="text-xs text-fg-muted">
            last seen <time dateTime={tile.lastSeenAt!}>{seen}</time>
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <span className="flex flex-col">
      <span
        className={cn('text-xl font-semibold break-words', stale && 'text-fg-muted')}
        data-stale={stale || undefined}
      >
        {formatByHint(tile.value.value, tile.displayFormat) !== null ? (
          // A readable time or duration carries its own unit; the reported value is in the title.
          <ReportedValue
            value={tile.value.value}
            unit={tile.unit}
            displayFormat={tile.displayFormat}
          />
        ) : (
          <>
            <ReportedValue value={tile.value.value} />
            {tile.unit ? <span className="ml-1 text-sm font-normal">{tile.unit}</span> : null}
          </>
        )}
      </span>
      <span className="text-xs text-fg-muted">
        updated <time dateTime={tile.value.ts}>{formatDubaiShort(tile.value.ts)}</time>
      </span>
    </span>
  );
}

function TileCard({
  tile,
  state,
  stale,
  charted,
  canAdd,
  showAdd,
  onChart,
  onAdd,
}: {
  tile: Tile;
  state: ValueState;
  stale: boolean;
  charted: boolean;
  canAdd: boolean;
  showAdd: boolean;
  onChart: () => void;
  onAdd: () => void;
}) {
  const name = tile.displayName ?? tile.key;
  const body = (
    <>
      <span className="block text-sm font-medium break-words">{name}</span>
      <span className="block font-mono text-xs break-all text-fg-muted">
        {tile.displayName ? tile.key : 'raw key, no name yet'}
      </span>
      <span className="mt-2 block">
        <TileValue tile={tile} state={state} stale={stale} />
      </span>
    </>
  );
  return (
    <li
      className={cn(
        'flex min-w-0 flex-col rounded-lg border bg-surface-raised shadow-card',
        charted ? 'border-primary ring-2 ring-primary' : 'border-border',
      )}
    >
      {tile.chartable ? (
        <button
          type="button"
          aria-pressed={charted}
          onClick={onChart}
          className="min-h-11 flex-1 rounded-t-lg p-3 text-left hover:bg-surface"
        >
          {body}
          {charted ? <span className="mt-1 block text-xs font-medium">On the chart</span> : null}
        </button>
      ) : (
        <div className="flex-1 p-3">
          {body}
          <span className="mt-1 block text-xs text-fg-muted">Not a number, so not charted</span>
        </div>
      )}
      {tile.chartable && showAdd && !charted ? (
        <div className="border-t border-border p-1">
          <Button
            variant="ghost"
            className="w-full"
            disabled={!canAdd}
            aria-label={`Add ${name} to the chart`}
            onClick={onAdd}
          >
            + Compare
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function PacketLine({ latest }: { latest: DeviceCard['latest'] }) {
  if (latest.ts === null) {
    return <p className="text-sm text-fg-muted">No packet received from this device yet.</p>;
  }
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
      <span>
        Latest packet <time dateTime={latest.ts}>{formatDubaiShort(latest.ts)}</time> (Dubai)
      </span>
      {latest.stale ? (
        <span className="inline-flex items-center gap-1 font-medium text-fg">
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="none">
            <circle cx="8" cy="8" r="6.5" stroke="currentColor" />
            <path d="M8 4.5V8l2.5 1.5" stroke="currentColor" strokeLinecap="round" />
          </svg>
          Stale
        </span>
      ) : null}
      {latest.offline ? <span className="font-medium text-fg">Offline</span> : null}
    </p>
  );
}

/**
 * The latest value of every parameter of the device, as tiles grouped by category. A tile charts its
 * parameter; "+ Compare" adds it to the chart beside the others (at most 8 series).
 */
export function ParameterTiles({
  assetId,
  canReadLatest,
  chartedKeys,
  canAdd,
  showAdd,
  onChart,
  onAdd,
}: {
  assetId: string;
  canReadLatest: boolean;
  chartedKeys: ReadonlySet<string>;
  canAdd: boolean;
  showAdd: boolean;
  onChart: (key: string) => void;
  onAdd: (key: string) => void;
}) {
  const parameters = useAssetParameters(assetId);
  const latest = useAssetLatest(assetId, canReadLatest);

  if (parameters.isPending) return <LoadingState label="Loading the parameters…" />;
  if (parameters.isError) {
    return (
      <ErrorState
        error={parameters.error}
        retrying={parameters.isFetching}
        onRetry={() => void parameters.refetch()}
      />
    );
  }
  // Cached data must not outlive the permission (same rule as the project page): without
  // `asset.read` nothing from an earlier device card is shown, not even its packet time.
  const latestData = canReadLatest ? latest.data : undefined;
  const values = latestData?.latest.values ?? [];
  const groups = buildTiles(parameters.data.items, values);
  const state: ValueState = !canReadLatest
    ? 'unavailable'
    : latest.isPending
      ? 'loading'
      : latest.isError
        ? 'unavailable'
        : 'loaded';
  const stale = latestData?.latest.stale ?? false;

  return (
    <div className="space-y-4">
      {latestData ? <PacketLine latest={latestData.latest} /> : null}
      {!canReadLatest ? (
        <p className="text-sm text-fg-muted">Latest values are not available to your role.</p>
      ) : null}
      {canReadLatest && latest.isError ? (
        <ErrorState
          error={latest.error}
          retrying={latest.isFetching}
          onRetry={() => void latest.refetch()}
        />
      ) : null}
      {groups.length === 0 ? (
        <EmptyState
          title="No parameters yet"
          message="This device has not reported any parameters to Nexus yet."
        />
      ) : (
        groups.map((group) => {
          const title = group.category ?? 'No group';
          const id = `tiles-${title.replace(/[^\w-]+/g, '-')}`;
          return (
            <section key={title} aria-labelledby={id} className="space-y-2">
              <h3 id={id} className="text-sm font-semibold tracking-wide text-fg-muted uppercase">
                {title} <span className="font-normal normal-case">({group.tiles.length})</span>
              </h3>
              <ul
                aria-label={`${title} parameters`}
                className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3"
              >
                {group.tiles.map((tile) => (
                  <TileCard
                    key={tile.key}
                    tile={tile}
                    state={state}
                    stale={stale}
                    charted={chartedKeys.has(tile.key)}
                    canAdd={canAdd}
                    showAdd={showAdd}
                    onChart={() => onChart(tile.key)}
                    onAdd={() => onAdd(tile.key)}
                  />
                ))}
              </ul>
            </section>
          );
        })
      )}
    </div>
  );
}
