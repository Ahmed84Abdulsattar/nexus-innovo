import { type ReactNode } from 'react';
import { useExplorerProjects, useProjectAssets } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { ErrorState } from '../../../components/feedback';
import { Button } from '../../../components/ui';

export const selectClass =
  'min-h-11 w-full min-w-0 rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg disabled:cursor-not-allowed disabled:opacity-60';

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      {children}
    </div>
  );
}

function Note({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p role={alert ? 'alert' : 'status'} className="text-sm text-fg-muted">
      {children}
    </p>
  );
}

/** The caller's projects (sites), all pages. */
export function ProjectSelect({
  id,
  label = 'Site (project)',
  value,
  onChange,
}: {
  id: string;
  label?: string;
  value: string | undefined;
  onChange: (projectId: string | undefined) => void;
}) {
  // GET /v1/projects needs `portfolio.read`: no request without it, and cached items never
  // outlive the permission.
  const canList = hasPermission(useAccess(), 'portfolio.read');
  const projects = useExplorerProjects(canList);
  const items = canList ? (projects.data?.pages.flatMap((page) => page.items) ?? []) : [];
  const complete = projects.isSuccess && !projects.hasNextPage;
  const unknown = value !== undefined && complete && !items.some((p) => p.id === value);

  if (!canList) {
    return <Note>The project list is not available to your role.</Note>;
  }
  if (projects.isError && items.length === 0) {
    return (
      <ErrorState
        error={projects.error}
        retrying={projects.isFetching}
        onRetry={() => void projects.refetch()}
      />
    );
  }
  if (complete && items.length === 0) {
    return <Note>No projects assigned to you, so there is nothing to explore yet.</Note>;
  }
  return (
    <Field id={id} label={label}>
      <select
        id={id}
        className={selectClass}
        value={unknown ? '' : (value ?? '')}
        disabled={projects.isPending}
        onChange={(event) => onChange(event.target.value || undefined)}
      >
        <option value="">{projects.isPending ? 'Loading projects…' : 'Choose a project'}</option>
        {items.map((p) => (
          <option key={p.id} value={p.id}>
            {p.code ? `${p.name} (${p.code})` : p.name}
          </option>
        ))}
      </select>
      {projects.isFetchNextPageError ? (
        <div className="flex flex-wrap items-center gap-2">
          <Note alert>Not every project could be loaded.</Note>
          <Button variant="secondary" onClick={() => void projects.fetchNextPage()}>
            Load more projects
          </Button>
        </div>
      ) : null}
      {unknown ? (
        <Note alert>The project in this link is not found, or it is not available to you.</Note>
      ) : null}
    </Field>
  );
}

/** The physical assets (devices) of one project (`asset.read`), all pages. */
export function DeviceSelect({
  id,
  label = 'Device',
  projectId,
  value,
  onChange,
  canReadAssets,
}: {
  id: string;
  label?: string;
  projectId: string | undefined;
  value: string | undefined;
  onChange: (assetId: string | undefined) => void;
  canReadAssets: boolean;
}) {
  const assets = useProjectAssets(projectId ?? '', canReadAssets && projectId !== undefined);
  const items = assets.data?.pages.flatMap((page) => page.items) ?? [];
  const complete = assets.isSuccess && !assets.hasNextPage;
  const unknown = value !== undefined && complete && !items.some((a) => a.id === value);

  if (!canReadAssets) {
    return <Note>The device list is not available to your role.</Note>;
  }
  if (projectId !== undefined && assets.isError && items.length === 0) {
    return (
      <ErrorState
        error={assets.error}
        retrying={assets.isFetching}
        onRetry={() => void assets.refetch()}
      />
    );
  }
  return (
    <Field id={id} label={label}>
      <select
        id={id}
        className={selectClass}
        value={unknown ? '' : (value ?? '')}
        disabled={projectId === undefined || assets.isPending || items.length === 0}
        onChange={(event) => onChange(event.target.value || undefined)}
      >
        <option value="">
          {projectId === undefined
            ? 'Choose a project first'
            : assets.isPending
              ? 'Loading devices…'
              : items.length === 0
                ? 'No devices'
                : 'Choose a device'}
        </option>
        {items.map((a) => (
          <option key={a.id} value={a.id}>
            {(a.assetTypeName ?? a.assetType)
              ? `${a.name} · ${a.assetTypeName ?? a.assetType}`
              : a.name}
          </option>
        ))}
      </select>
      {projectId !== undefined && complete && items.length === 0 ? (
        <Note>This project has no devices.</Note>
      ) : null}
      {unknown ? <Note alert>The device in this link is not found in this project.</Note> : null}
    </Field>
  );
}
