import { useEffect, useMemo, useState } from 'react';
import {
  useAdminUsers,
  useGrantProjectAccess,
  useGroupRoles,
  useProjectAccess,
  useRevokeProjectAccess,
} from '../../../api/queries';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button, Card, CardTitle, ConfirmDialog, Tag } from '../../../components/ui';
import { ProjectPicker } from './ProjectPicker';
import { AdminProblemView, formatDubai, inputClass, parseGroupId } from './shared';

type Subject = 'user' | 'group';
type Grant = {
  id: string;
  projectName: string;
  projectCode: string | null;
  projectRetired: boolean;
  subjectType: Subject;
  userDisplayName: string | null;
  userEmail: string | null;
  groupId: string | null;
  groupName: string | null;
  grantedAt: string;
};

const subjectName = (g: Grant) =>
  g.subjectType === 'user'
    ? (g.userDisplayName ?? g.userEmail ?? 'Unknown user')
    : (g.groupName ?? g.groupId ?? 'Unknown group');

/** Project grants to users and groups: list, grant with a project picker, revoke with a confirm. */
export function ProjectAccessTab() {
  const query = useProjectAccess();
  const grant = useGrantProjectAccess();
  const revoke = useRevokeProjectAccess();
  const [subject, setSubject] = useState<Subject>('user');
  const [projectId, setProjectId] = useState('');
  const [userId, setUserId] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [groupText, setGroupText] = useState('');
  const [touched, setTouched] = useState(false);
  const [toRevoke, setToRevoke] = useState<Grant | undefined>(undefined);

  // The user picker searches by name or email (debounced), like the Users tab.
  const [userQuery, setUserQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setUserQuery(userSearch.trim()), 300);
    return () => clearTimeout(timer);
  }, [userSearch]);
  const users = useAdminUsers({ q: userQuery, active: 'true' });
  const userOptions = useMemo(() => users.data?.pages.flatMap((p) => p.items) ?? [], [users.data]);
  const groups = useGroupRoles();
  const knownGroups = useMemo(() => {
    const byId = new Map<string, string | null>();
    for (const m of groups.data?.pages.flatMap((p) => p.items) ?? []) {
      if (!byId.has(m.groupId) || !byId.get(m.groupId)) byId.set(m.groupId, m.groupName);
    }
    return [...byId];
  }, [groups.data]);

  const rows = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const groupId = parseGroupId(groupText);
  const subjectValue = subject === 'user' ? userId : groupId;
  const projectError = touched && !projectId ? 'Choose a project.' : undefined;
  const subjectError =
    touched && !subjectValue
      ? subject === 'user'
        ? 'Choose a user.'
        : 'Enter a group object id (a GUID).'
      : undefined;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!projectId || !subjectValue) return;
    grant.mutate(
      subject === 'user'
        ? { projectId, userId: subjectValue }
        : { projectId, groupId: subjectValue },
      {
        onSuccess: () => {
          setProjectId('');
          setUserId('');
          setGroupText('');
          setTouched(false);
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardTitle>Grant a project</CardTitle>
        <p className="mb-3 text-sm text-fg-muted">
          Roles that see every project need no grant. A grant gives a user or an Entra group one
          project; it takes effect on their next request.
        </p>
        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <fieldset className="flex flex-wrap gap-4">
            <legend className="mb-1 text-sm font-medium">Grant to</legend>
            {(['user', 'group'] as const).map((value) => (
              <label key={value} className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="grant-subject"
                  value={value}
                  checked={subject === value}
                  onChange={() => {
                    grant.reset();
                    setSubject(value);
                  }}
                  className="size-5"
                />
                {value === 'user' ? 'A user' : 'A group'}
              </label>
            ))}
          </fieldset>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <ProjectPicker label="Project" value={projectId} onChange={setProjectId} />
              {projectError ? (
                <p className="mt-1 text-sm font-medium text-error">{projectError}</p>
              ) : null}
            </div>
            {subject === 'user' ? (
              <div className="flex flex-col gap-2">
                <label htmlFor="grant-user-search" className="text-sm font-medium">
                  Find a user
                </label>
                <input
                  id="grant-user-search"
                  type="search"
                  value={userSearch}
                  onChange={(event) => setUserSearch(event.target.value)}
                  placeholder="Name or email"
                  autoComplete="off"
                  className={inputClass}
                />
                <label htmlFor="grant-user" className="text-sm font-medium">
                  User
                </label>
                <select
                  id="grant-user"
                  value={userId}
                  onChange={(event) => setUserId(event.target.value)}
                  className={inputClass}
                >
                  <option value="">Choose a user</option>
                  {userOptions.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName ?? u.email ?? u.id}
                      {u.email && u.displayName ? ` (${u.email})` : ''}
                    </option>
                  ))}
                </select>
                {users.hasNextPage ? (
                  <p className="text-sm text-fg-muted">More users match: narrow the search.</p>
                ) : null}
                {subjectError ? (
                  <p className="text-sm font-medium text-error">{subjectError}</p>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <label htmlFor="grant-group" className="text-sm font-medium">
                  Group id (GUID)
                </label>
                <input
                  id="grant-group"
                  list="known-groups"
                  value={groupText}
                  onChange={(event) => setGroupText(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={subjectError ? true : undefined}
                  className={inputClass}
                />
                <datalist id="known-groups">
                  {knownGroups.map(([id, name]) => (
                    <option key={id} value={id}>
                      {name ?? id}
                    </option>
                  ))}
                </datalist>
                <p className="text-sm text-fg-muted">
                  Type a group id, or pick one that already has a role mapping.
                </p>
                {subjectError ? (
                  <p className="text-sm font-medium text-error">{subjectError}</p>
                ) : null}
              </div>
            )}
          </div>
          <div>
            <Button type="submit" disabled={grant.isPending}>
              {grant.isPending ? 'Granting…' : 'Grant project'}
            </Button>
          </div>
        </form>
        {grant.isError ? (
          <div className="mt-3">
            <AdminProblemView error={grant.error} action="add" />
          </div>
        ) : null}
      </Card>

      <section aria-label="Project grants" className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold tracking-tight">Grants</h2>
        {query.isPending ? <LoadingState label="Loading project grants…" /> : null}
        {query.isError ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.isSuccess && rows.length === 0 ? (
          <EmptyState
            title="No project grants"
            message="Users whose role does not see every project see no projects until they are granted one."
          />
        ) : null}
        {rows.length > 0 ? (
          <ul aria-label="Grants" className="flex flex-col gap-2">
            {rows.map((g) => (
              <li
                key={g.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-surface-raised p-3 text-sm shadow-card sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <p className="font-semibold">
                    {g.projectName}
                    {g.projectCode ? ` (${g.projectCode})` : ''}
                    {g.projectRetired ? ' · retired' : ''}
                  </p>
                  <p className="mt-1 flex flex-wrap items-center gap-2">
                    <Tag label={g.subjectType === 'user' ? 'User' : 'Group'} />
                    <span>{subjectName(g)}</span>
                    {g.subjectType === 'user' && g.userEmail && g.userDisplayName ? (
                      <span className="text-fg-muted">{g.userEmail}</span>
                    ) : null}
                  </p>
                  <p className="mt-1 text-xs text-fg-muted">Granted {formatDubai(g.grantedAt)}</p>
                </div>
                <Button
                  variant="secondary"
                  aria-label={`Revoke ${g.projectName} from ${subjectName(g)}`}
                  onClick={() => {
                    revoke.reset();
                    setToRevoke(g);
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
        {query.hasNextPage ? (
          <div>
            <Button
              variant="secondary"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? 'Loading…' : 'Load more grants'}
            </Button>
          </div>
        ) : null}
      </section>

      <ConfirmDialog
        open={toRevoke !== undefined}
        onOpenChange={(open) => (open ? undefined : setToRevoke(undefined))}
        title="Revoke this project grant?"
        description={
          toRevoke
            ? `${subjectName(toRevoke)} no longer sees ${toRevoke.projectName} through this grant, from their next request. Their open live connections are closed.`
            : ''
        }
        confirmLabel="Revoke access"
        pending={revoke.isPending}
        onConfirm={() => {
          if (toRevoke) revoke.mutate(toRevoke.id, { onSuccess: () => setToRevoke(undefined) });
        }}
        error={revoke.isError ? <AdminProblemView error={revoke.error} action="other" /> : null}
      />
    </div>
  );
}
