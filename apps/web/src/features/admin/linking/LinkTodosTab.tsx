import { useEffect, useMemo, useRef, useState } from 'react';
import { LINK_TODO_ENTITY_TYPES, LINK_TODO_STATUSES, type AdminLinkTodo } from '@nexus/shared';
import {
  useConfirmLinkTodo,
  useDismissLinkTodo,
  type useLinkTodos,
  type LinkTodoFilters,
} from '../../../api/queries';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  LOAD_MORE_ITEM,
  LoadingState,
  useLoadMoreFocus,
} from '../../../components/feedback';
import { Button, ConfirmDialog } from '../../../components/ui';
import { SEARCH_DEBOUNCE_MS, useUrlFilters } from '../../../lib/useUrlFilters';
import { inputClass } from '../users/shared';
import { AdminProjectsLink } from './fields';
import { LinkTodoCard } from './LinkTodoCard';
import {
  describeLinkProblem,
  entityLabel,
  IN_PROJECTS,
  needsProjects,
  UNLISTED_CONFIRM,
  UNLISTED_SITE,
  type LinkProblem,
} from './reasons';

type Action = { kind: 'confirm' | 'dismiss'; item: AdminLinkTodo };

const STATUS_LABELS: Record<LinkTodoFilters['status'], string> = {
  open: 'Open',
  linked: 'Linked',
  ignored: 'Dismissed',
  all: 'All',
};

/** Filters live in the URL, so a link (for example from integration health: `?kind=site`) reproduces the view. */
export function todoFiltersFromParams(params: URLSearchParams): LinkTodoFilters {
  const status = params.get('status');
  const kind = params.get('kind');
  const suggestion = params.get('suggestion');
  return {
    status: ([...LINK_TODO_STATUSES, 'all'] as const).find((s) => s === status) ?? 'open',
    entityType: LINK_TODO_ENTITY_TYPES.find((t) => t === kind) ?? '',
    sourceSystem: (params.get('source') ?? '').slice(0, 100),
    hasSuggestion: suggestion === 'true' || suggestion === 'false' ? suggestion : '',
    q: (params.get('q') ?? '').slice(0, 100),
  };
}

function paramsFromFilters(f: LinkTodoFilters): URLSearchParams {
  return new URLSearchParams({
    ...(f.status !== 'open' ? { status: f.status } : {}),
    ...(f.entityType ? { kind: f.entityType } : {}),
    ...(f.sourceSystem ? { source: f.sourceSystem } : {}),
    ...(f.hasSuggestion ? { suggestion: f.hasSuggestion } : {}),
    ...(f.q ? { q: f.q } : {}),
  });
}

/**
 * What dismissing does, by kind of item. Only a dismissed site is kept from being linked (ADR 0012 section 4.3): an
 * asset still joins the project its site is linked to, whatever the state of its own item.
 */
const DISMISS_MEANS: Record<AdminLinkTodo['entityType'], string> = {
  site: 'Dismissing blocks automatic linking. Nexus will not link this item or create a project for it on its own, whatever the name matching setting says.',
  asset:
    'Dismissing only takes the item off this list. If the site of this asset is linked to a project later, Nexus still places the asset there.',
  asset_type: 'Dismissing only takes the item off this list. Nothing else changes.',
  status_value: 'Dismissing only takes the item off this list. Nothing else changes.',
};

/** Why the API refused a confirm or dismiss, inside the dialog. */
function Refused({ problem }: { problem: LinkProblem }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm"
    >
      <p className="font-semibold">{problem.title}</p>
      <p className="mt-1">{problem.message}</p>
      {needsProjects(problem.message) ? <AdminProjectsLink /> : null}
      {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
    </div>
  );
}

/**
 * Device linking to-do list (S3-05, R-62, ADR 0012 section 4): the DATOMS sites and assets the worker could not
 * place on its own. An admin confirms a suggested project or dismisses the item. Everything shown is what
 * `GET /v1/admin/link-todo` returns (`query`, read by LinkingPage, which also handles a refusal).
 */
