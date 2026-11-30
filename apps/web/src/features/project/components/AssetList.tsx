import type { ProjectAssetItem } from '@nexus/shared';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState } from '../../../components/feedback';
import { Button } from '../../../components/ui';
import { NO_STATUS_LABEL } from '../format';
import { Freshness } from './Freshness';
import { StatusTag } from './StatusTag';

/** Rows drawn before "Show more": a 5,000-asset project must not paint 5,000 rows at once. */
export const ASSET_ROWS_STEP = 100;

export const hasPosition = (asset: ProjectAssetItem) =>
  asset.latitude !== null && asset.longitude !== null;

function AssetRowBase({
  asset,
  selected,
  onSelect,
}: {
  asset: ProjectAssetItem;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  // Selecting a pin on the map brings its row into view.
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  return (
    <button
      ref={ref}
      type="button"
      onClick={() => onSelect(asset.id)}
      aria-pressed={selected}
      data-asset-id={asset.id}
      className="flex min-h-14 w-full flex-col gap-1 rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-sm text-fg shadow-card transition hover:border-border-strong hover:shadow-pop aria-pressed:border-primary aria-pressed:bg-selected aria-pressed:ring-1 aria-pressed:ring-primary"
    >
      <span className="flex items-start justify-between gap-2">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{asset.name}</span>
        <StatusTag sourceValue={asset.statusSourceValue} display={asset.statusDisplay} />
      </span>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-fg-muted">
        <span>
          <span className="sr-only">Type </span>
          {asset.assetTypeName ?? 'Unmapped type'}
        </span>
        {hasPosition(asset) ? null : <span className="font-medium text-fg">No position</span>}
      </span>
      <Freshness lastPacketAt={asset.lastPacketAt} stale={asset.stale} offline={asset.offline} />
    </button>
  );
}

/** Memoised: a long list must not redraw every row when one is selected elsewhere. */
const AssetRow = memo(AssetRowBase);

const ALL = '';

/**
 * The asset list of the project page (R-21, R-30): every physical asset the API returned, with its
 * DATOMS status, freshness and "No position" when it has no pin. Search by name and a status filter
 * work on the loaded list; the status options are the labels present in the data, never a fixed list.
 */
export function AssetList({
  assets,
  selectedId,
  onSelect,
}: {
  assets: readonly ProjectAssetItem[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
}) {
  const [text, setText] = useState('');
  const [status, setStatus] = useState(ALL);
  const [shown, setShown] = useState(ASSET_ROWS_STEP);

  const statusOptions = useMemo(
    () => [...new Set(assets.map((a) => a.statusSourceValue ?? NO_STATUS_LABEL))].sort(),
    [assets],
  );
  const filtered = useMemo(() => {
    const needle = text.trim().toLowerCase();
    return assets.filter(
      (a) =>
        (needle === '' || a.name.toLowerCase().includes(needle)) &&
        (status === ALL || (a.statusSourceValue ?? NO_STATUS_LABEL) === status),
    );
  }, [assets, text, status]);

  // A selected asset below the cut stays reachable: it is always drawn.
  const visible = useMemo(() => {
    const head = filtered.slice(0, shown);
    if (selectedId && !head.some((a) => a.id === selectedId)) {
      const selected = filtered.find((a) => a.id === selectedId);
      if (selected) head.push(selected);
    }
    return head;
  }, [filtered, shown, selectedId]);

  if (assets.length === 0) {
    return (
      <EmptyState
        title="No assets yet"
        message="No equipment is assigned to this project, or the source has not reported any."
      />
    );
  }
  const onMap = filtered.filter(hasPosition).length;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row lg:flex-col xl:flex-row">
        <div className="min-w-0 flex-1">
          <label htmlFor="asset-search" className="sr-only">
            Search assets by name
          </label>
          <input
            id="asset-search"
            type="search"
            value={text}
            maxLength={100}
            placeholder="Search by name"
            autoComplete="off"
            onChange={(event) => {
              setText(event.target.value);
              setShown(ASSET_ROWS_STEP);
            }}
            className="block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg placeholder:text-fg-muted"
          />
        </div>
        {statusOptions.length > 1 ? (
          <div className="sm:w-44 lg:w-auto xl:w-44">
            <label htmlFor="asset-status" className="sr-only">
              Filter by DATOMS status
            </label>
            <select
              id="asset-status"
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setShown(ASSET_ROWS_STEP);
              }}
              className="block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg"
            >
              <option value={ALL}>All statuses</option>
              {statusOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>
      <p className="text-sm text-fg-muted" aria-live="polite">
        {filtered.length === assets.length
          ? `${assets.length} ${assets.length === 1 ? 'asset' : 'assets'}, ${onMap} on the map`
          : `${filtered.length} of ${assets.length} assets, ${onMap} on the map`}
      </p>
      {filtered.length === 0 ? (
        <EmptyState
          title="No assets match"
          message="Nothing matches this search and status."
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setText('');
                setStatus(ALL);
              }}
            >
              Clear search
            </Button>
          }
        />
      ) : (
        <ul aria-label="Assets" className="flex flex-col gap-2">
          {visible.map((asset) => (
            <li key={asset.id}>
              <AssetRow asset={asset} selected={asset.id === selectedId} onSelect={onSelect} />
            </li>
          ))}
        </ul>
      )}
      {filtered.length > shown ? (
        <Button variant="secondary" onClick={() => setShown((n) => n + ASSET_ROWS_STEP)}>
          Show more assets ({filtered.length - shown} more)
        </Button>
      ) : null}
    </div>
  );
}
