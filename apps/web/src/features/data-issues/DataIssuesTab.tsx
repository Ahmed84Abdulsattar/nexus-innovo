import { useEffect, useMemo, useState } from 'react';
import { describeError } from '../../api/errors';
import {
  useDataIssueListCache,
  useDataIssues,
  useMarkDataIssuesRead,
  useProjectNames,
  useUnreadDataIssueCount,
  type DataIssueItem,
} from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  LoadingState,
  NotFound,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
  useLoadMoreFocus,
} from '../../components/feedback';
import { Button, ConfirmDialog } from '../../components/ui';
import { DAY_MS } from '../../lib/dubai-days';
import { formatDubaiFull } from '../../lib/format-dubai';
import { useUrlFilters } from '../../lib/useUrlFilters';
import { NotificationsHeader } from '../notifications/components/NotificationsHeader';
import { ReceivedReport } from './components/ReceivedReport';
import { ReportFilters } from './components/ReportFilters';
import { describeRecipientError } from './errors';
import {
  coversUnread,
  filteredOut,
  inUnreadWindow,
  markAllTakes,
  NO_FILTERS,
  parseFilters,
  toListFilters,
  toSearchParams,
} from './filters';
import { RECEIVED_NOTE } from './labels';
import { ReopenReportDialog, ResolveReportDialog } from './ResolveReportDialog';

/** A report the user changed here, as the API confirmed it. */
interface Changed {
  item: DataIssueItem;
  /** The version of the list at that moment: a later answer of the list is newer than this. */
  version: number;
}

/** What belongs to one view (one person, project scope and set of filters) and goes with it. */
interface View {
  key: string;
  open: ReadonlySet<string>;
  changed: ReadonlyMap<string, Changed>;
  /** Said after something worked. */
  done: string;
  /** The open dialog. It goes with the view too: a typed note must never stay on screen for the next person. */
  dialog: 'mark' | { item: DataIssueItem; opener: HTMLElement } | null;
}

const emptyView = (key: string): View => ({
  key,
  open: new Set(),
  changed: new Map(),
  done: '',
  dialog: null,
});

const newestFirst = (a: DataIssueItem, b: DataIssueItem) =>
  b.reportedAt.localeCompare(a.reportedAt) || b.id.localeCompare(a.id);

const plural = (count: number) => `${count} ${count === 1 ? 'report' : 'reports'}`;

/**
 * "Data issue reports" (DI-06; ADR 0016): the reports a recipient gets, newest first, from `GET /v1/data-issues`. A tab
 * of the Notifications screen behind `data_issue.read`, apart from the DATOMS events: own list, own count, own words,
 * no status colours. Opening a report or "Mark read" marks it read; scrolling past does not. Resolving and reopening
 * need `data_issue.resolve` too (Q118). After every change the list and the count are asked again.
 *
 * A report changed here stays in place, as the API answered, until the filters change: in an unread or open list the
 * next answer no longer holds it, and it must not vanish while it is being read. Only those filters may explain that it
 * is gone, and only while the user still sees its project; otherwise, or when the page cannot tell, the row goes (B5).
 */
