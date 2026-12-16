import { useId, useMemo, useState } from 'react';
import type { AdminAsset, AdminProject } from '@nexus/shared';
import {
  useAdminAssets,
  useAssignAssets,
  useReadAssetsAgain,
  useRemoveAssets,
  type AdminAssetFilters,
} from '../../../api/queries';
import { useAccess } from '../../../auth';
import { EmptyState } from '../../../components/feedback';
import {
  Button,
  Card,
  CardTitle,
  ConfirmDialog,
  filterInputClass,
  filterLabelClass,
} from '../../../components/ui';
import { plural } from '../integrations/format';
import { AssetChecklist, ChoiceNames, NO_CHOICE, type AssetChoice } from './AssetChecklist';
import { describeProjectProblem, isAssetProjectChanged, ProjectProblemNote } from './problems';
import { useNotice, useSearchText } from './shared';

function SearchField({ search }: { search: ReturnType<typeof useSearchText> }) {
  return (
    <label className={filterLabelClass}>
      Search name
      <input
        type="search"
        dir="auto"
        value={search.text}
        maxLength={100}
        onChange={(event) => search.setText(event.target.value)}
        autoComplete="off"
        className={filterInputClass}
      />
    </label>
  );
}

/** The projects the chosen assets leave, each with its assets: what the person must agree to. */
function Moves({ assets, to }: { assets: readonly AdminAsset[]; to: string }) {
  const groups = new Map<string, AdminAsset[]>();
  for (const asset of assets) {
    const key = asset.projectId ?? '';
    groups.set(key, [...(groups.get(key) ?? []), asset]);
  }
  return (
    <>
      {[...groups.values()].map((group) => (
        <div key={group[0]?.projectId} className="mt-2">
          <p>
            {plural(group.length, 'asset')} {group.length === 1 ? 'leaves' : 'leave'}{' '}
            <strong>{group[0]?.projectName ?? 'another project'}</strong>:
          </p>
          <ChoiceNames assets={group} />
        </div>
      ))}
      <p className="mt-3 font-medium text-fg">
        Past readings stay with the old project; only readings from now on belong to {to}. The
        building, level and zone of the moved equipment are cleared.
      </p>
    </>
  );
}

