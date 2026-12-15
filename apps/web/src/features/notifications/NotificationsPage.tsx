import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { describeError } from '../../api/errors';
import {
  readItem,
  useEventList,
  useMarkEventsRead,
  useMarkSeen,
  useProjectAssets,
  useProjectNames,
  useUnreadEventCount,
  type EventItem as EventData,
} from '../../api/queries';
import { useLayoutMode } from '../../app/layout';
import { hasPermission, useAccess } from '../../auth';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  LOAD_MORE_ITEM,
  LoadingState,
  NotFound,
  useLoadMoreFocus,
} from '../../components/feedback';
import {
  Button,
  ConfirmDialog,
  PageHeading,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from '../../components/ui';
import { EventDetails, EventItem } from './components/EventItem';
import {
  EventMessage,
  EventProject,
  EventSource,
  EventTags,
  EventTime,
  PositionWithheld,
  ReadMark,
  RuleName,
} from './components/EventParts';
import { RuleParamsTable } from './components/RuleParamsTable';
import {
  coversUnreadWindow,
  hasFilters,
  NO_FILTERS,
  parseFilters,
  RANGE_LABELS,
  RANGES,
  toListFilters,
  toSearchParams,
  unreadWindowDaysOf,
  unreadWindowNote,
  type NotificationFilters,
  type RangeKey,
} from './filters';
import { dubaiToday, MAX_RANGE_DAYS } from './time';

/** Where the events come from and what may be missing (ADR 0015 section 6). Fixed copy. */
export const COMPLETENESS_NOTE =
  'Events as DATOMS records them, read every minute. An event DATOMS records more than a day late may be missing.';

const selectClass =
  'mt-1 block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-fg disabled:opacity-60';
const labelClass = 'min-w-0 text-xs font-medium text-fg-muted';

interface Option {
  value: string;
  label: string;
}

function Select({
  label,
  allLabel,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  allLabel: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className={labelClass}>
      {label}
      <select
        className={selectClass}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{allLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The trigger values the DATOMS reference documents; anything else is shown as it comes. */
function TriggerHelp() {
  return (
    <details className="mt-3 max-w-prose text-sm">
      <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium underline underline-offset-2">
        What do category and trigger mean?
      </summary>
      <div className="mt-1 flex flex-col gap-1 text-fg-muted">
        <p>
          Both are shown exactly as DATOMS sends them. The category says what kind of event it is
          (for example a fault, a rule violation, maintenance or an activity such as a generator
          turning on).
        </p>
        <p>
          Trigger <span className="font-medium text-fg">violation</span>: the rule&apos;s condition
          started. Trigger <span className="font-medium text-fg">revocation</span>: it cleared. A
          condition that starts and later clears is two separate events. Other values are shown as
          DATOMS sends them.
        </p>
        <p>Thresholds are DATOMS&apos;s own rule settings; Nexus sets none.</p>
      </div>
    </details>
  );
}

function Filters({
  filters,
  categories,
  onChange,
  onClear,
}: {
  filters: NotificationFilters;
  categories: readonly string[];
  onChange: (patch: Partial<NotificationFilters>) => void;
  onClear: () => void;
}) {
  const access = useAccess();
  const projects = useProjectNames(true);
  const assetsAllowed = hasPermission(access, 'asset.read');
  const assets = useProjectAssets(filters.project ?? '', assetsAllowed && Boolean(filters.project));

  const projectOptions = useMemo(() => {
    const list = [...projects.names].map(([value, label]) => ({ value, label }));
    // Keep a project from a link that the list does not hold, so the control never lies.
    if (filters.project && !projects.names.has(filters.project))
      list.push({ value: filters.project, label: 'Project from the link' });
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }, [projects.names, filters.project]);

  const assetOptions = useMemo(() => {
    const list = (assets.data?.pages ?? [])
      .flatMap((page) => page.items)
      .map((asset) => ({ value: asset.id, label: asset.name }))
      .sort((a, b) => a.label.localeCompare(b.label));
    if (filters.asset && !list.some((option) => option.value === filters.asset))
      list.unshift({ value: filters.asset, label: 'Asset from the link' });
    return list;
  }, [assets.data, filters.asset]);

  const categoryOptions = useMemo(
    () => categories.map((category) => ({ value: category, label: category })),
    [categories],
  );

  const today = dubaiToday();
  return (
    <section aria-label="Filters" className="mt-4 rounded-lg border border-border bg-surface p-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Select
          label="Project"
          allLabel={projects.loading ? 'All projects (loading names)' : 'All projects'}
          value={filters.project ?? ''}
          options={projectOptions}
          onChange={(value) => onChange({ project: value || undefined, asset: undefined })}
        />
        <Select
          label="Asset"
          allLabel={
            !assetsAllowed
              ? 'All assets'
              : filters.project
                ? 'All assets of the project'
                : 'All assets (choose a project first)'
          }
          value={filters.asset ?? ''}
          options={assetOptions}
          disabled={!assetsAllowed || (!filters.project && !filters.asset)}
          onChange={(value) => onChange({ asset: value || undefined })}
        />
        <Select
          label="Category"
          allLabel="All categories"
          value={filters.category ?? ''}
          options={categoryOptions}
          onChange={(value) => onChange({ category: value || undefined })}
        />
        <label className={labelClass}>
          Time
          <select
            className={selectClass}
            value={filters.range}
            onChange={(event) => {
              const range = event.target.value as RangeKey;
              onChange(
                range === 'custom'
                  ? { range, from: filters.from ?? today, to: filters.to ?? today }
                  : { range, from: undefined, to: undefined },
              );
            }}
          >
            {RANGES.map((range) => (
              <option key={range} value={range}>
                {RANGE_LABELS[range]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-h-11 items-center gap-2 self-end text-sm font-medium">
          <input
            type="checkbox"
            className="size-5"
            checked={filters.unread}
            onChange={(event) => onChange({ unread: event.target.checked })}
          />
          Unread only
        </label>
      </div>
      {filters.range === 'custom' ? (
        <fieldset className="mt-3 flex flex-wrap items-end gap-3">
          <legend className="text-xs font-medium text-fg-muted">
            Custom dates (Dubai days, at most {MAX_RANGE_DAYS} days)
          </legend>
          <label className={labelClass}>
            From
            <input
              type="date"
              className={selectClass}
              value={filters.from ?? ''}
              min="2000-01-02"
              onChange={(event) => onChange({ from: event.target.value || undefined })}
            />
          </label>
          <label className={labelClass}>
            To
            <input
              type="date"
              className={selectClass}
              value={filters.to ?? ''}
              min="2000-01-02"
              onChange={(event) => onChange({ to: event.target.value || undefined })}
            />
          </label>
        </fieldset>
      ) : null}
      {hasFilters(filters) ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={onClear}>
            Clear filters
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function RowActions({
  event,
  open,
  onToggle,
  onMarkRead,
  pending,
  detailsId,
}: {
  event: EventData;
  open: boolean;
  onToggle: () => void;
  onMarkRead: () => void;
  pending: boolean;
  detailsId: string;
}) {
  return (
    <>
      <Button variant="secondary" aria-expanded={open} aria-controls={detailsId} onClick={onToggle}>
        {open ? 'Hide details' : 'Details'}
      </Button>
      {event.read ? null : (
        <Button variant="secondary" onClick={onMarkRead} disabled={pending}>
          Mark read
        </Button>
      )}
    </>
  );
}

const detailsIdOf = (event: EventData) => `event-details-${event.id}`;

function EventTable({
  events,
  openIds,
  onToggle,
  onMarkRead,
  pending,
}: {
  events: readonly EventData[];
  openIds: ReadonlySet<string>;
  onToggle: (event: EventData) => void;
  onMarkRead: (event: EventData) => void;
  pending: boolean;
}) {
  return (
    <Table label="Events" className="table-fixed">
      <colgroup>
        <col className="w-24" />
        <col className="w-40" />
        <col className="w-36" />
        <col className="w-44" />
        <col />
        <col className="w-[26%]" />
        <col className="w-40" />
      </colgroup>
      <THead>
        <tr>
          <Th>Read</Th>
          <Th>Time (Dubai)</Th>
          <Th>Category and trigger</Th>
          <Th>Asset and project</Th>
          <Th>Rule and message</Th>
          <Th>Rule parameters</Th>
          <Th>
            <span className="sr-only">Actions</span>
          </Th>
        </tr>
      </THead>
      <TBody>
        {events.map((event) => {
          const open = openIds.has(event.id);
          return (
            <Fragment key={event.id}>
              <Tr {...LOAD_MORE_ITEM} className={`align-top ${FOCUS_RING}`}>
                <Td>
                  <ReadMark read={event.read} />
                </Td>
                <Td>
                  <EventTime event={event} />
                </Td>
                <Td>
                  <EventTags event={event} />
                </Td>
                <Td className="[overflow-wrap:anywhere]">
                  <EventSource event={event} />
                  <span className="block text-xs text-fg-muted">
                    <EventProject event={event} />
                  </span>
                </Td>
                <Td className="[overflow-wrap:anywhere]">
                  <span className="block font-medium">
                    <RuleName event={event} />
                  </span>
                  <span className="block">
                    <EventMessage event={event} />
                  </span>
                  {event.positionWithheld ? <PositionWithheld /> : null}
                </Td>
                <Td>
                  <RuleParamsTable params={event.ruleParams} label="Rule parameters" />
                </Td>
                <Td>
                  <div className="flex flex-col items-stretch gap-2 whitespace-nowrap">
                    <RowActions
                      event={event}
                      open={open}
                      onToggle={() => onToggle(event)}
                      onMarkRead={() => onMarkRead(event)}
                      pending={pending}
                      detailsId={detailsIdOf(event)}
                    />
                  </div>
                </Td>
              </Tr>
              {open ? (
                <tr id={detailsIdOf(event)} className="bg-surface">
                  <td colSpan={7} className="px-4 py-3">
                    <EventDetails event={event} />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </TBody>
    </Table>
  );
}

/**
 * Notifications (R-40, R-41; D21-04d): DATOMS Customer Events exactly as Nexus stored them, newest
 * first, from `GET /v1/events`. Every category is listed (the bell counts only some; that is the
 * API's setting). No Nexus severity, colour, pairing or state: a violation and its later revocation
 * are two rows. Filters live in the URL; filter options come from the data. Read state is the
 * user's own (`POST /v1/events/read`); the list and the bell are asked again afterwards.
 */
export function NotificationsPage() {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => parseFilters(params), [params]);
  const listFilters = useMemo(() => toListFilters(filters), [filters]);
  const list = useEventList(listFilters, true);
  const mark = useMarkEventsRead();
  const layout = useLayoutMode();
  const projects = useProjectNames(true);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const [confirmAll, setConfirmAll] = useState(false);

  const events = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const loadMore = useLoadMoreFocus<HTMLElement>(events.length, list.hasNextPage);
  const markAll = useMarkSeen();
  // The API's `asOf` of the first page on screen: "Mark all read" covers what Nexus had stored by then (Q89).
  // Placeholder rows (the previous filters, while new ones load) never count as "seen", and neither do rows kept from
  // before a failed request (re-check Nit-2): their asOf is stale, and the error is what is on screen.
  const seenAsOf = list.isPlaceholderData || list.isError ? undefined : list.data?.pages[0]?.asOf;
  // Security review L3: a list filtered by asset or category marks only its loaded events, one by one; a marker
  // (global, or the project's for a project-only list) would also cover events the list does not show. Q100 (Ahmed,
  // 2026-12-08): the same for a period that does not cover the bell's whole unread window (the default 7 days, or 24
  // hours), so unseen events of 8 to 30 days ago stay unread.
  // The unread window is the one the bell's count used (`windowDays`, Q113); the same query as the header bell, so no
  // extra request in the app. Without an answer (a failed request) the shared default applies.
  const bellCount = useUnreadEventCount(true);
  const windowDays = unreadWindowDaysOf(
    bellCount.isSuccess ? bellCount.data.windowDays : undefined,
  );
  const narrowed =
    Boolean(filters.asset || filters.category) || !coversUnreadWindow(filters, windowDays);
  // An unread window longer than the list can show opens a clamped view; the page says so, never silently.
  const windowNote = unreadWindowNote(filters, windowDays);

  // Category options: every category seen on this page so far plus the one in the URL; never a list in code.
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const found = events.flatMap((event) => (event.category ? [event.category] : []));
    if (found.some((category) => !seen.has(category)))
      setSeen((previous) => new Set([...previous, ...found]));
  }, [events, seen]);
  const categories = useMemo(() => {
    const all = new Set(seen);
    if (filters.category) all.add(filters.category);
    return [...all].sort((a, b) => a.localeCompare(b));
  }, [seen, filters.category]);

  // D21-04h QA M1: every filter change starts from the newest URL, not from this render's `filters`, so two changes
  // before a re-render (clear the category, then pick "Last 30 days") both stay. react-router's functional
  // `setParams(prev => ...)` would not help: its `prev` is this render's params too.
  // Synced in the commit (a layout effect), so no user event can fall between a render and the sync.
  const latestParams = useRef(params);
  useLayoutEffect(() => {
    latestParams.current = params;
  }, [params]);
  const replaceParams = (next: URLSearchParams) => {
    latestParams.current = next;
    setParams(next, { replace: true });
  };
  const update = (patch: Partial<NotificationFilters>) =>
    replaceParams(toSearchParams({ ...parseFilters(latestParams.current), ...patch }));
  const clear = () => replaceParams(toSearchParams(NO_FILTERS));

  const markRead = (event: EventData) => {
    if (!event.read) mark.mutate({ items: [readItem(event)] });
  };
  const toggle = (event: EventData) => {
    const opening = !openIds.has(event.id);
    setOpenIds((previous) => {
      const next = new Set(previous);
      if (opening) next.add(event.id);
      else next.delete(event.id);
      return next;
    });
    if (opening) markRead(event);
  };

  const errorKind =
    list.isError && !list.isFetchNextPageError ? describeError(list.error).kind : null;
  if (errorKind === 'not-found') {
    return (
      <NotFound
        title={filters.asset ? 'Asset not found' : 'Project not found'}
        message="It does not exist, or it is not available to you."
      />
    );
  }

  const projectName = filters.project ? projects.names.get(filters.project) : undefined;
  const scopeText = filters.project
    ? `every event of ${projectName ?? 'this project'}`
    : 'every event of all your projects';
  const unreadLoaded = events.filter((event) => !event.read).length;
  const markLabel = narrowed ? 'Mark these read' : 'Mark all read';
  const markDescription = narrowed
    ? `This marks the ${unreadLoaded} unread ${unreadLoaded === 1 ? 'event' : 'events'} loaded in this list as read, for you only. Events outside this list's period and filters, events not loaded yet, and events that arrive later stay unread.`
    : `This marks ${scopeText} that Nexus had received when this list was loaded as read, for you only. Events that arrive later stay unread.`;
  // Security review L4: nothing to mark until the list (and its asOf) is on screen; Nit-2: nor after a failed request.
  // Q113: "Mark all read" also waits for the window, so it never moves a marker over days the list may not cover.
  const markDisabled =
    seenAsOf === undefined ||
    list.isError ||
    markAll.isPending ||
    (narrowed && unreadLoaded === 0) ||
    (!narrowed && bellCount.isPending);

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading
        eyebrow="Innovo Nexus"
        title="Notifications"
        description={COMPLETENESS_NOTE}
        actions={
          <Button variant="secondary" onClick={() => setConfirmAll(true)} disabled={markDisabled}>
            {markLabel}
          </Button>
        }
      />
      <TriggerHelp />
      <Filters filters={filters} categories={categories} onChange={update} onClear={clear} />
      {windowNote ? (
        <p role="note" className="mt-3 max-w-prose text-sm text-fg">
          {windowNote}
        </p>
      ) : null}
      {mark.isError || markAll.isError ? (
        <div className="mt-3">
          <ErrorState error={mark.error ?? markAll.error} />
        </div>
      ) : null}
      <section
        ref={loadMore.list}
        tabIndex={-1}
        aria-label="Event list"
        className={`mt-4 ${FOCUS_RING}`}
      >
        {list.isPending ? (
          <LoadingState label="Loading events" />
        ) : errorKind ? (
          <ErrorState
            error={list.error}
            retrying={list.isFetching}
            onRetry={() => void list.refetch()}
          />
        ) : events.length === 0 ? (
          <EmptyState
            title="No events in this period"
            message="DATOMS recorded no events that match, as far as Nexus has read."
            action={
              hasFilters(filters) ? (
                <Button variant="secondary" onClick={clear}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <p className="mb-2 text-sm text-fg-muted" aria-live="polite">
              {events.length} {events.length === 1 ? 'event' : 'events'} shown, newest first
              {list.hasNextPage ? '; more are available' : ''}.
            </p>
            {layout === 'mobile' ? (
              <ul className="flex flex-col gap-3">
                {events.map((event) => {
                  const open = openIds.has(event.id);
                  return (
                    <li key={event.id} {...LOAD_MORE_ITEM} className={FOCUS_RING}>
                      <EventItem
                        event={event}
                        actions={
                          <RowActions
                            event={event}
                            open={open}
                            onToggle={() => toggle(event)}
                            onMarkRead={() => markRead(event)}
                            pending={mark.isPending}
                            detailsId={detailsIdOf(event)}
                          />
                        }
                      >
                        {open ? (
                          <div id={detailsIdOf(event)}>
                            <EventDetails event={event} />
                          </div>
                        ) : null}
                      </EventItem>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <EventTable
                events={events}
                openIds={openIds}
                onToggle={toggle}
                onMarkRead={markRead}
                pending={mark.isPending}
              />
            )}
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
                  {list.isFetchingNextPage ? 'Loading more events…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </section>
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={`${markLabel}?`}
        description={markDescription}
        confirmLabel={markLabel}
        pending={markAll.isPending}
        onConfirm={() => {
          if (seenAsOf === undefined) return;
          markAll.mutate(
            {
              // Q89: only what Nexus had when this list was read; events stored since stay unread.
              marker: narrowed ? undefined : { projectId: filters.project, before: seenAsOf },
              events,
            },
            { onSettled: () => setConfirmAll(false) },
          );
        }}
      />
    </main>
  );
}
