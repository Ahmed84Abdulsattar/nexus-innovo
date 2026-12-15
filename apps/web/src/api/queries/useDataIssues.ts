import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createDataIssueResponseSchema,
  myDataIssuePageSchema,
  type CreateDataIssueBody,
  type CreateDataIssueResponse,
  type MyDataIssueItem,
  type MyDataIssuePage,
} from '@nexus/shared';
import { api } from '../client';
import { LIVE_REFRESH } from './refresh';

export type { MyDataIssueItem, MyDataIssuePage };

/**
 * Data issue reports (ADR 0016): notes users write about data they saw. They are not DATOMS events, so
 * they have their own keys and never touch the events cache. Reads and writes Nexus's database only.
 */
export const dataIssuesKey = ['data-issues'] as const;
/** The caller's own reports (`data_issue.report`). */
export const myDataIssuesKey = [...dataIssuesKey, 'mine'] as const;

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
    getNextPageParam: (last, _pages, _param, params): PageParam => {
      const cursor = last.nextCursor;
      // Never a cursor the API already gave (a loop). The cursor is bound to the first page's window.
      if (!cursor || params.some((p) => p?.cursor === cursor)) return undefined;
      return { cursor, from: last.window.from, to: last.window.to };
    },
    ...LIVE_REFRESH,
  });
}