export function DataIssuesTab() {
  const access = useAccess();
  const { filters, update, replace } = useUrlFilters(parseFilters, toSearchParams);
  const listFilters = useMemo(() => toListFilters(filters), [filters]);
  const list = useDataIssues(listFilters);
  const cache = useDataIssueListCache(listFilters);
  const count = useUnreadDataIssueCount();
  const windowDays = count.data?.windowDays;
  const projects = useProjectNames(true);
  const markAll = useMarkDataIssuesRead();

  const key = JSON.stringify([access.userId, access.scopeKey, toSearchParams(filters).toString()]);
  const [stored, setStored] = useState(() => emptyView(key));
  const view = stored.key === key ? stored : emptyView(key);
  if (stored !== view) setStored(view);
  /** A late answer for another view changes nothing here. */
  const change = (edit: (current: View) => Partial<View>) =>
    setStored((current) => (current.key === key ? { ...current, ...edit(current) } : current));
  const showDialog = (dialog: View['dialog']) => change(() => ({ dialog }));
  /** The report as the API answered: in the list, and kept for when the list no longer holds it. */
  const keep = (item: DataIssueItem, done: string) => {
    cache.edit((old) => (old.id === item.id ? item : old));
    const version = cache.version();
    change((current) => ({
      changed: new Map(current.changed).set(item.id, { item, version }),
      done,
    }));
  };

  const listed = useMemo(
    () => new Map((list.data?.pages ?? []).flatMap((p) => p.items.map((i) => [i.id, i] as const))),
    [list.data],
  );
  // `dataUpdatedAt` is read so that an answer identical to the one before is drawn too.
  const version = list.dataUpdatedAt ? cache.version() : 0;
  const { refresh: refreshProjects } = projects;
  const { rows, askProjects } = useMemo(() => {
    const shown = new Map(listed);
    const projectsListed = new Set([...listed.values()].map((item) => item.project.id));
    let ask = false;
    for (const [id, changed] of view.changed) {
      if (listed.has(id)) continue;
      const { item } = changed;
      if (changed.version !== version) {
        if (!filteredOut(item, filters)) continue;
        // A list of one project is 404 without access, and a report of the project in the list proves it too.
        if (filters.project !== item.project.id && !projectsListed.has(item.project.id)) {
          ask = true;
          if (projects.error || !projects.names.has(item.project.id)) continue;
        }
      }
      shown.set(id, item);
    }
    return { rows: [...shown.values()].sort(newestFirst), askProjects: ask };
  }, [listed, version, view.changed, filters, projects.names, projects.error]);
  // The projects are read once; while a kept row depends on them, again with every answer of the list (one read for all
  // such rows).
  useEffect(() => {
    if (askProjects) refreshProjects();
  }, [askProjects, version, refreshProjects]);
  const loadMore = useLoadMoreFocus<HTMLUListElement>(rows.length, list.hasNextPage);

  if (filters.project && showsErrorState(list) && describeError(list.error).kind === 'not-found')
    return (
      <NotFound
        title="Project not found"
        message="It does not exist, or it is not available to you."
      />
    );

  const canResolve =
    hasPermission(access, 'data_issue.read') && hasPermission(access, 'data_issue.resolve');
  const all = windowDays !== undefined && coversUnread(filters, windowDays);
  const markLabel = all ? 'Mark all read' : 'Mark these read';
  const unreadIds = rows
    .filter((row) => (all ? markAllTakes(row, windowDays) : !row.read))
    .map((row) => row.id);
  // "Mark all read" also covers the pages not loaded yet, which are older than the last report here.
  const last = [...listed.values()].at(-1);
  const moreToMark =
    all && list.hasNextPage && (last === undefined || inUnreadWindow(last, windowDays));
  const markOff =
    list.data === undefined ||
    list.isError ||
    count.isPending ||
    (unreadIds.length === 0 && !moreToMark);
  /** After the API marked these: in the list and on the kept rows, with nothing else of them changed. */
  const showRead = (ids: readonly string[], done: string) => {
    const marked = new Set(ids);
    const asRead = (item: DataIssueItem) => (marked.has(item.id) ? { ...item, read: true } : item);
    cache.edit(asRead);
    change((current) => ({
      changed: new Map(
        [...current.changed].map(([id, kept]) => [id, { ...kept, item: asRead(kept.item) }]),
      ),
      done,
      dialog: null,
    }));
  };
  const projectName = filters.project ? projects.names.get(filters.project) : undefined;

  // With "Unread only" the API also leaves out what is older than its unread window, so the start of a longer period
  // would claim too much.
  const window = list.data?.pages[0]?.window;
  const tooLong =
    filters.unread &&
    window !== undefined &&
    (windowDays === undefined ||
      Date.parse(window.to) - Date.parse(window.from) > windowDays * DAY_MS);
  const since = tooLong ? null : formatDubaiFull(window?.from);
  const until = filters.range === 'custom' ? formatDubaiFull(window?.to) : null;
  const periodText = since
    ? `Reports sent ${until ? `from ${since} to ${until}` : `since ${since}`} (Dubai time).`
    : undefined;

  let body;
  if (list.isPending) {
    body = <LoadingState label="Loading data issue reports" />;
  } else if (!list.isFetchNextPageError && showsErrorState(list)) {
    body = (
      <ErrorState
        error={list.error}
        retrying={list.isFetching}
        onRetry={() => void list.refetch()}
      />
    );
  } else {
    body = (
      <>
        {isRefreshFailure(list) && !list.isFetchNextPageError ? (
          <RefreshFailedNote query={list} label="Data issue reports" className="mb-3" />
        ) : null}
        {rows.length === 0 ? (
          <EmptyState
            title={
              filters.unread
                ? 'No unread data issue reports'
                : filters.status === 'open'
                  ? 'No open data issue reports'
                  : 'No data issue reports'
            }
            message={periodText}
            action={
              filters.unread || filters.status !== 'all' ? (
                <Button
                  variant="secondary"
                  onClick={() => update({ status: 'all', unread: false })}
                >
                  Show all
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <p className="mb-3 text-sm text-fg-muted" aria-live="polite">
              {plural(rows.length)} shown, newest first
              {list.hasNextPage ? '; more are available' : ''}. {periodText}
            </p>
            <ul
              ref={loadMore.list}
              tabIndex={-1}
              aria-label="Data issue reports"
              className={`flex flex-col gap-3 ${FOCUS_RING}`}
            >
              {rows.map((item) => (
                <li key={item.id} className="min-w-0">
                  <ReceivedReport
                    item={item}
                    open={view.open.has(item.id)}
                    leftList={!listed.has(item.id)}
                    onToggle={() =>
                      change((current) => {
                        const open = new Set(current.open);
                        if (!open.delete(item.id)) open.add(item.id);
                        return { open };
                      })
                    }
                    onMarked={() =>
                      keep({ ...(cache.find(item.id) ?? item), read: true }, 'Report marked read.')
                    }
                    onChangeStatus={
                      canResolve ? (opener) => showDialog({ item, opener }) : undefined
                    }
                  />
                </li>
              ))}
            </ul>
            {list.isFetchNextPageError ? (
              <div className="mt-3">
                <ErrorState error={list.error} />
              </div>
            ) : null}
            {list.hasNextPage ? (
              <div className="mt-3">
                <Button
                  variant="secondary"
                  // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
                  aria-disabled={list.isFetchingNextPage || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                  onClick={(event) => {
                    if (list.isFetchingNextPage) return;
                    loadMore.pressed(event.currentTarget);
                    void list.fetchNextPage();
                  }}
                >
                  {list.isFetchingNextPage ? 'Loading more reports…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </>
    );
  }

  const dialog = view.dialog === 'mark' ? null : view.dialog;
  const Dialog = dialog?.item.status === 'resolved' ? ReopenReportDialog : ResolveReportDialog;
  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <NotificationsHeader
        description={RECEIVED_NOTE}
        actions={
          <Button
            variant="secondary"
            aria-disabled={markOff || undefined}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
            onClick={() => {
              if (markOff) return;
              markAll.reset();
              showDialog('mark');
            }}
          >
            {markLabel}
          </Button>
        }
      />
      <ReportFilters
        filters={filters}
        windowDays={windowDays}
        onChange={update}
        onClear={() => replace(NO_FILTERS)}
      />
      {filters.unread && windowDays !== undefined ? (
        <p role="note" className="mt-3 max-w-prose text-sm text-fg-muted">
          A report counts as unread for {windowDays === 1 ? '1 day' : `${windowDays} days`} after it
          was sent. Older ones are not listed here.
        </p>
      ) : null}
      <p role="status" className="mt-3 min-h-5 text-sm font-medium">
        {view.done}
      </p>
      <section
        aria-label="Reports"
        {...REFRESH_FOCUS_TARGET}
        className={`mt-1 rounded-lg ${FOCUS_RING}`}
      >
        {body}
      </section>
      <ConfirmDialog
        open={view.dialog === 'mark'}
        onOpenChange={(next) => (next ? undefined : showDialog(null))}
        title={`${markLabel}?`}
        description={
          all
            ? `This marks every open report of the last ${windowDays} days ${filters.project ? `of ${projectName ?? 'this project'}` : 'of all your projects'} as read, for you only, also any sent since this list was loaded. It resolves nothing.`
            : `This marks the ${unreadIds.length} unread ${unreadIds.length === 1 ? 'report' : 'reports'} loaded in this list as read, for you only. Other reports stay as they are. It resolves nothing.`
        }
        confirmLabel={markLabel}
        pending={markAll.isPending}
        error={
          markAll.isError ? (
            <ErrorState error={describeRecipientError(markAll.error, 'read').view} />
          ) : undefined
        }
        onConfirm={() =>
          markAll.mutate(all ? { all: true, projectId: filters.project } : { ids: unreadIds }, {
            onSuccess: (marked) => showRead(unreadIds, `${plural(marked)} marked read.`),
          })
        }
      />
      {dialog && canResolve ? (
        <Dialog
          key={dialog.item.id}
          item={dialog.item}
          opener={dialog.opener}
          onClose={() => showDialog(null)}
          onAnswer={(item) =>
            keep(
              item,
              item.status === 'resolved' ? 'The report is resolved.' : 'The report is open.',
            )
          }
        />
      ) : null}
    </main>
  );
}
