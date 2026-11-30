import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { LINK_TODO_ENTITY_TYPES, LINK_TODO_STATUSES, type AdminLinkTodo } from '@nexus/shared';
import {
  useConfirmLinkTodo,
  useDismissLinkTodo,
  useLinkTodos,
  type LinkTodoFilters,
} from '../../../api/queries';
import { ApiError } from '../../../api/client';
import { PageLayout } from '../../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { EmptyState, ErrorState, LoadingState, NotFound } from '../../../components/feedback';
import { Button, ConfirmDialog, PageHeading } from '../../../components/ui';
import { inputClass } from '../users/shared';
import { LinkTodoCard } from './LinkTodoCard';
import { describeLinkProblem, entityLabel } from './reasons';

export const LINK_SEARCH_DEBOUNCE_MS = 300;

type Action = { kind: 'confirm' | 'dismiss'; item: AdminLinkTodo };

const STATUS_LABELS: Record<LinkTodoFilters['status'], string> = {
  open: 'Open',
  linked: 'Linked',
  ignored: 'Dismissed',
  all: 'All',
};

/** Filters live in the URL, so a link (for example from integration health: `?kind=site`) reproduces the view. */
function filtersFromParams(params: URLSearchParams): LinkTodoFilters {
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

function paramsFromFilters(f: LinkTodoFilters): Record<string, string> {
  return {
    ...(f.status !== 'open' ? { status: f.status } : {}),
    ...(f.entityType ? { kind: f.entityType } : {}),
    ...(f.sourceSystem ? { source: f.sourceSystem } : {}),
    ...(f.hasSuggestion ? { suggestion: f.hasSuggestion } : {}),
    ...(f.q ? { q: f.q } : {}),
  };
}

/**
 * Device linking to-do list (S3-05, R-62, ADR 0012 section 4): the DATOMS sites and assets the worker could not
 * place on its own. An admin confirms a suggested project or dismisses the item. Everything shown is what
 * `GET /v1/admin/link-todo` returns. Needs `admin.integrations` and a role with all projects; the API answers
 * 403 or 404 for anyone else, and the page is then the not-found page.
 */
export function LinkingPage() {
  const sections = visible(useAccess(), ADMIN_DESTINATIONS);
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => filtersFromParams(params), [params]);
  const [search, setSearch] = useState({ q: filters.q, source: filters.sourceSystem });
  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const query = useLinkTodos(filters);
  const confirm = useConfirmLinkTodo();
  const dismiss = useDismissLinkTodo();

  const setFilters = (next: Partial<LinkTodoFilters>) =>
    setParams(paramsFromFilters({ ...filters, ...next }), { replace: true });

  // Typing is debounced into the URL. The effect depends on the typed text and the URL value only.
  useEffect(() => {
    if (search.q.trim() === filters.q && search.source.trim() === filters.sourceSystem) return;
    const timer = setTimeout(
      () => setFilters({ q: search.q.trim(), sourceSystem: search.source.trim() }),
      LINK_SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, filters.q, filters.sourceSystem]);

  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const filtered =
    filters.status !== 'open' ||
    filters.entityType ||
    filters.sourceSystem ||
    filters.hasSuggestion ||
    filters.q;

  if (
    query.error instanceof ApiError &&
    (query.error.status === 403 || query.error.status === 404)
  ) {
    return <NotFound />;
  }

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
    setAction({ kind, item });
  };
  const nameOf = (item: AdminLinkTodo) => item.name ?? item.externalId;

  const run = () => {
    if (!action) return;
    const { item } = action;
    if (action.kind === 'confirm') {
      confirm.mutate(item.id, {
        onSuccess: () => {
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
            setAction(null);
            setNotice(
              `Dismissed ${nameOf(item)}. Nexus will not link or create anything for it automatically.`,
            );
          },
        },
      );
    }
  };

  const mutation = action?.kind === 'confirm' ? confirm : dismiss;
  const problem =
    action && mutation.isError ? describeLinkProblem(mutation.error, action.kind) : null;

  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={item.to === '/admin/linking' ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface aria-[current=page]:bg-selected"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      }
    >
      <PageHeading
        eyebrow="Administration"
        title="Device linking"
        description="Sites and assets the DATOMS source reports that Nexus could not place in a project on its own. Confirm a suggested project, or dismiss the item. Items are shown as the source reported them."
      />

      <form
        role="search"
        aria-label="Filter linking items"
        onSubmit={(event) => event.preventDefault()}
        className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5"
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
        <p role="status" className="text-sm font-medium empty:hidden">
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
            <ul aria-label="Linking items" className="flex flex-col gap-3">
              {items.map((item) => (
                <li key={item.id}>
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
                  disabled={query.isFetchingNextPage}
                  onClick={() => void query.fetchNextPage()}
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
              <p className="mt-2">
                Nexus checks again that the name still matches only this project. The site&apos;s
                assets join the project at the next catalogue run. The link is audited and can be
                removed later from the project.
              </p>
            </>
          ) : null
        }
        error={
          action?.kind === 'confirm' && problem ? (
            <div
              role="alert"
              className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm"
            >
              <p className="font-semibold">{problem.title}</p>
              <p className="mt-1">{problem.message}</p>
              {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
            </div>
          ) : null
        }
      />
      <ConfirmDialog
        open={action?.kind === 'dismiss'}
        onOpenChange={(open) => (open ? undefined : closeAction())}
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
              <p className="mt-2 font-medium text-fg">
                Dismissing blocks automatic linking. Nexus will not link this item or create a
                project for it on its own, whatever the name matching setting says.
              </p>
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
        error={
          action?.kind === 'dismiss' && problem ? (
            <div
              role="alert"
              className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm"
            >
              <p className="font-semibold">{problem.title}</p>
              <p className="mt-1">{problem.message}</p>
              {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
            </div>
          ) : null
        }
      />
    </PageLayout>
  );
}
