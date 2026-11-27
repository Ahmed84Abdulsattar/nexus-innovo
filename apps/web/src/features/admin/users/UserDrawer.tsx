import { useState } from 'react';
import type { AdminUserDetail } from '@nexus/shared';
import {
  useAdminUser,
  useGrantProjectAccess,
  useGrantUserRole,
  useRevokeProjectAccess,
  useRevokeUserRole,
  useSetUserActive,
} from '../../../api/queries';
import { ErrorState, LoadingState } from '../../../components/feedback';
import { Button, ConfirmDialog, SidePanel, Tag } from '../../../components/ui';
import { ProjectPicker } from './ProjectPicker';
import {
  AdminProblemView,
  ROLE_OPTIONS,
  formatDubai,
  inputClass,
  roleLabel,
  type AdminAction,
} from './shared';

type Pending =
  | { kind: 'revoke-role'; roleCode: string }
  | { kind: 'revoke-grant'; id: string; name: string }
  | { kind: 'deactivate' };

const orDash = (text: string | null) => (text && text.trim() !== '' ? text : '—');

/** The user detail drawer: roles (direct and through groups), groups, last seen, direct project grants. */
export function UserDrawer({
  userId,
  onClose,
}: {
  userId: string | undefined;
  onClose: () => void;
}) {
  const query = useAdminUser(userId);
  const user = query.data;
  return (
    <SidePanel
      open={userId !== undefined}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={user?.displayName ?? user?.email ?? 'User'}
      description="Roles, groups and project access of this user."
    >
      {query.isPending && userId !== undefined ? <LoadingState label="Loading user…" /> : null}
      {query.isError ? (
        <ErrorState
          error={query.error}
          retrying={query.isFetching}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {user ? <UserDetail user={user} /> : null}
    </SidePanel>
  );
}

function UserDetail({ user }: { user: AdminUserDetail }) {
  const grantRole = useGrantUserRole();
  const revokeRole = useRevokeUserRole();
  const setActive = useSetUserActive();
  const grantProject = useGrantProjectAccess();
  const revokeGrant = useRevokeProjectAccess();
  const [roleToGrant, setRoleToGrant] = useState('');
  const [projectId, setProjectId] = useState('');
  const [pending, setPending] = useState<Pending | undefined>(undefined);

  const grantable = ROLE_OPTIONS.filter((code) => !user.directRoles.includes(code));
  const viaGroups = user.groups.filter((g) => g.roles.length > 0);

  const reset = () => {
    revokeRole.reset();
    revokeGrant.reset();
    setActive.reset();
  };
  const confirmError =
    pending?.kind === 'revoke-role'
      ? revokeRole.error
      : pending?.kind === 'revoke-grant'
        ? revokeGrant.error
        : pending?.kind === 'deactivate'
          ? setActive.error
          : null;
  const confirmAction: AdminAction =
    pending?.kind === 'revoke-role'
      ? 'revoke-role'
      : pending?.kind === 'deactivate'
        ? 'deactivate'
        : 'other';
  const confirmPending = revokeRole.isPending || revokeGrant.isPending || setActive.isPending;

  function confirm() {
    if (!pending) return;
    const done = { onSuccess: () => setPending(undefined) };
    if (pending.kind === 'revoke-role') {
      revokeRole.mutate({ userId: user.id, roleCode: pending.roleCode }, done);
    } else if (pending.kind === 'revoke-grant') {
      revokeGrant.mutate(pending.id, done);
    } else {
      setActive.mutate({ userId: user.id, isActive: false }, done);
    }
  }

  return (
    <div className="flex flex-col gap-6 text-sm">
      <section aria-label="Profile" className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Tag label={user.isActive ? 'Active' : 'Inactive'} hollow={!user.isActive} />
        </div>
        <p>Email: {orDash(user.email)}</p>
        <p>Job title: {orDash(user.jobTitle)}</p>
        <p>
          Last seen:{' '}
          <time dateTime={user.lastSeenAt ?? undefined}>{formatDubai(user.lastSeenAt)}</time>
        </p>
        <p className="text-fg-muted">
          Groups last read from a token: {formatDubai(user.groupsSeenAt)}
        </p>
        <div className="mt-2">
          {user.isActive ? (
            <Button
              variant="secondary"
              onClick={() => {
                reset();
                setPending({ kind: 'deactivate' });
              }}
            >
              Deactivate user
            </Button>
          ) : (
            <Button
              variant="secondary"
              disabled={setActive.isPending}
              onClick={() => setActive.mutate({ userId: user.id, isActive: true })}
            >
              Activate user
            </Button>
          )}
        </div>
        {!pending && setActive.isError ? (
          <AdminProblemView error={setActive.error} action="other" />
        ) : null}
      </section>

      <section aria-label="Roles" className="flex flex-col gap-2">
        <h3 className="text-base font-semibold">Roles</h3>
        <p className="text-fg-muted">
          Direct roles are granted here. Group roles come from the groups in the last token.
        </p>
        <h4 className="font-medium">Direct</h4>
        {user.directRoles.length === 0 ? (
          <p className="text-fg-muted">No direct roles.</p>
        ) : (
          <ul aria-label="Direct roles" className="flex flex-col gap-2">
            {user.directRoles.map((code) => (
              <li key={code} className="flex items-center justify-between gap-2">
                <Tag label={roleLabel(code)} />
                <Button
                  variant="secondary"
                  aria-label={`Revoke ${roleLabel(code)} role`}
                  onClick={() => {
                    reset();
                    setPending({ kind: 'revoke-role', roleCode: code });
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
        <h4 className="font-medium">Through groups</h4>
        {viaGroups.length === 0 ? (
          <p className="text-fg-muted">No roles through groups.</p>
        ) : (
          <ul aria-label="Roles through groups" className="flex flex-col gap-2">
            {viaGroups.map((g) => (
              <li key={g.groupId} className="flex flex-wrap items-center gap-2">
                {g.roles.map((code) => (
                  <Tag key={code} label={roleLabel(code)} />
                ))}
                <span className="text-fg-muted">via {g.groupName ?? g.groupId}</span>
              </li>
            ))}
          </ul>
        )}
        <form
          className="mt-1 flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!roleToGrant) return;
            grantRole.mutate(
              { userId: user.id, roleCode: roleToGrant },
              { onSuccess: () => setRoleToGrant('') },
            );
          }}
        >
          <div className="min-w-40 flex-1">
            <label htmlFor="grant-role" className="mb-1 block font-medium">
              Grant a role
            </label>
            <select
              id="grant-role"
              value={roleToGrant}
              onChange={(event) => {
                grantRole.reset();
                setRoleToGrant(event.target.value);
              }}
              className={inputClass}
            >
              <option value="">Choose a role</option>
              {grantable.map((code) => (
                <option key={code} value={code}>
                  {roleLabel(code)}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" disabled={!roleToGrant || grantRole.isPending}>
            Grant role
          </Button>
        </form>
        {grantRole.isError ? <AdminProblemView error={grantRole.error} action="add" /> : null}
      </section>

      <section aria-label="Groups" className="flex flex-col gap-2">
        <h3 className="text-base font-semibold">Groups</h3>
        {user.groups.length === 0 ? (
          <p className="text-fg-muted">No groups in the last token.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {user.groups.map((g) => (
              <li key={g.groupId} className="[overflow-wrap:anywhere]">
                <span className="font-medium">{g.groupName ?? 'Unnamed group'}</span>{' '}
                <span className="text-fg-muted">
                  {g.groupId}
                  {g.roles.length === 0
                    ? ' · not mapped to a role'
                    : ` · ${g.roles.map(roleLabel).join(', ')}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Direct project access" className="flex flex-col gap-2">
        <h3 className="text-base font-semibold">Direct project access</h3>
        <p className="text-fg-muted">
          Projects granted to this user. Projects granted to a group are on the Project access tab.
        </p>
        {user.projectAccess.length === 0 ? (
          <p className="text-fg-muted">No projects granted directly.</p>
        ) : (
          <ul aria-label="Direct project grants" className="flex flex-col gap-2">
            {user.projectAccess.map((grant) => (
              <li key={grant.id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {grant.projectName}
                  {grant.projectCode ? ` (${grant.projectCode})` : ''}
                  {grant.projectRetired ? ' · retired' : ''}
                  <span className="block text-xs text-fg-muted">
                    Granted {formatDubai(grant.grantedAt)}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  aria-label={`Revoke access to ${grant.projectName}`}
                  onClick={() => {
                    reset();
                    setPending({ kind: 'revoke-grant', id: grant.id, name: grant.projectName });
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!projectId) return;
            grantProject.mutate(
              { projectId, userId: user.id },
              { onSuccess: () => setProjectId('') },
            );
          }}
        >
          <ProjectPicker
            label="Grant a project"
            value={projectId}
            onChange={(id) => {
              grantProject.reset();
              setProjectId(id);
            }}
          />
          <div>
            <Button type="submit" disabled={!projectId || grantProject.isPending}>
              Grant project
            </Button>
          </div>
        </form>
        {grantProject.isError ? <AdminProblemView error={grantProject.error} action="add" /> : null}
      </section>

      <ConfirmDialog
        open={pending !== undefined}
        onOpenChange={(open) => (open ? undefined : setPending(undefined))}
        title={
          pending?.kind === 'revoke-role'
            ? `Revoke the ${roleLabel(pending.roleCode)} role?`
            : pending?.kind === 'revoke-grant'
              ? 'Revoke project access?'
              : 'Deactivate this user?'
        }
        description={
          pending?.kind === 'revoke-role'
            ? `${user.displayName ?? 'This user'} loses this directly granted role on the next request.`
            : pending?.kind === 'revoke-grant'
              ? `${user.displayName ?? 'This user'} no longer sees ${pending.name}, unless a group they belong to is also granted it.`
              : `${user.displayName ?? 'This user'} can no longer use Nexus. Users are never deleted; you can activate them again.`
        }
        confirmLabel={
          pending?.kind === 'revoke-role'
            ? 'Revoke role'
            : pending?.kind === 'revoke-grant'
              ? 'Revoke access'
              : 'Deactivate'
        }
        pending={confirmPending}
        onConfirm={confirm}
        error={
          confirmError ? <AdminProblemView error={confirmError} action={confirmAction} /> : null
        }
      />
    </div>
  );
}
