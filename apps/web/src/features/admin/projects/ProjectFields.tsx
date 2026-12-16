import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { AdminProject } from '@nexus/shared';
import { describeError } from '../../../api/errors';
import { useAdminDistricts, useConfig } from '../../../api/queries';
import { MapView, type MapMarker } from '../../../components/map';
import { Button } from '../../../components/ui';
import { inputClass } from '../users/shared';
import { coordinateOf, type Draft, type DraftField, type FieldErrors } from './draft';
import { OwnerTag } from './shared';

/** The longest text the API takes (packages/shared, admin-projects). */
const MAX_LENGTH: Partial<Record<DraftField, number>> = {
  name: 200,
  code: 50,
  type: 100,
  address: 500,
  clientName: 200,
  consultantName: 200,
  managerName: 200,
  timezone: 64,
};
/** Where a street or a village around the point is readable. */
const PREVIEW_ZOOM = 14;

interface FieldsProps {
  draft: Draft;
  errors: FieldErrors;
  onChange: (field: DraftField, value: string) => void;
  /** The stored project; absent for a new one. */
  project?: AdminProject;
  /** Name and code need a role with all projects. */
  canRename: boolean;
}

function FieldFrame({
  id,
  label,
  error,
  hint,
  owner,
  children,
}: {
  id: string;
  label: string;
  error: string | undefined;
  hint?: string | undefined;
  owner?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <label htmlFor={id} className="text-sm font-medium">
          {label}
        </label>
        {owner}
      </div>
      {children}
      {hint ? (
        <p id={`${id}-hint`} className="mt-1 text-xs text-fg-muted">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="mt-1 text-sm font-medium [overflow-wrap:anywhere]">
          <span aria-hidden="true">! </span>
          {error}
        </p>
      ) : null}
    </div>
  );
}

