import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { EquipmentItem } from '@nexus/shared';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client';
import { LIVE_REFRESH, LIVE_REFRESH_MS } from '../src/api/queries';
import {
  ErrorState,
  isRefreshFailure,
  LoadingState,
  RefreshFailedNote,
  showsErrorState,
} from '../src/components/feedback';
import { MyReportsPage } from '../src/features/data-issues/MyReportsPage';
import { EquipmentPage } from '../src/features/equipment/EquipmentPage';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { createDataIssuesFake, dataIssueHandlers, makeReport } from '../src/test/dataIssues';
import { equipmentHandler, mockEquipment } from '../src/test/equipment';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog } from './data-issue-helpers';

/**
 * Data must not come back after access ended (QA of WEB-GAPS-1216, finding F1). The rule lives in the app's query
 * client (`app/queryClient.ts`): a 403 or 404 drops the query's cached data and stays on screen until a new answer.
 */
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => void vi.useRealTimers());
const tick = (ms = LIVE_REFRESH_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
const problem = (status: number) =>
  HttpResponse.json({ type: 'about:blank', title: 'x', status, correlationId: 'c' }, { status });

/** Records whether `find` matched at any moment, also for one frame. */
function watch(find: () => boolean) {
  const seen = { ever: find() };
  const observer = new MutationObserver(() => (seen.ever ||= find()));
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, stop: () => observer.disconnect() };
}
const loading = () => document.querySelector('[data-state="loading"]') !== null;
const note = () => document.querySelector('[data-state="refresh-failed"]') !== null;

type Answer = string | number;
/** A read per key: a string is the data, a number an error status. */
const answers = new Map<string, Answer>();
const read = async (key: string) => {
  const answer = answers.get(key)!;
  await new Promise((resolve) => setTimeout(resolve, 30)); // long enough for a frame while it loads
  if (typeof answer === 'number') throw new ApiError(answer, undefined, undefined);
  return answer;
};
function Box({ id }: { id: string }) {
  const query = useQuery({
    queryKey: ['box', id],
    queryFn: () => read(id),
    placeholderData: keepPreviousData,
    ...LIVE_REFRESH,
  });
  return (
    <section aria-label="box">
      {query.isPending ? (
        <LoadingState label="Loading box" />
      ) : showsErrorState(query) ? (
        <ErrorState error={query.error} />
      ) : (
        <>
          {isRefreshFailure(query) ? <RefreshFailedNote query={query} label="Box" /> : null}
          <p>data={query.data}</p>
        </>
      )}
    </section>
  );
}

