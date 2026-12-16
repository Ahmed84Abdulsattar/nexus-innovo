import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import {
  createDataIssueResponseSchema,
  DATA_ISSUE_MARK_READ_MAX_IDS,
  dataIssuePageSchema,
  dataIssueUnreadCountSchema,
  markDataIssuesReadResponseSchema,
  myDataIssuePageSchema,
  updateDataIssueResponseSchema,
  type CreateDataIssueBody,
  type CreateDataIssueResponse,
  type DataIssueItem,
  type DataIssueListQuery,
  type DataIssuePage,
  type DataIssueUnreadCount,
  type MarkDataIssuesReadBody,
  type MyDataIssueItem,
  type MyDataIssuePage,
  type UpdateDataIssueBody,
} from '@nexus/shared';
import { hasPermission, useAccess } from '../../auth';
import { api } from '../client';
import { LIVE_REFRESH, liveRefresh } from './refresh';

export type {
  DataIssueItem,
  DataIssuePage,
  DataIssueUnreadCount,
  MyDataIssueItem,
  MyDataIssuePage,
};

/**
 * Data issue reports (ADR 0016): notes users write about data they saw. They are not DATOMS events, so
 * they have their own keys and never touch the events cache. Reads and writes Nexus's database only.
 */
export const dataIssuesKey = ['data-issues'] as const;
/** The caller's own reports (`data_issue.report`). */
export const myDataIssuesKey = [...dataIssuesKey, 'mine'] as const;
/** What a recipient reads: the list and the unread count (`data_issue.read`). */
export const receivedDataIssuesKey = [...dataIssuesKey, 'received'] as const;

/**
 * POST /v1/data-issues (`data_issue.report`, scoped). 201 is a new report; 200 is the one already stored when
 * the same report was sent within the duplicate window. Both mean "it is stored", so both resolve the same.
 */
export async function sendDataIssue(body: CreateDataIssueBody): Promise<CreateDataIssueResponse> {
  const { data } = await api.POST('/v1/data-issues', { body });
  if (!data) throw new Error('POST /v1/data-issues returned no body.');
  return createDataIssueResponseSchema.parse(data);
}

/** Sends one report. Never repeated by itself: the person decides to try again. */
export function useSendDataIssue() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: sendDataIssue,
    retry: false,
    // While the browser is offline the request fails at once and the dialog says so. The default would hold it back
    // and send it later, behind the user's back.
    networkMode: 'always',
    onSuccess: () => client.invalidateQueries({ queryKey: myDataIssuesKey }),
  });
}

type PageParam = { cursor: string; from: string; to: string } | undefined;

/** The next page of either list: the cursor is bound to the first page's window. Never a cursor already given (a loop). */
function nextPage(
  last: Pick<MyDataIssuePage, 'nextCursor' | 'window'>,
  _pages: unknown,
  _param: PageParam,
  params: readonly PageParam[],
): PageParam {
  const cursor = last.nextCursor;
  if (!cursor || params.some((p) => p?.cursor === cursor)) return undefined;
  return { cursor, from: last.window.from, to: last.window.to };
}

/** One page of GET /v1/data-issues/mine: the API's default window and page size, newest first. */
export async function fetchMyDataIssues(page: PageParam): Promise<MyDataIssuePage> {
  const { data } = await api.GET('/v1/data-issues/mine', { params: { query: { ...page } } });
  if (!data) throw new Error('GET /v1/data-issues/mine returned no body.');
  return myDataIssuePageSchema.parse(data);
}

/** "My reports": the first page, then one more each time `fetchNextPage` is called ("Load more"). */
export function useMyDataIssues() {
  return useInfiniteQuery({
    queryKey: myDataIssuesKey,
    initialPageParam: undefined as PageParam,
    queryFn: ({ pageParam }) => fetchMyDataIssues(pageParam),
    getNextPageParam: nextPage,
    ...LIVE_REFRESH,
  });
}

// ---- The recipients' side (DI-04, DI-06, DI-07) ----

/** The filters of GET /v1/data-issues. No window: the API's own default, which with `unread` is the unread window. */
export interface DataIssueFilters {
  projectId?: string | undefined;
  status: DataIssueListQuery['status'];
  unread: boolean;
  window?: { days: number } | { from: string; to: string } | undefined;
}

const DAY_MS = 86_400_000;

/** One page of GET /v1/data-issues (`data_issue.read`, scoped; an out-of-scope `projectId` is 404), newest first. */
export async function fetchDataIssues(
  { projectId, status, unread, window }: DataIssueFilters,
  page: PageParam,
): Promise<DataIssuePage> {
  // Without `to` the API ends the window at its own clock, so a report of this moment is inside it.
  const period =
    window === undefined
      ? {}
      : 'days' in window
        ? { from: new Date(Date.now() - window.days * DAY_MS).toISOString() }
        : window;
  const { data } = await api.GET('/v1/data-issues', {
    params: {
      query: {
        status,
        ...(projectId ? { projectId } : {}),
        ...(unread ? { unread: 'true' as const } : {}),
        ...(page ?? period),
      },
    },
  });
  if (!data) throw new Error('GET /v1/data-issues returned no body.');
  return dataIssuePageSchema.parse(data);
}

/**
 * Whether the user receives reports, and their own place in the cache: the person and the project scope are part of
 * every key, so what one person or scope read is never drawn for another, not even for one frame.
 */
function useRecipient() {
  const access = useAccess();
  return {
    enabled: hasPermission(access, 'data_issue.read'),
    key: [...receivedDataIssuesKey, access.userId ?? null, access.scopeKey ?? null],
  };
}