/** Search the assets the caller may place and add the chosen ones; a move out of another project asks first. */
function AddEquipment({
  project,
  onAdded,
}: {
  project: AdminProject;
  onAdded: (text: string) => void;
}) {
  const search = useSearchText();
  // The API gives equipment in no project only to a role with all projects, so the others can only move.
  const { allProjects } = useAccess();
  const [unassigned, setUnassigned] = useState<AdminAssetFilters['unassigned']>(
    allProjects ? 'true' : 'false',
  );
  const query = useAdminAssets({ q: search.q, unassigned, includeRetired: false });
  const [choice, setChoice] = useState<AssetChoice>(NO_CHOICE);
  // The assets of the open question, as the person is shown them. These facts go with the request.
  const [asking, setAsking] = useState<readonly AdminAsset[] | null>(null);
  const assign = useAssignAssets();
  const reread = useReadAssetsAgain();
  const [rereadAt, setRereadAt] = useState(0);
  const [outcome, setOutcome] = useState('');
  const pending = assign.isPending || reread.isPending;
  // As last read, so the question before a move names the project an asset is in now.
  const latest = useMemo(
    () =>
      new Map(
        // A list read before the chosen assets were read again does not know better.
        query.dataUpdatedAt < rereadAt
          ? []
          : query.data?.pages.flatMap((page) => page.items.map((a) => [a.id, a] as const)),
      ),
    [query.data, query.dataUpdatedAt, rereadAt],
  );
  const chosen = [...choice.values()].map((asset) => latest.get(asset.id) ?? asset);
  const movesOf = (assets: readonly AdminAsset[]) =>
    assets.filter((asset) => asset.projectId !== null && asset.projectId !== project.id);
  const moves = movesOf(chosen);
  const askedMoves = movesOf(asking ?? []);
  const joining = (asking?.length ?? 0) - askedMoves.length;

  const add = (assets: readonly AdminAsset[]) => {
    reread.reset();
    setOutcome('');
    assign.mutate(
      { projectId: project.id, assets },
      {
        onSuccess: ({ changed, unchanged }) => {
          setAsking(null);
          setChoice((now) => {
            const next = new Map(now);
            for (const asset of assets) next.delete(asset.id);
            return next;
          });
          onAdded(
            `${
              changed.length > 0
                ? `Added ${plural(changed.length, 'asset')} to ${project.name}.`
                : 'Nothing was added.'
            }${unchanged.length > 0 ? ` ${plural(unchanged.length, 'asset')} already in it.` : ''}`,
          );
        },
        onError: (error) => {
          if (isAssetProjectChanged(error)) readAgain(assets);
        },
      },
    );
  };

  /** Someone moved a chosen asset: keep what can still be added, with the new facts, and ask again about a move. */
  const readAgain = (assets: readonly AdminAsset[]) =>
    reread.mutate(assets, {
      onSuccess: (found) => {
        const now = assets.flatMap((asset) => found.get(asset.id) ?? []);
        const left = now.filter((asset) => asset.projectId !== project.id);
        const already = now.length - left.length;
        const gone = assets.length - now.length;
        setRereadAt(Date.now());
        setChoice((current) => {
          const next = new Map(current);
          for (const asset of assets) next.delete(asset.id);
          for (const asset of left) next.set(asset.id, asset);
          return next;
        });
        const ask = movesOf(left).length > 0;
        setAsking(ask ? left : null);
        setOutcome(
          [
            already > 0
              ? `${plural(already, 'asset')} ${already === 1 ? 'is' : 'are'} already in this project.`
              : '',
            gone > 0
              ? `${plural(gone, 'asset')} ${gone === 1 ? 'is' : 'are'} retired or no longer available to you, and not chosen any more.`
              : '',
            ask
              ? 'Check where the equipment is now, and confirm again.'
              : left.length > 0
                ? `${plural(left.length, 'asset')} ${left.length === 1 ? 'is' : 'are'} still chosen. Add ${left.length === 1 ? 'it' : 'them'} again.`
                : 'Nothing is left to add.',
          ]
            .filter(Boolean)
            .join(' '),
        );
      },
    });

  const press = () => {
    if (pending || chosen.length === 0) return;
    assign.reset();
    if (moves.length > 0) setAsking(chosen);
    else add(chosen);
  };
  const refused = assign.isError ? describeProjectProblem(assign.error, 'assign') : null;
  const changed = isAssetProjectChanged(assign.error);
  const problem =
    refused && !pending ? (
      <ProjectProblemNote
        problem={
          changed
            ? {
                ...refused,
                message: `${refused.message} ${
                  reread.isError ? 'The equipment could not be read again. Try again.' : outcome
                }`,
              }
            : refused
        }
      />
    ) : null;

  return (
    <>
      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <SearchField search={search} />
        {allProjects ? (
          <label className={filterLabelClass}>
            Which assets
            <select
              className={filterInputClass}
              value={unassigned}
              onChange={(event) =>
                setUnassigned(event.target.value as AdminAssetFilters['unassigned'])
              }
            >
              <option value="true">In no project yet</option>
              <option value="false">In a project</option>
              <option value="">All</option>
            </select>
          </label>
        ) : (
          <p className="text-sm text-fg-muted sm:self-end">
            Equipment in your projects. Only an administrator whose role covers all projects sees
            equipment that is in no project yet.
          </p>
        )}
      </div>
      <AssetChecklist
        label="Assets to add"
        query={query}
        choice={choice}
        onChoice={setChoice}
        lockedWhy={(asset) => (asset.projectId === project.id ? 'Already in this project' : null)}
        where={(asset) =>
          asset.projectId === null ? (
            'In no project yet'
          ) : asset.projectId === project.id ? null : (
            <>
              In <bdi>{asset.projectName ?? 'another project'}</bdi>
            </>
          )
        }
        empty={
          <EmptyState
            title="No assets match"
            message={
              unassigned === 'true'
                ? 'Every asset with this name is already in a project. Choose “In a project” to move one.'
                : 'Change the search or the filter.'
            }
          />
        }
      />
      <div className="mt-4 flex flex-col gap-3">
        {asking ? null : problem}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            aria-disabled={chosen.length === 0 || pending || undefined}
            className="aria-disabled:opacity-60"
            onClick={press}
          >
            {pending ? 'Adding…' : 'Add to this project'}
          </Button>
          <span className="text-sm text-fg-muted" aria-live="polite">
            {chosen.length} chosen
            {moves.length > 0 ? `, ${moves.length} from another project` : ''}
          </span>
        </div>
        {allProjects ? (
          <p className="text-sm text-fg-muted">
            Equipment that was never in a project brings its earlier readings into this one.
          </p>
        ) : null}
      </div>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (open) return;
          setAsking(null);
          assign.reset();
        }}
        title={`Move ${askedMoves.length === 1 ? 'this asset' : `${askedMoves.length} assets`} to this project?`}
        confirmLabel={joining > 0 ? 'Move and add' : 'Move'}
        pending={pending}
        onConfirm={() => {
          if (asking) add(asking);
        }}
        description={
          <>
            <Moves assets={askedMoves} to={project.name} />
            {joining > 0 ? (
              <p className="mt-2">
                {plural(joining, 'asset')} in no project yet {joining === 1 ? 'is' : 'are'} added
                too.
              </p>
            ) : null}
          </>
        }
        error={problem}
      />
    </>
  );
}

