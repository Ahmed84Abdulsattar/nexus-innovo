import { useEffect, useMemo, useState } from 'react';
import { useAdminUsers, type AdminUserFilters } from '../../../api/queries';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button, Tag } from '../../../components/ui';
import { UserDrawer } from './UserDrawer';
import { formatDubai, inputClass, roleLabel } from './shared';

export const USER_SEARCH_DEBOUNCE_MS = 300;

/** Users Nexus has seen: search, active filter, "Load more" paging, and the detail drawer. */
export function UsersTab() {
  const [text, setText] = useState('');
  const [filters, setFilters] = useState<AdminUserFilters>({ q: '', active: '' });
  const [openId, setOpenId] = useState<string | undefined>(undefined);
  const query = useAdminUsers(filters);

  useEffect(() => {
    const next = text.trim();
    if (next === filters.q) return;
    const timer = setTimeout(() => setFilters((f) => ({ ...f, q: next })), USER_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, filters.q]);

  const users = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1">
          <label htmlFor="user-search" className="mb-1 block text-sm font-medium">
            Search users by name or email
          </label>
          <input
            id="user-search"
            type="search"
            value={text}
            onChange={(event) => setText(event.target.value.slice(0, 100))}
            placeholder="Name or email"
            autoComplete="off"
            className={inputClass}
          />
        </div>
        <div>
          <label htmlFor="user-active" className="mb-1 block text-sm font-medium">
            Status
          </label>
          <select
            id="user-active"
            value={filters.active}
            onChange={(event) =>
              setFilters((f) => ({
                ...f,
                active: event.target.value as AdminUserFilters['active'],
              }))
            }
            className={`${inputClass} sm:w-44`}
          >
            <option value="">All users</option>
            <option value="true">Active</option>
            <option value="false">Inactive</option>
          </select>
        </div>
      </div>

      {query.isPending ? <LoadingState label="Loading users…" /> : null}
      {query.isError ? (
        <ErrorState
          error={query.error}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {query.isSuccess && users.length === 0 ? (
        <EmptyState
          title={filters.q || filters.active ? 'No users match' : 'No users yet'}
          message={
            filters.q || filters.active
              ? 'Change the search or the status filter.'
              : 'Users appear here after they sign in to Nexus for the first time.'
          }
        />
      ) : null}
      {users.length > 0 ? (
        <>
          <p className="text-sm text-fg-muted" aria-live="polite">
            {users.length} {users.length === 1 ? 'user' : 'users'} shown
            {query.hasNextPage ? ', more available' : ''}
          </p>
          <ul aria-label="Users" className="flex flex-col gap-2">
            {users.map((user) => (
              <li key={user.id}>
                <button
                  type="button"
                  onClick={() => setOpenId(user.id)}
                  className="flex min-h-14 w-full flex-col gap-1 rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-sm text-fg shadow-card transition hover:border-border-strong hover:shadow-pop"
                >
                  <span className="flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="font-semibold">{user.displayName ?? '—'}</span>
                      <span className="block text-xs text-fg-muted">{user.email ?? '—'}</span>
                    </span>
                    <Tag label={user.isActive ? 'Active' : 'Inactive'} hollow={!user.isActive} />
                  </span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="sr-only">Roles</span>
                    {user.roles.length === 0 ? (
                      <span className="text-xs text-fg-muted">No roles</span>
                    ) : (
                      user.roles.map((code) => <Tag key={code} label={roleLabel(code)} />)
                    )}
                  </span>
                  <span className="text-xs text-fg-muted">
                    Last seen {formatDubai(user.lastSeenAt)}
                  </span>
                </button>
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
                {query.isFetchingNextPage ? 'Loading…' : 'Load more users'}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      <UserDrawer userId={openId} onClose={() => setOpenId(undefined)} />
    </div>
  );
}
