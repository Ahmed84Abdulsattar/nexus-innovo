import { useMemo, useState } from 'react';
import { useAddGroupRole, useGroupRoles, useRemoveGroupRole } from '../../../api/queries';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button, Card, CardTitle, ConfirmDialog, Tag } from '../../../components/ui';
import {
  AdminProblemView,
  ROLE_OPTIONS,
  formatDubai,
  inputClass,
  parseGroupId,
  roleLabel,
} from './shared';

type Mapping = { groupId: string; roleCode: string; groupName: string | null };

/** Entra group to role mappings: list (with "seen in token"), add by GUID, remove with a confirm. */
export function GroupMappingsTab() {
  const query = useGroupRoles();
  const add = useAddGroupRole();
  const remove = useRemoveGroupRole();
  const [groupId, setGroupId] = useState('');
  const [roleCode, setRoleCode] = useState('');
  const [groupName, setGroupName] = useState('');
  const [touched, setTouched] = useState(false);
  const [toRemove, setToRemove] = useState<Mapping | undefined>(undefined);

  const mappings = useMemo(
    () => query.data?.pages.flatMap((page) => page.items) ?? [],
    [query.data],
  );
  const parsedId = parseGroupId(groupId);
  const idError =
    touched && !parsedId
      ? 'Enter a group object id: a GUID such as 00000000-0000-4000-8000-00000000a001.'
      : undefined;
  const roleError = touched && !roleCode ? 'Choose a role.' : undefined;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!parsedId || !roleCode) return;
    const name = groupName.trim();
    add.mutate(
      { groupId: parsedId, roleCode, ...(name ? { groupName: name } : {}) },
      {
        onSuccess: () => {
          setGroupId('');
          setRoleCode('');
          setGroupName('');
          setTouched(false);
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardTitle>Add a group mapping</CardTitle>
        <p className="mb-3 text-sm text-fg-muted">
          Members of the Entra group get the role at their next sign-in. Nexus cannot list Entra
          groups, so copy the group&apos;s object id from Entra. A group can hold several roles.
        </p>
        <form
          onSubmit={submit}
          noValidate
          className="grid gap-3 md:grid-cols-[2fr_1fr_1.5fr_auto] md:items-start"
        >
          <div>
            <label htmlFor="mapping-group-id" className="mb-1 block text-sm font-medium">
              Group id (GUID)
            </label>
            <input
              id="mapping-group-id"
              value={groupId}
              onChange={(event) => {
                add.reset();
                setGroupId(event.target.value);
              }}
              onBlur={() => setTouched(true)}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={idError ? true : undefined}
              aria-describedby={idError ? 'mapping-group-id-error' : undefined}
              className={inputClass}
            />
            {idError ? (
              <p id="mapping-group-id-error" className="mt-1 text-sm font-medium text-error">
                {idError}
              </p>
            ) : null}
          </div>
          <div>
            <label htmlFor="mapping-role" className="mb-1 block text-sm font-medium">
              Role
            </label>
            <select
              id="mapping-role"
              value={roleCode}
              onChange={(event) => {
                add.reset();
                setRoleCode(event.target.value);
              }}
              aria-invalid={roleError ? true : undefined}
              aria-describedby={roleError ? 'mapping-role-error' : undefined}
              className={inputClass}
            >
              <option value="">Choose a role</option>
              {ROLE_OPTIONS.map((code) => (
                <option key={code} value={code}>
                  {roleLabel(code)}
                </option>
              ))}
            </select>
            {roleError ? (
              <p id="mapping-role-error" className="mt-1 text-sm font-medium text-error">
                {roleError}
              </p>
            ) : null}
          </div>
          <div>
            <label htmlFor="mapping-group-name" className="mb-1 block text-sm font-medium">
              Group name (label, optional)
            </label>
            <input
              id="mapping-group-name"
              value={groupName}
              maxLength={200}
              onChange={(event) => setGroupName(event.target.value)}
              autoComplete="off"
              className={inputClass}
            />
          </div>
          <div className="md:pt-6">
            <Button type="submit" disabled={add.isPending} className="w-full md:w-auto">
              {add.isPending ? 'Adding…' : 'Add mapping'}
            </Button>
          </div>
        </form>
        {add.isError ? (
          <div className="mt-3">
            <AdminProblemView error={add.error} action="add" />
          </div>
        ) : null}
      </Card>

      <section aria-label="Group mappings" className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold tracking-tight">Mappings</h2>
        {query.isPending ? <LoadingState label="Loading group mappings…" /> : null}
        {query.isError ? (
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {query.isSuccess && mappings.length === 0 ? (
          <EmptyState
            title="No group mappings"
            message="Nobody can sign in with a role until a group is mapped or a role is granted directly."
          />
        ) : null}
        {mappings.length > 0 ? (
          <ul aria-label="Mappings" className="flex flex-col gap-2">
            {mappings.map((m) => (
              <li
                key={`${m.groupId}/${m.roleCode}`}
                className="flex flex-col gap-2 rounded-lg border border-border bg-surface-raised p-3 text-sm shadow-card sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <p className="font-semibold">{m.groupName ?? 'Unnamed group'}</p>
                  <p className="text-xs text-fg-muted">{m.groupId}</p>
                  <p className="mt-1 flex flex-wrap items-center gap-2">
                    <Tag label={roleLabel(m.roleCode)} />
                    <Tag
                      label={
                        m.seenInToken
                          ? `Seen in ${m.seenUserCount} ${m.seenUserCount === 1 ? 'user' : 'users'}`
                          : 'Not seen in any token'
                      }
                      hollow={!m.seenInToken}
                    />
                  </p>
                  {!m.seenInToken ? (
                    <p className="mt-1 text-xs text-fg-muted">
                      No user&apos;s last token carried this group. Check that it is assigned to the
                      Nexus application in Entra.
                    </p>
                  ) : null}
                  <p className="mt-1 text-xs text-fg-muted">
                    Added {formatDubai(m.createdAt)}
                    {m.createdBy ? ` by ${m.createdBy.displayName ?? 'a user'}` : ''}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  aria-label={`Remove ${roleLabel(m.roleCode)} mapping for ${m.groupName ?? m.groupId}`}
                  onClick={() => {
                    remove.reset();
                    setToRemove(m);
                  }}
                >
                  Remove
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
              {query.isFetchingNextPage ? 'Loading…' : 'Load more mappings'}
            </Button>
          </div>
        ) : null}
      </section>

      <ConfirmDialog
        open={toRemove !== undefined}
        onOpenChange={(open) => (open ? undefined : setToRemove(undefined))}
        title="Remove this group mapping?"
        description={
          toRemove
            ? `Members of ${toRemove.groupName ?? toRemove.groupId} lose the ${roleLabel(toRemove.roleCode)} role at their next sign-in.`
            : ''
        }
        confirmLabel="Remove mapping"
        pending={remove.isPending}
        onConfirm={() => {
          if (toRemove) {
            remove.mutate(
              { groupId: toRemove.groupId, roleCode: toRemove.roleCode },
              { onSuccess: () => setToRemove(undefined) },
            );
          }
        }}
        error={
          remove.isError ? <AdminProblemView error={remove.error} action="remove-mapping" /> : null
        }
      />
    </div>
  );
}
