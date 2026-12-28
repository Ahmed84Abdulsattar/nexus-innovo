import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  assetParametersResponseSchema,
  deviceCardSchema,
  explorerResponseSchema,
  type ExplorerQuery,
} from '@nexus/shared';
import { api } from '../client';
import { LIVE_REFRESH_MS } from './refresh';
import { fetchProjects, NO_PROJECT_FILTERS } from './useProjects';

/**
 * The data explorer (S7-03, docs/10 S7-01 rows). Every call reads Nexus's own database through the
 * API, so opening the explorer never changes the DATOMS call volume (CLAUDE.md hard rule 4).
 */
export const explorerKey = ['explorer'] as const;

/** Latest values refresh every 60 s while shown (ADR 0017, docs/11 Live updates). */
export const EXPLORER_LATEST_REFRESH_MS = LIVE_REFRESH_MS;

/**
 * Every project in the caller's scope for the site picker: the hook keeps asking for the next page
 * until the API has no more (keyset paging, `portfolio.read`).
 */
export function useExplorerProjects(enabled = true) {
  const query = useInfiniteQuery({
    queryKey: [...explorerKey, 'projects'],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchProjects(NO_PROJECT_FILTERS, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, pageCount]);
  return query;
}

/** GET /v1/assets/{assetId}/parameters (`explorer.use`): the keys the asset reports, with metadata. */
export async function fetchAssetParameters(assetId: string) {
  const { data } = await api.GET('/v1/assets/{assetId}/parameters', {
    params: { path: { assetId } },
  });
  if (!data) throw new Error('GET /v1/assets/{assetId}/parameters returned no body.');
  return assetParametersResponseSchema.parse(data);
}

export function useAssetParameters(assetId: string | undefined) {
  return useQuery({
    queryKey: [...explorerKey, 'parameters', assetId],
    enabled: assetId !== undefined,
    queryFn: () => fetchAssetParameters(assetId!),
  });
}

/**
 * GET /v1/assets/{assetId} (`asset.read`), the device card API (S6-02). The explorer reads only its
 * `latest` block (every reported value with its packet time) for the parameter tiles.
 */
export async function fetchAssetLatest(assetId: string) {
  const { data } = await api.GET('/v1/assets/{assetId}', { params: { path: { assetId } } });
  if (!data) throw new Error('GET /v1/assets/{assetId} returned no body.');
  return deviceCardSchema.parse(data);
}

export function useAssetLatest(assetId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: [...explorerKey, 'latest', assetId],
    enabled: enabled && assetId !== undefined,
    queryFn: () => fetchAssetLatest(assetId!),
    refetchInterval: EXPLORER_LATEST_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/** POST /v1/explorer/query (`explorer.use`): per-series buckets as stored. Nothing is summed. */
export async function fetchExplorerQuery(body: ExplorerQuery) {
  const { data } = await api.POST('/v1/explorer/query', { body });
  if (!data) throw new Error('POST /v1/explorer/query returned no body.');
  return explorerResponseSchema.parse(data);
}

/** `body` undefined = nothing to chart yet (no request). */
export function useExplorerQuery(body: ExplorerQuery | undefined) {
  return useQuery({
    queryKey: [...explorerKey, 'query', body],
    enabled: body !== undefined,
    queryFn: () => fetchExplorerQuery(body!),
  });
}

/** The CSV of POST /v1/explorer/export and the file name to save it as. */
export interface ExplorerCsv {
  blob: Blob;
  fileName: string | undefined;
}

/** A safe CSV file name: word characters, dots and dashes, no leading dot, ending in `.csv`. */
const SAFE_CSV_NAME = /^[\w-][\w.-]{0,100}\.csv$/i;

/**
 * `attachment; filename="nexus-explorer-2026-11-30.csv"` gives the name; anything else (another
 * extension, a path, a leading dot, odd characters) gives none, and the caller uses its own name.
 * Cross-origin the browser cannot read the header at all (the API does not expose it), so the
 * fallback is the usual case there.
 */
export function fileNameOf(disposition: string | null): string | undefined {
  const match = /filename="?([^";]+)"?/i.exec(disposition ?? '');
  const name = match?.[1]?.trim();
  return name && SAFE_CSV_NAME.test(name) ? name : undefined;
}

/**
 * POST /v1/explorer/export (`explorer.export`): the same body as the query, as CSV. The API audits it
 * and allows one export per user at a time (429), cancels it after 60 s (503) and answers 403 when the
 * `explorer.csv_export` flag is off. The body is always saved as `text/csv`.
 */
export async function exportExplorerCsv(body: ExplorerQuery): Promise<ExplorerCsv> {
  // The bytes, not a Blob: wrapping a Blob in a new Blob only works when both come from the same
  // realm. Under Node 22 + jsdom the fetch Blob is foreign and became the text "[object Blob]".
  const { data, response } = await api.POST('/v1/explorer/export', {
    body,
    parseAs: 'arrayBuffer',
  });
  if (!data) throw new Error('POST /v1/explorer/export returned no body.');
  return {
    blob: new Blob([data], { type: 'text/csv;charset=utf-8' }),
    fileName: fileNameOf(response.headers.get('Content-Disposition')),
  };
}

export function useExplorerExport() {
  return useMutation({ mutationFn: exportExplorerCsv });
}
