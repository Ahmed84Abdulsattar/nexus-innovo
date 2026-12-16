import { useState } from 'react';
import { Link } from 'react-router';
import type { AdminProject } from '@nexus/shared';
import { useUpdateProject } from '../../../api/queries';
import { useAccess } from '../../../auth';
import { Button, Card, CardTitle, ConfirmDialog } from '../../../components/ui';
import { plural, When } from '../integrations/format';
import { describeProjectProblem, ProjectProblemNote } from './problems';
import { useNotice } from './shared';

/** The link a source made together with the project: while it is in force the sync owns retiring it (Q59). */
const hasCreatedLink = (project: AdminProject) =>
  project.sources.some((link) => link.active && link.linkMethod === 'created');

/** `list`: the view of the list "Back to projects" returns to. */
function SitesLink({ list }: { list: string }) {
  return (
    <Link
      to="?tab=sites"
      state={{ list }}
      className="inline-flex min-h-11 items-center font-medium underline underline-offset-2"
    >
      DATOMS sites
    </Link>
  );
}

/**
 * Retire an active project, or restore a retired one. It is never a delete: the project, its links, equipment and
 * history stay (CLAUDE.md rule 8). Where the person or the project does not allow it, the reason stands there instead
 * of a button. `unsaved`: the Details tab holds changes that are not saved, which a retired project does not keep.
 */
export function RetireProject({
  project,
  unsaved,
  list,
}: {
  project: AdminProject;
  unsaved: boolean;
  list: string;
}) {
  const { allProjects } = useAccess();
  const update = useUpdateProject();
  const [open, setOpen] = useState(false);
  const notice = useNotice();
  const retired = project.retiredAt !== null;
  const created = hasCreatedLink(project);
  // Held while the dialog is open: the answer turns `retired` around before it has closed.
  const [action, setAction] = useState<'retire' | 'restore'>('retire');

  const run = () =>
    update.mutate(
      { projectId: project.id, body: { retired: action === 'retire' } },
      {
        onSuccess: () => {
          setOpen(false);
          notice.say(
            action === 'retire'
              ? `${project.name} is retired. Nothing was deleted.`
              : `${project.name} is active again.`,
          );
        },
      },
    );

  const button = (
    <Button
      variant="secondary"
      onClick={() => {
        update.reset();
        notice.clear();
        setAction(retired ? 'restore' : 'retire');
        setOpen(true);
      }}
    >
      {retired ? 'Restore project' : 'Retire project'}
    </Button>
  );

  return (
    <Card aria-label={retired ? 'Retired project' : 'Retire this project'}>
      <CardTitle>{retired ? 'This project is retired' : 'Retire this project'}</CardTitle>
      <div className="flex max-w-prose flex-col gap-3 text-sm">
        {retired ? (
          <p>
            Retired <When iso={project.retiredAt} />. It is not on the map, in the lists or in the
            counts. Nothing was deleted.
          </p>
        ) : (
          <p>
            A retired project leaves the map, the lists and the counts for everyone. Nothing is
            deleted, its code stays reserved, and it can be restored.
          </p>
        )}
        {created ? (
          <p>
            Nexus created this project from a DATOMS site that is still linked, so it cannot be{' '}
            {retired ? 'restored' : 'retired'} here yet. Unlink that site first, under{' '}
            <SitesLink list={list} />
            {retired
              ? '.'
              : ', or leave it to Nexus: it retires the project on its own after DATOMS stops listing the site and no equipment is left in it.'}
          </p>
        ) : retired && !allProjects ? (
          <p>Only an administrator whose role covers all projects can restore it.</p>
        ) : (
          <div>{button}</div>
        )}
        {notice.element}
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={action === 'retire' ? 'Retire this project?' : 'Restore this project?'}
        confirmLabel={action === 'retire' ? 'Retire project' : 'Restore project'}
        pending={update.isPending}
        onConfirm={run}
        description={
          action === 'retire' ? (
            <>
              <p>
                <strong>{project.name}</strong> leaves the map, the lists and the counts for
                everyone.
              </p>
              <p className="mt-2">
                Nothing is deleted.{' '}
                {project.assetCount > 0
                  ? project.assetCount === 1
                    ? 'Its 1 asset stays in it and is not shown either; move it first if another project needs it. '
                    : `Its ${plural(project.assetCount, 'asset')} stay in it and are not shown either; move them first if another project needs them. `
                  : ''}
                An administrator whose role covers all projects can restore it.
              </p>
              {unsaved ? (
                <p className="mt-2 font-medium text-fg">
                  The changes to its fields that are not saved yet are dropped.
                </p>
              ) : null}
            </>
          ) : (
            <p>
              <strong>{project.name}</strong> returns to the map, the lists and the counts, with the
              equipment and the links it has.
            </p>
          )
        }
        error={
          update.isError ? (
            <ProjectProblemNote problem={describeProjectProblem(update.error, action)} />
          ) : null
        }
      />
    </Card>
  );
}