/** The reports the user receives. "Load more" is `fetchNextPage`; asked again every 60 s while the tab is visible. */
export function useDataIssues(filters: DataIssueFilters) {
  const { enabled, key } = useRecipient();
  return useInfiniteQuery({
    queryKey: [...key, 'list', filters],
    enabled,
    initialPageParam: undefined as PageParam,
    queryFn: ({ pageParam }) => fetchDataIssues(filters, pageParam),
    getNextPageParam: nextPage,
    ...LIVE_REFRESH,
  });
}

/**
 * What the app holds of one `useDataIssues` list, to write a change the API confirmed into it. So the row shows the
 * API's answer at once, whatever was read while the change was on its way, and also when the next read fails; the next
 * good read replaces it.
 */
export function useDataIssueListCache(filters: DataIssueFilters) {
  const client = useQueryClient();
  const { key } = useRecipient();
  const queryKey = [...key, 'list', filters];
  const read = () => client.getQueryData<InfiniteData<DataIssuePage, PageParam>>(queryKey);
  return {
    /** Goes up with every answer of the list, also an identical one (then `data` stays the same object). */
    version: () => client.getQueryState(queryKey)?.dataUpdateCount ?? 0,
    find: (id: string) =>
      read()
        ?.pages.flatMap((page) => page.items)
        .find((i) => i.id === id),
    edit: (change: (item: DataIssueItem) => DataIssueItem) => {
      const data = read();
      if (!data) return;
      const pages = data.pages.map((page) => ({ ...page, items: page.items.map(change) }));
      // The rest of the list is not newer than it was: "data as of" keeps its time.
      const updatedAt = client.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
      client.setQueryData(queryKey, { ...data, pages }, { updatedAt });
    },
  };
}

/** GET /v1/data-issues/unread-count, as the API counts it. Never added to the DATOMS events count (Q88, Q95). */
export async function fetchUnreadDataIssueCount(): Promise<DataIssueUnreadCount> {
  const { data } = await api.GET('/v1/data-issues/unread-count');
  if (!data) throw new Error('GET /v1/data-issues/unread-count returned no body.');
  return dataIssueUnreadCountSchema.parse(data);
}

/** `refresh`: ask every 60 s while the tab is visible. For one observer only; the others read the same answer. */
export function useUnreadDataIssueCount({ refresh = false }: { refresh?: boolean } = {}) {
  const { enabled, key } = useRecipient();
  return useQuery({
    queryKey: [...key, 'unread-count'],
    enabled,
    queryFn: fetchUnreadDataIssueCount,
    refetchOnWindowFocus: true,
    ...liveRefresh(refresh),
  });
}

/** `ids`: these reports. `all`: every open, unread report of the API's unread window, of one project or of all. */
export type MarkDataIssuesRead =
  { ids: readonly string[] } | { all: true; projectId?: string | undefined };

/** A mark-read that stopped after some requests had worked: `marked` reports are read, the rest are not. */
export class PartlyMarkedError extends Error {
  constructor(
    readonly marked: number,
    cause: unknown,
  ) {
    super('Not every report was marked read.', { cause });
    this.name = 'PartlyMarkedError';
  }
}

async function postRead(body: MarkDataIssuesReadBody) {
  const { data } = await api.POST('/v1/data-issues/read', { body });
  if (!data) throw new Error('POST /v1/data-issues/read returned no body.');
  return markDataIssuesReadResponseSchema.parse(data);
}

/**
 * POST /v1/data-issues/read, as often as it takes: `ids` in the API's batches, `all` while it says `more`. Returns how
 * many reports the API newly marked.
 */
export async function markDataIssuesRead(input: MarkDataIssuesRead): Promise<number> {
  let marked = 0;
  try {
    if ('ids' in input) {
      for (let at = 0; at < input.ids.length; at += DATA_ISSUE_MARK_READ_MAX_IDS) {
        const ids = input.ids.slice(at, at + DATA_ISSUE_MARK_READ_MAX_IDS);
        marked += (await postRead({ ids })).marked;
      }
      return marked;
    }
    for (;;) {
      const answer = await postRead({
        all: true,
        ...(input.projectId ? { projectId: input.projectId } : {}),
      });
      marked += answer.marked;
      if (!answer.more) return marked;
      if (answer.marked === 0) throw new Error('POST /v1/data-issues/read made no progress.');
    }
  } catch (error) {
    throw marked === 0 ? error : new PartlyMarkedError(marked, error);
  }
}

/**
 * Marks reports read for the user, then asks for the list and the count again, also after a failure: only the API
 * knows the read state. The refetch is not awaited, so the caller hears of the result at once.
 */
export function useMarkDataIssuesRead() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: markDataIssuesRead,
    retry: false,
    networkMode: 'always',
    onSettled: () => void client.invalidateQueries({ queryKey: receivedDataIssuesKey }),
  });
}

/**
 * PATCH /v1/data-issues/{id} (`data_issue.read` and `data_issue.resolve`, Q118). The answer is the report as it is now:
 * when someone else had already set the same status, theirs, with their name and note.
 */
export async function updateDataIssue({
  id,
  ...body
}: UpdateDataIssueBody & { id: string }): Promise<DataIssueItem> {
  const { data } = await api.PATCH('/v1/data-issues/{id}', { params: { path: { id } }, body });
  if (!data) throw new Error('PATCH /v1/data-issues/{id} returned no body.');
  return updateDataIssueResponseSchema.parse(data);
}

/** Resolves or reopens; the lists and the count are asked again afterwards ("My reports" shows the status too). */
export function useUpdateDataIssue() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: updateDataIssue,
    retry: false,
    networkMode: 'always',
    onSettled: () => void client.invalidateQueries({ queryKey: dataIssuesKey }),
  });
}