export function LinkTodosTab({
  filters,
  query,
}: {
  filters: LinkTodoFilters;
  query: ReturnType<typeof useLinkTodos>;
}) {
  const [search, setSearch] = useState({ q: filters.q, source: filters.sourceSystem });
  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const confirm = useConfirmLinkTodo();
  const dismiss = useDismissLinkTodo();
  const noticeRef = useRef<HTMLParagraphElement>(null);
  /** The last action went through: its item leaves the list with its button, so the focus goes to the notice. */
  const done = useRef(false);
  const { update: setFilters } = useUrlFilters(todoFiltersFromParams, paramsFromFilters);

  // Typing is debounced into the URL. The effect depends on the typed text and the URL value only.
  useEffect(() => {
    if (search.q.trim() === filters.q && search.source.trim() === filters.sourceSystem) return;
    const timer = setTimeout(
      () => setFilters({ q: search.q.trim(), sourceSystem: search.source.trim() }),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, filters.q, filters.sourceSystem]);

  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const loadMore = useLoadMoreFocus<HTMLUListElement>(items.length, query.hasNextPage);
  const filtered =
    filters.status !== 'open' ||
    filters.entityType ||
    filters.sourceSystem ||
    filters.hasSuggestion ||
    filters.q;

  const closeAction = () => {
    if (confirm.isPending || dismiss.isPending) return;
    setAction(null);
    confirm.reset();
    dismiss.reset();
  };
  const openAction = (kind: Action['kind'], item: AdminLinkTodo) => {
    confirm.reset();
    dismiss.reset();
    setReason('');
    setNotice(null);
    done.current = false;
    setAction({ kind, item });
  };
  const nameOf = (item: AdminLinkTodo) => item.name ?? item.externalId;

  const run = () => {
    if (!action) return;
    const { item } = action;
    if (action.kind === 'confirm') {
      confirm.mutate(item.id, {
        onSuccess: () => {
          done.current = true;
          setAction(null);
          setNotice(
            `Linked ${entityLabel(item.entityType).toLowerCase()} ${nameOf(item)} to ${
              item.suggestedProjectName ?? 'the suggested project'
            }. Its assets join the project at the next catalogue run.`,
          );
        },
      });
    } else {
      dismiss.mutate(
        { id: item.id, ...(reason.trim() ? { reason: reason.trim() } : {}) },
        {
          onSuccess: () => {
            done.current = true;
            setAction(null);
            setNotice(
              item.entityType === 'site'
                ? `Dismissed ${nameOf(item)}. Nexus will not link or create anything for it automatically.`
                : `Dismissed ${nameOf(item)}. It is off this list; nothing else changed.`,
            );
          },
        },
      );
    }
  };

  const focusNotice = (event: Event) => {
    if (!done.current) return;
    event.preventDefault();
    noticeRef.current?.focus();
  };

  const mutation = action?.kind === 'confirm' ? confirm : dismiss;
  const problem =
    action && mutation.isError ? describeLinkProblem(mutation.error, action.kind) : null;

  return (
    <>
      <form
        role="search"
        aria-label="Filter linking items"
        onSubmit={(event) => event.preventDefault()}
        className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5"
      >
        <div>
          <label htmlFor="todo-status" className="mb-1 block text-sm font-medium">
            Status
          </label>
          <select
            id="todo-status"
            value={filters.status}
            onChange={(e) => setFilters({ status: e.target.value as LinkTodoFilters['status'] })}
            className={inputClass}
          >
            {([...LINK_TODO_STATUSES, 'all'] as const).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="todo-kind" className="mb-1 block text-sm font-medium">
            Type
          </label>
          <select
            id="todo-kind"
            value={filters.entityType}
            onChange={(e) =>
              setFilters({ entityType: e.target.value as LinkTodoFilters['entityType'] })
            }
            className={inputClass}
          >
            <option value="">All types</option>
            {LINK_TODO_ENTITY_TYPES.map((t) => (
              <option key={t} value={t}>
                {entityLabel(t)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="todo-source" className="mb-1 block text-sm font-medium">
            Source system
          </label>
          <input
            id="todo-source"
            type="search"
            value={search.source}
            onChange={(e) => setSearch((s) => ({ ...s, source: e.target.value.slice(0, 100) }))}
            placeholder="For example datoms"
            autoComplete="off"
            className={inputClass}
          />
        </div>
        <div>
          <label htmlFor="todo-suggestion" className="mb-1 block text-sm font-medium">
            Suggestion
          </label>
          <select
            id="todo-suggestion"
            value={filters.hasSuggestion}
            onChange={(e) =>
              setFilters({ hasSuggestion: e.target.value as LinkTodoFilters['hasSuggestion'] })
            }
            className={inputClass}
          >
            <option value="">Any</option>
            <option value="true">Has a suggested project</option>
            <option value="false">No suggested project</option>
          </select>
        </div>
        <div>
          <label htmlFor="todo-q" className="mb-1 block text-sm font-medium">
            Search id or name
          </label>
          <input
            id="todo-q"
            type="search"
            value={search.q}
            onChange={(e) => setSearch((s) => ({ ...s, q: e.target.value.slice(0, 100) }))}
            placeholder="Source id or name"
            autoComplete="off"
            className={inputClass}
          />
        </div>
      </form>

      <div className="mt-4 flex flex-col gap-4">
        <p
          ref={noticeRef}
          role="status"
          tabIndex={-1}
          className={`text-sm font-medium [overflow-wrap:anywhere] empty:hidden ${FOCUS_RING}`}
        >
          {notice}
        </p>
        {query.isPending ? <LoadingState label="Loading linking items…" /> : null}
        {query.isError ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.isSuccess && items.length === 0 ? (
          <EmptyState
            title={filtered ? 'No items match' : 'Nothing is waiting to be linked'}
            message={
              filtered
                ? 'Change or clear the filters.'
                : 'Every site and asset the source reported has been placed, or no run has found one yet.'
            }
          />
        ) : null}
        {items.length > 0 ? (
          <>
            <p className="text-sm text-fg-muted" aria-live="polite">
              {items.length} {items.length === 1 ? 'item' : 'items'} shown, oldest first
              {query.hasNextPage ? ', more available' : ''}
            </p>
            <ul
              ref={loadMore.list}
              tabIndex={-1}
              aria-label="Linking items"
              className={`flex flex-col gap-3 ${FOCUS_RING}`}
            >
              {items.map((item) => (
                <li key={item.id} {...LOAD_MORE_ITEM} className={FOCUS_RING}>
                  <LinkTodoCard
                    item={item}
                    onConfirm={(i) => openAction('confirm', i)}
                    onDismiss={(i) => openAction('dismiss', i)}
                  />
                </li>
              ))}
            </ul>
            {query.hasNextPage ? (
              <div>
                <Button
                  variant="secondary"
                  // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
                  aria-disabled={query.isFetchingNextPage || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                  onClick={(event) => {
                    if (query.isFetchingNextPage) return;
                    loadMore.pressed(event.currentTarget);
                    void query.fetchNextPage();
                  }}
                >
                  {query.isFetchingNextPage ? 'Loading…' : 'Load more items'}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      <ConfirmDialog
        open={action?.kind === 'confirm'}
        onOpenChange={(open) => (open ? undefined : closeAction())}
        onCloseAutoFocus={focusNotice}
        title="Confirm this link?"
        confirmLabel="Confirm link"
        pending={confirm.isPending}
        onConfirm={run}
        description={
          action?.kind === 'confirm' ? (
            <>
              <p>
                Link DATOMS site <strong>{nameOf(action.item)}</strong>{' '}
                <code className="text-xs">({action.item.externalId})</code> to project{' '}
                <strong>{action.item.suggestedProjectName ?? 'the suggested project'}</strong>.
              </p>
              {action.item.recordRetired ? (
                <p className="mt-2 font-medium text-fg">
                  {UNLISTED_SITE} {UNLISTED_CONFIRM}
                </p>
              ) : null}
              <p className="mt-2">
                Nexus checks again that the name still matches only this project. The site&apos;s
                assets join the project at the next catalogue run. The link is audited and can be
                removed later {IN_PROJECTS}.
              </p>
            </>
          ) : null
        }
        error={action?.kind === 'confirm' && problem ? <Refused problem={problem} /> : null}
      />
      <ConfirmDialog
        open={action?.kind === 'dismiss'}
        onOpenChange={(open) => (open ? undefined : closeAction())}
        onCloseAutoFocus={focusNotice}
        title="Dismiss this item?"
        confirmLabel="Dismiss item"
        pending={dismiss.isPending}
        onConfirm={run}
        description={
          action?.kind === 'dismiss' ? (
            <>
              <p>
                Dismiss <strong>{nameOf(action.item)}</strong>{' '}
                <code className="text-xs">({action.item.externalId})</code>.
              </p>
              <p className="mt-2 font-medium text-fg">{DISMISS_MEANS[action.item.entityType]}</p>
              <label htmlFor="dismiss-reason" className="mt-3 mb-1 block font-medium text-fg">
                Reason (optional, kept in the audit log)
              </label>
              <input
                id="dismiss-reason"
                type="text"
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                autoComplete="off"
                className={inputClass}
              />
            </>
          ) : null
        }
        error={action?.kind === 'dismiss' && problem ? <Refused problem={problem} /> : null}
      />
    </>
  );
}