describe('the rule, for any query', () => {
  it.each([403, 404])(
    '%i: the error stays through later refreshes (no loading, no old data), also a 500; new data shows again',
    async (code) => {
      answers.set('a', 'old');
      const view = renderWithDialog(<Box id="a" />);
      await screen.findByText('data=old');
      answers.set('a', code);
      await tick();
      const alert = await screen.findByRole('alert');
      expect(view.client.getQueryData(['box', 'a'])).toBeUndefined();
      const flash = watch(() => loading() || note() || screen.queryByText(/data=/) !== null);
      await tick();
      await tick();
      expect(screen.getByRole('alert')).toBe(alert); // the same element: not announced again every minute
      answers.set('a', 500);
      await tick();
      await screen.findByText('Service problem');
      await tick();
      flash.stop();
      expect(flash.seen.ever).toBe(false);
      answers.set('a', 'new');
      await tick();
      expect(await screen.findByText('data=new')).toBeInTheDocument();
      // Back to normal: a failed refresh keeps the data again.
      answers.set('a', 500);
      await tick();
      await waitFor(() => expect(note()).toBe(true));
      expect(screen.getByText('data=new')).toBeInTheDocument();
    },
  );

  it('one refusal leaves other data alone, and the dropped data is no placeholder for the next', async () => {
    answers.set('a', 'A').set('b', 'B').set('c', 'C');
    const view = renderWithDialog(<Box id="b" />);
    await screen.findByText('data=B');
    view.update({ children: <Box id="a" /> });
    await screen.findByText('data=A');
    answers.set('a', 404);
    await tick();
    await screen.findByRole('alert');
    expect(view.client.getQueryData(['box', 'b'])).toBe('B');
    const old = watch(() => screen.queryByText('data=A') !== null);
    view.update({ children: <Box id="c" /> });
    await screen.findByText('data=C');
    old.stop();
    expect(old.seen.ever).toBe(false);
  });

  it('a refused filter does not bring the previous filter’s rows back at its next refresh', async () => {
    answers.set('a', 'A').set('b', 403);
    const view = renderWithDialog(<Box id="a" />);
    await screen.findByText('data=A');
    view.update({ children: <Box id="b" /> });
    await screen.findByRole('alert');
    const old = watch(() => screen.queryByText('data=A') !== null);
    await tick();
    await tick();
    old.stop();
    expect(old.seen.ever).toBe(false);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('a reset (the project scope changed) starts with loading, not with the old error', async () => {
    answers.set('a', 403);
    const view = renderWithDialog(<Box id="a" />);
    await screen.findByRole('alert');
    answers.set('a', 'A');
    await act(() => view.client.resetQueries({ queryKey: ['box'] }));
    expect(await screen.findByText('data=A')).toBeInTheDocument();
    answers.set('a', 500);
    await act(() => view.client.resetQueries({ queryKey: ['box'] }));
    expect(await screen.findByText('Service problem')).toBeInTheDocument();
  });

  it('an infinite list starts again at page 1', async () => {
    const asked: number[] = [];
    let fail = 0;
    function Pages() {
      const query = useInfiniteQuery({
        queryKey: ['pages'],
        initialPageParam: 1,
        queryFn: async ({ pageParam }) => {
          asked.push(pageParam);
          if (fail) throw new ApiError(fail, undefined, undefined);
          return pageParam;
        },
        getNextPageParam: (last) => last + 1,
        ...LIVE_REFRESH,
      });
      return (
        <>
          <output aria-label="pages">{query.data?.pages.join(',') ?? 'none'}</output>
          <button onClick={() => void query.fetchNextPage()}>More</button>
        </>
      );
    }
    renderWithDialog(<Pages />);
    const pages = () => screen.getByLabelText('pages').textContent;
    await waitFor(() => expect(pages()).toBe('1'));
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    await waitFor(() => expect(pages()).toBe('1,2'));
    fail = 403;
    await tick();
    await waitFor(() => expect(pages()).toBe('none'));
    fail = 0;
    asked.length = 0;
    await tick();
    await waitFor(() => expect(pages()).toBe('1'));
    expect(asked).toEqual([1]);
  });
});

describe('the portfolio', () => {
  it.each([403, 404])('%i, then 500s: no project comes back; then the fresh list', async (code) => {
    let fail = 0;
    server.use(
      http.get('*/v1/projects', () => (fail ? problem(fail) : undefined)),
      http.get('*/v1/projects/summary', () => (fail ? problem(fail) : undefined)),
    );
    renderWithDialog(<PortfolioPage />);
    const name = SAMPLE_PROJECTS[0]!.name;
    const rows = () => screen.queryByRole('list', { name: 'Projects' });
    await screen.findByRole('list', { name: 'Projects' });
    fail = code;
    await tick();
    await waitFor(() => expect(rows()).toBeNull());
    fail = 500;
    const old = watch(() => document.body.textContent!.includes(name));
    for (let i = 0; i < 2; i += 1) {
      await tick();
      await tick(200);
    }
    old.stop();
    expect(old.seen.ever).toBe(false);
    expect(note()).toBe(false);
    fail = 0;
    await tick();
    await waitFor(() => expect(rows()).toHaveTextContent(name));
  });
});

describe('My reports', () => {
  it.each([403, 404])('%i, then 500s: no report comes back; then the fresh list', async (code) => {
    let fail = 0;
    server.use(
      ...dataIssueHandlers(
        createDataIssuesFake({ reports: [makeReport(1, { description: 'Report text' })] }),
      ),
    );
    server.use(http.get('*/v1/data-issues/mine', () => (fail ? problem(fail) : undefined)));
    renderWithDialog(<MyReportsPage />);
    await screen.findByText('Report text');
    fail = code;
    await tick();
    await waitFor(() => expect(screen.queryByText('Report text')).toBeNull());
    fail = 500;
    const old = watch(() => screen.queryByText('Report text') !== null);
    await tick();
    await tick();
    old.stop();
    expect(old.seen.ever).toBe(false);
    expect(await screen.findByRole('alert')).toHaveTextContent('Service problem');
    fail = 0;
    await tick();
    expect(await screen.findByText('Report text')).toBeInTheDocument();
  });
});

describe('a failed "Load more" in the equipment table', () => {
  const state = { next: 500, all: 0, gate: null as Promise<void> | null };
  const open = async () => {
    Object.assign(state, { next: 500, all: 0, gate: null });
    const id = SAMPLE_PROJECTS[0]!.id;
    const seed = mockEquipment(id)[0]!;
    server.use(
      http.get('*/v1/projects/:projectId/equipment', async ({ request }) => {
        if (state.gate) await state.gate;
        if (state.all) return problem(state.all);
        return state.next && new URL(request.url).searchParams.has('cursor')
          ? problem(state.next)
          : undefined;
      }),
      equipmentHandler(() =>
        Array.from({ length: 60 }, (_, i): EquipmentItem => ({
          ...seed,
          id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          name: `Unit ${i}`,
        })),
      ),
    );
    renderWithDialog(
      <Routes>
        <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
      </Routes>,
      { path: `/projects/${id}/equipment` },
    );
    await screen.findByText(/50 assets shown/);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('alert');
  };

  it('does not read as a failed refresh while the next refresh runs', async () => {
    await open();
    let release = () => {};
    state.gate = new Promise<void>((resolve) => (release = resolve));
    const flash = watch(note);
    await tick();
    await tick(500);
    release();
    await tick(500);
    flash.stop();
    expect(flash.seen.ever).toBe(false);
    expect(screen.getByText(/50 assets shown/)).toBeInTheDocument();
  });

  it('a refresh that fails afterwards does say so, and keeps the rows', async () => {
    await open();
    state.all = 500;
    await tick();
    expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
    expect(screen.getByText(/50 assets shown/)).toBeInTheDocument();
  });

  it('refused with a 403: the rows go and the error shows', async () => {
    await open();
    state.next = 403;
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('No access')).toBeInTheDocument();
    expect(screen.queryByText(/assets shown/)).toBeNull();
    expect(screen.queryAllByRole('link', { name: /^Unit/ })).toEqual([]);
    expect(screen.queryByText('No equipment yet')).toBeNull();
  });
});
