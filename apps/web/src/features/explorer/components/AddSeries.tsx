import { useId, useState } from 'react';
import { EXPLORER_MAX_SERIES, type ExplorerSeriesRef } from '@nexus/shared';
import { useAssetParameters } from '../../../api/queries';
import { ErrorState } from '../../../components/feedback';
import { Button } from '../../../components/ui';
import { sameSeries } from '../selection';
import { DeviceSelect, ProjectSelect, selectClass } from './Pickers';

/**
 * Adds a series from any device of any project in the caller's scope: pick a project, a device and
 * one of its numeric parameters. The chart holds at most 8 series (the API's limit).
 */
export function AddSeries({
  series,
  initialProject,
  initialAsset,
  canReadAssets,
  onAdd,
}: {
  series: readonly ExplorerSeriesRef[];
  initialProject: string | undefined;
  initialAsset: string | undefined;
  canReadAssets: boolean;
  /** The series and the project its device was picked from. */
  onAdd: (s: ExplorerSeriesRef, projectId: string | undefined) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [project, setProject] = useState(initialProject);
  const [asset, setAsset] = useState(initialAsset);
  const [parameter, setParameter] = useState<string | undefined>(undefined);
  const parameters = useAssetParameters(open ? asset : undefined);
  const full = series.length >= EXPLORER_MAX_SERIES;
  const choice = asset && parameter ? { assetId: asset, parameter } : undefined;
  const duplicate = choice !== undefined && series.some((s) => sameSeries(s, choice));
  const numeric = (parameters.data?.items ?? []).filter((p) => p.dataType === 'number');

  if (!open) {
    return (
      <div className="space-y-1">
        <Button
          variant="secondary"
          disabled={full}
          aria-expanded={false}
          onClick={() => {
            setProject(initialProject);
            setAsset(initialAsset);
            setParameter(undefined);
            setOpen(true);
          }}
        >
          Add a series from another device
        </Button>
        {full ? (
          <p className="text-sm text-fg-muted">
            The chart holds at most {EXPLORER_MAX_SERIES} series. Remove one to add another.
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label="Add a series"
      className="space-y-3 rounded-lg border border-border bg-surface p-3"
    >
      <h3 className="text-sm font-semibold">Add a series</h3>
      <div className="grid gap-3 md:grid-cols-3">
        <ProjectSelect
          id={`${id}-project`}
          value={project}
          onChange={(value) => {
            setProject(value);
            setAsset(undefined);
            setParameter(undefined);
          }}
        />
        <DeviceSelect
          id={`${id}-device`}
          projectId={project}
          value={asset}
          canReadAssets={canReadAssets}
          onChange={(value) => {
            setAsset(value);
            setParameter(undefined);
          }}
        />
        {parameters.isError ? (
          <ErrorState
            error={parameters.error}
            retrying={parameters.isFetching}
            onRetry={() => void parameters.refetch()}
          />
        ) : (
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-parameter`} className="block text-sm font-medium">
              Parameter
            </label>
            <select
              id={`${id}-parameter`}
              className={selectClass}
              value={parameter ?? ''}
              disabled={!asset || parameters.isPending || numeric.length === 0}
              onChange={(event) => setParameter(event.target.value || undefined)}
            >
              <option value="">
                {!asset
                  ? 'Choose a device first'
                  : parameters.isPending
                    ? 'Loading parameters…'
                    : numeric.length === 0
                      ? 'No numeric parameters'
                      : 'Choose a parameter'}
              </option>
              {numeric.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.displayName
                    ? `${p.displayName}${p.unit ? ` (${p.unit})` : ''} · ${p.key}`
                    : p.key}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {duplicate ? (
        <p role="status" className="text-sm text-fg-muted">
          This series is already on the chart.
        </p>
      ) : null}
      {full ? (
        <p role="status" className="text-sm text-fg-muted">
          The chart holds at most {EXPLORER_MAX_SERIES} series. Remove one to add another.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!choice || duplicate || full}
          onClick={() => {
            if (!choice) return;
            onAdd(choice, project);
            setParameter(undefined);
          }}
        >
          Add to chart
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
    </section>
  );
}