const described = (id: string, hint: unknown, error: unknown) => ({
  'aria-invalid': error ? (true as const) : undefined,
  'aria-describedby':
    [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined,
});

/** The typed position on a map, only when asked for, so the form never loads the map by itself. */
function PositionPreview({ draft }: { draft: Draft }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const lat = coordinateOf(draft.latitude, 90);
  const lng = coordinateOf(draft.longitude, 180);
  const position = useMemo(
    () => (typeof lat === 'number' && typeof lng === 'number' ? { lat, lng } : null),
    [lat, lng],
  );
  const focus = useMemo(() => position && { ...position, zoom: PREVIEW_ZOOM }, [position]);
  const markers = useMemo<MapMarker[]>(
    () =>
      position
        ? [
            {
              id: 'position',
              kind: 'project',
              ...position,
              icon: 'site',
              colorKey: draft.state,
              label: draft.name,
            },
          ]
        : [],
    [position, draft.state, draft.name],
  );
  return (
    <div className="sm:col-span-2">
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
      >
        {open ? 'Hide the map' : 'Show on the map'}
      </Button>
      <div id={panel} className="mt-3 empty:hidden">
        {!open ? null : focus ? (
          <MapView label="Project position" mode="2d" markers={markers} focus={focus} />
        ) : (
          <p className="text-sm text-fg-muted">Give a latitude and a longitude to see them here.</p>
        )}
      </div>
    </div>
  );
}

/**
 * Every field of a project the API takes (docs/10). State names come from `/v1/config`, districts from
 * `/v1/admin/districts`; next to position and type stands who owns them. A value the lists do not have (they failed, or
 * the district is gone) stays in the select, so opening the form never changes it.
 */
export function ProjectFields({ draft, errors, onChange, project, canRename }: FieldsProps) {
  const base = useId();
  const config = useConfig();
  const districts = useAdminDistricts();
  const [advanced, setAdvanced] = useState(false);

  // A refused field takes the focus, so the reason is read and can be fixed at once.
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);
  const [seenErrors, setSeenErrors] = useState(errors);
  if (errors !== seenErrors) {
    setSeenErrors(errors);
    if (errors.timezone ?? errors.boundary) setAdvanced(true);
  }

  const states = config.data?.enums.projectStates ?? [];
  const districtItems = districts.data ?? [];
  const districtText = (name: string, emirate: string | null) =>
    emirate && emirate !== name ? `${name} (${emirate})` : name;

  const text = (field: DraftField, label: string, hint?: string, locked = false) => {
    const id = `${base}-${field}`;
    return (
      <FieldFrame
        id={id}
        label={label}
        error={errors[field]}
        hint={hint}
        owner={field === 'type' && project ? <OwnerTag origin={project.typeOrigin} /> : undefined}
      >
        <input
          id={id}
          type="text"
          dir="auto"
          value={draft[field]}
          maxLength={MAX_LENGTH[field]}
          readOnly={locked}
          required={field === 'name'}
          onChange={(event) => onChange(field, event.target.value)}
          autoComplete="off"
          className={`${inputClass} read-only:bg-surface disabled:opacity-60`}
          {...described(id, hint, errors[field])}
        />
      </FieldFrame>
    );
  };
  const coordinate = (field: 'latitude' | 'longitude', label: string, hint: string) => {
    const id = `${base}-${field}`;
    return (
      <FieldFrame id={id} label={label} error={errors[field]} hint={hint}>
        <input
          id={id}
          type="text"
          inputMode="decimal"
          value={draft[field]}
          maxLength={30}
          onChange={(event) => onChange(field, event.target.value)}
          autoComplete="off"
          className={`${inputClass} tabular-nums disabled:opacity-60`}
          {...described(id, hint, errors[field])}
        />
      </FieldFrame>
    );
  };

  const renameHint = canRename
    ? undefined
    : 'Only an administrator whose role covers all projects can change this.';
  const stateId = `${base}-state`;
  const districtId = `${base}-district`;
  const boundaryId = `${base}-boundary`;
  const boundaryHint =
    'The outline of the site as one GeoJSON Polygon, with [longitude, latitude] positions. Leave it empty for none.';

  return (
    <div ref={form} className="flex flex-col gap-6">
      <div className="grid gap-4 sm:grid-cols-2">
        {text('name', 'Name', renameHint, !canRename)}
        {text(
          'code',
          'Code',
          renameHint ?? 'Used by one project only. A retired project keeps its code.',
          !canRename,
        )}
        <FieldFrame
          id={stateId}
          label="State"
          error={errors.state}
          hint={project ? undefined : 'Not chosen: Nexus stores the state as unknown.'}
        >
          <select
            id={stateId}
            value={draft.state}
            onChange={(event) => onChange('state', event.target.value)}
            className={`${inputClass} disabled:opacity-60`}
            {...described(stateId, !project, errors.state)}
          >
            {project ? null : <option value="">Not chosen</option>}
            {draft.state && !states.some((entry) => entry.key === draft.state) ? (
              <option value={draft.state}>{draft.state.replaceAll('_', ' ')}</option>
            ) : null}
            {states.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </select>
          {config.isError ? (
            <p role="alert" className="mt-1 text-sm">
              The states could not be loaded. {describeError(config.error).message}
            </p>
          ) : null}
        </FieldFrame>
        {text('type', 'Type')}
        <FieldFrame id={districtId} label="District" error={errors.districtId}>
          <select
            id={districtId}
            value={draft.districtId}
            onChange={(event) => onChange('districtId', event.target.value)}
            className={`${inputClass} disabled:opacity-60`}
            aria-busy={districts.isPending}
            {...described(districtId, false, errors.districtId)}
          >
            <option value="">No district</option>
            {draft.districtId && !districtItems.some((d) => d.id === draft.districtId) ? (
              <option value={draft.districtId}>
                {project?.districtId === draft.districtId && project.district
                  ? districtText(project.district, project.emirate)
                  : 'The chosen district'}
              </option>
            ) : null}
            {districtItems.map((d) => (
              <option key={d.id} value={d.id}>
                {districtText(d.name, d.emirate)}
              </option>
            ))}
          </select>
          {districts.isError ? (
            <div role="alert" className="mt-1 text-sm">
              <p>The districts could not be loaded. {describeError(districts.error).message}</p>
              <Button
                variant="secondary"
                className="mt-1"
                onClick={() => void districts.refetch()}
                disabled={districts.isFetching}
              >
                Load the districts again
              </Button>
            </div>
          ) : null}
        </FieldFrame>
        {text('address', 'Address')}
      </div>

      <fieldset className="grid min-w-0 gap-4 sm:grid-cols-2">
        <legend className="mb-2 text-base font-semibold">
          <span className="flex flex-wrap items-center gap-3">
            Position {project ? <OwnerTag origin={project.locationOrigin} /> : null}
          </span>
        </legend>
        {coordinate('latitude', 'Latitude', 'From -90 to 90. Nexus keeps 6 decimals.')}
        {coordinate('longitude', 'Longitude', 'From -180 to 180. Nexus keeps 6 decimals.')}
        <PositionPreview draft={draft} />
      </fieldset>

      <fieldset className="grid min-w-0 gap-4 sm:grid-cols-2">
        <legend className="mb-2 text-base font-semibold">People</legend>
        {text('clientName', 'Client')}
        {text('consultantName', 'Consultant')}
        {text('managerName', 'Project manager')}
      </fieldset>

      <details
        open={advanced}
        onToggle={(event) => setAdvanced(event.currentTarget.open)}
        className="rounded-md border border-border"
      >
        <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-semibold">
          Advanced: time zone and boundary
        </summary>
        <div className="flex flex-col gap-4 border-t border-border p-3">
          {text(
            'timezone',
            'Time zone',
            project
              ? 'A name such as Asia/Dubai. Nexus shows times in Dubai time whatever it is.'
              : 'A name such as Asia/Dubai, which is used when this is empty.',
          )}
          <FieldFrame
            id={boundaryId}
            label="Boundary (GeoJSON)"
            error={errors.boundary}
            hint={boundaryHint}
          >
            <textarea
              id={boundaryId}
              rows={5}
              value={draft.boundary}
              onChange={(event) => onChange('boundary', event.target.value)}
              autoComplete="off"
              spellCheck={false}
              className={`${inputClass} py-2 font-mono text-xs disabled:opacity-60`}
              {...described(boundaryId, boundaryHint, errors.boundary)}
            />
          </FieldFrame>
        </div>
      </details>
    </div>
  );
}
