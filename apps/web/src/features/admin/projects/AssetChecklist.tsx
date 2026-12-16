import { useMemo, type ReactNode } from 'react';
import { MAX_ASSET_IDS_PER_CALL, type AdminAsset } from '@nexus/shared';
import type { useAdminAssets } from '../../../api/queries';
import {
  ErrorState,
  FOCUS_RING,
  isAccessError,
  isRefreshFailure,
  LOAD_MORE_ITEM,
  LoadingState,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
  useLoadMoreFocus,
} from '../../../components/feedback';
import { Button, Tag } from '../../../components/ui';
import { SourceText } from '../linking/fields';
import { LoadMore } from './shared';

/** The chosen assets by id. Kept as records, so a choice survives another search and the dialog can name it. */
export type AssetChoice = ReadonlyMap<string, AdminAsset>;
export const NO_CHOICE: AssetChoice = new Map();

/** The names of a choice, in full up to ten. */
export function ChoiceNames({ assets }: { assets: readonly AdminAsset[] }) {
  const shown = assets.slice(0, 10);
  return (
    <ul className="mt-1 list-disc pl-5">
      {shown.map((asset) => (
        <li key={asset.id}>
          <bdi>{asset.name}</bdi>
        </li>
      ))}
      {assets.length > shown.length ? <li>and {assets.length - shown.length} more</li> : null}
    </ul>
  );
}

/**
 * A cursor-paged list of assets with a checkbox each, as the source reported them. At most as many can be chosen as
 * one call to the API takes.
 */
export function AssetChecklist({
  label,
  query,
  empty,
  choice,
  onChoice,
  lockedWhy,
  where,
}: {
  label: string;
  query: ReturnType<typeof useAdminAssets>;
  empty: ReactNode;
  choice: AssetChoice;
  onChoice: (choice: AssetChoice) => void;
  /** Why this asset cannot be chosen, or null. */
  lockedWhy?: (asset: AdminAsset) => string | null;
  /** The project an asset is in, where the list spans projects. */
  where?: (asset: AdminAsset) => ReactNode;
}) {
  const assets = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const loadMore = useLoadMoreFocus<HTMLUListElement>(assets.length, query.hasNextPage);
  const full = choice.size >= MAX_ASSET_IDS_PER_CALL;

  const toggle = (asset: AdminAsset) => {
    const next = new Map(choice);
    if (!next.delete(asset.id)) next.set(asset.id, asset);
    onChoice(next);
  };
  const free = assets.filter((asset) => !lockedWhy?.(asset) && !choice.has(asset.id));
  const chooseShown = () =>
    onChoice(
      new Map(
        [...choice, ...free.map((asset) => [asset.id, asset] as const)].slice(
          0,
          MAX_ASSET_IDS_PER_CALL,
        ),
      ),
    );

  if (query.isPending) return <LoadingState label="Loading assets…" />;
  // A refused page (403/404) means access ended, so the rows go too; any other failed page keeps them.
  if (showsErrorState(query) && (!query.isFetchNextPageError || isAccessError(query.error))) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (assets.length === 0) return <>{empty}</>;

  return (
    <div className="flex flex-col gap-3" {...REFRESH_FOCUS_TARGET}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-fg-muted" aria-live="polite">
          {assets.length} {assets.length === 1 ? 'asset' : 'assets'} shown, by name
          {query.hasNextPage ? ', more available' : ''}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            aria-disabled={free.length === 0 || full || undefined}
            className="aria-disabled:opacity-60"
            onClick={chooseShown}
          >
            Choose all shown
          </Button>
          <Button
            variant="secondary"
            aria-disabled={choice.size === 0 || undefined}
            className="aria-disabled:opacity-60"
            onClick={() => onChoice(NO_CHOICE)}
          >
            Clear the selection
          </Button>
        </div>
      </div>
      {isRefreshFailure(query) && !query.isFetchNextPageError ? (
        <RefreshFailedNote query={query} label={label} />
      ) : null}
      {full ? (
        <p className="text-sm font-medium">
          {MAX_ASSET_IDS_PER_CALL} assets are chosen, the most for one change. Do the rest in a
          second one.
        </p>
      ) : null}
      <ul
        ref={loadMore.list}
        tabIndex={-1}
        aria-label={label}
        className={`divide-y divide-border border-y border-border ${FOCUS_RING}`}
      >
        {assets.map((asset) => {
          const why = lockedWhy?.(asset) ?? null;
          const chosen = choice.has(asset.id);
          return (
            <li key={asset.id} {...LOAD_MORE_ITEM} className={FOCUS_RING}>
              <label className="flex min-h-11 items-start gap-3 p-3 has-enabled:cursor-pointer has-enabled:hover:bg-surface">
                <input
                  type="checkbox"
                  checked={chosen}
                  disabled={why !== null || (full && !chosen)}
                  onChange={() => toggle(asset)}
                  className="mt-0.5 size-5 shrink-0"
                />
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block font-medium [overflow-wrap:anywhere]">
                    <bdi>{asset.name}</bdi>
                  </span>
                  <span className="mt-0.5 block text-xs text-fg-muted [overflow-wrap:anywhere]">
                    Type: <SourceText value={asset.sourceTypeName} why="The source gave no type" />
                    {' · '}Id: {asset.externalId} ({asset.sourceSystem})
                  </span>
                  {where ? (
                    <span className="mt-0.5 block text-xs [overflow-wrap:anywhere]">
                      {where(asset)}
                    </span>
                  ) : null}
                  {why ? <span className="mt-0.5 block text-xs font-medium">{why}</span> : null}
                  {asset.kind === 'site_metric' || asset.retired ? (
                    <span className="mt-1 flex flex-wrap gap-1.5">
                      {asset.kind === 'site_metric' ? (
                        <Tag label="Site reading, not equipment" />
                      ) : null}
                      {asset.retired ? <Tag label="Retired" hollow /> : null}
                    </span>
                  ) : null}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <LoadMore query={query} label="Load more assets" onPress={loadMore.pressed} />
    </div>
  );
}