/**
 * The equipment of a project (S3-09): every asset in it, adding and removing. Both changes are all or nothing. A retired
 * project takes no equipment, but equipment can still leave it.
 */
export function EquipmentTab({ project }: { project: AdminProject }) {
  const { allProjects } = useAccess();
  const retired = project.retiredAt !== null;
  const panel = useId();
  const search = useSearchText();
  const [withRetired, setWithRetired] = useState(false);
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<AssetChoice>(NO_CHOICE);
  const [asking, setAsking] = useState(false);
  const notice = useNotice();
  const remove = useRemoveAssets();
  const query = useAdminAssets({
    q: search.q,
    projectId: project.id,
    unassigned: '',
    includeRetired: withRetired,
  });
  const chosen = useMemo(() => [...choice.values()], [choice]);
  const filtered = search.q !== '' || withRetired;

  const run = () =>
    remove.mutate(
      { projectId: project.id, assetIds: chosen.map((asset) => asset.id) },
      {
        onSuccess: ({ changed, unchanged }) => {
          setAsking(false);
          setChoice(NO_CHOICE);
          notice.say(
            `${
              changed.length > 0
                ? `Removed ${plural(changed.length, 'asset')} from ${project.name}. Nothing was deleted.`
                : 'Nothing was removed.'
            }${
              unchanged.length > 0
                ? ` ${plural(unchanged.length, 'asset')} no longer in it already.`
                : ''
            }`,
          );
        },
      },
    );

  return (
    <div className="flex flex-col gap-4">
      {retired ? (
        <p className="text-sm font-medium">
          The project is retired, so nothing can be added to it. Equipment can still be removed.
        </p>
      ) : (
        <Card aria-label="Add equipment">
          <Button
            variant="secondary"
            aria-expanded={adding}
            aria-controls={panel}
            onClick={() => setAdding(!adding)}
          >
            {adding ? 'Close “Add equipment”' : 'Add equipment'}
          </Button>
          <div id={panel} className="mt-4 empty:hidden">
            {adding ? (
              <AddEquipment project={project} onAdded={(text) => notice.say(text)} />
            ) : null}
          </div>
        </Card>
      )}
      {notice.element}
      <Card aria-label="Equipment of this project">
        <CardTitle>In this project</CardTitle>
        <div className="mb-4 grid gap-3 sm:grid-cols-2">
          <SearchField search={search} />
          <label className="flex min-h-11 items-center gap-2 text-sm sm:self-end">
            <input
              type="checkbox"
              checked={withRetired}
              onChange={(event) => setWithRetired(event.target.checked)}
              className="size-5"
            />
            Show retired assets too
          </label>
        </div>
        <AssetChecklist
          label="Assets in this project"
          query={query}
          choice={choice}
          onChoice={setChoice}
          empty={
            filtered ? (
              <EmptyState title="No assets match" message="Change the search or the filter." />
            ) : (
              <EmptyState
                title="No equipment yet"
                message="Add equipment here, or link its DATOMS site: new equipment of that site then joins on its own."
              />
            )
          }
        />
        {(query.data?.pages[0]?.items.length ?? 0) > 0 || chosen.length > 0 ? (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              aria-disabled={chosen.length === 0 || undefined}
              className="aria-disabled:opacity-60"
              onClick={() => {
                if (chosen.length === 0) return;
                remove.reset();
                notice.clear();
                setAsking(true);
              }}
            >
              Remove from this project
            </Button>
            <span className="text-sm text-fg-muted" aria-live="polite">
              {chosen.length} chosen
            </span>
          </div>
        ) : null}
      </Card>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Remove ${chosen.length === 1 ? 'this asset' : `${chosen.length} assets`} from the project?`}
        confirmLabel="Remove"
        pending={remove.isPending}
        onConfirm={run}
        description={
          <>
            <p>
              From <strong>{project.name}</strong>:
            </p>
            <ChoiceNames assets={chosen} />
            <p className="mt-3 font-medium text-fg">
              Nothing is deleted. Past readings stay with this project; the building, level and zone
              of the equipment are cleared.
            </p>
            <p className="mt-2">
              The equipment is then in no project, and Nexus does not put it back on its own.{' '}
              {allProjects
                ? 'An administrator whose role covers all projects adds it to a project.'
                : 'You cannot undo this: only an administrator whose role covers all projects can add it to a project again.'}
            </p>
          </>
        }
        error={
          remove.isError ? (
            <ProjectProblemNote problem={describeProjectProblem(remove.error, 'remove')} />
          ) : null
        }
      />
    </div>
  );
}
