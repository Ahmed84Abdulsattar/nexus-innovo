import { useMemo, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import type { AdminProject } from '@nexus/shared';
import { useUpdateProject } from '../../../api/queries';
import { useAccess } from '../../../auth';
import { Button, Card, ConfirmDialog } from '../../../components/ui';
import { Row, When } from '../integrations/format';
import {
  bodyOf,
  changedFields,
  draftOf,
  type Draft,
  type FieldErrors,
  type ProjectFieldsBody,
} from './draft';
import { describeProjectProblem, ProjectProblemNote, type ProjectProblem } from './problems';
import { ProjectFields } from './ProjectFields';
import { useNotice } from './shared';

/** The changed fields DATOMS still owns: saving them takes them over for good (ADR 0012 section 4.4). */
function takenOver(project: AdminProject, changed: readonly (keyof Draft)[]): string[] {
  return [
    ...(project.locationOrigin === 'source' &&
    (changed.includes('latitude') || changed.includes('longitude'))
      ? ['position']
      : []),
    ...(project.typeOrigin === 'source' && changed.includes('type') ? ['type'] : []),
  ];
}

/** What the person typed and did not save: only the fields they touched. */
export type DetailsEdits = Partial<Draft>;

export function hasUnsavedEdits(project: AdminProject, edits: DetailsEdits): boolean {
  const stored = draftOf(project);
  return changedFields({ ...stored, ...edits }, stored).length > 0;
}

/**
 * The fields of one project. Only the person's own edits are kept in state (by the page, which drops them when the
 * project is retired), over the stored values, so a refresh shows new stored values and only what was really changed is
 * sent.
 */
export function DetailsTab({
  project,
  edits,
  setEdits,
  dropped,
}: {
  project: AdminProject;
  edits: DetailsEdits;
  setEdits: Dispatch<SetStateAction<DetailsEdits>>;
  /** The project was retired while there were edits that were not saved. */
  dropped: boolean;
}) {
  const { allProjects } = useAccess();
  const update = useUpdateProject();
  const stored = useMemo(() => draftOf(project), [project]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<ProjectProblem | null>(null);
  const notice = useNotice();
  const [asked, setAsked] = useState<{ body: ProjectFieldsBody; fields: string[] } | null>(null);

  const draft: Draft = { ...stored, ...edits };
  const changed = changedFields(draft, stored);
  const retired = project.retiredAt !== null;
  // What was said about the dropped edits goes with them.
  if (retired && (problem !== null || Object.keys(errors).length > 0)) {
    setProblem(null);
    setErrors({});
  }

  const save = (body: ProjectFieldsBody) => {
    const sent = edits;
    update.mutate(
      { projectId: project.id, body },
      {
        onSuccess: () => {
          // What was typed while the save ran is kept.
          setEdits(
            (now) =>
              Object.fromEntries(
                Object.entries(now).filter(
                  ([field, value]) => sent[field as keyof Draft] !== value,
                ),
              ) as DetailsEdits,
          );
          notice.say('Saved.');
        },
        onError: (error) => {
          const refused = describeProjectProblem(
            error,
            'save',
            !allProjects && ('name' in body || 'code' in body),
          );
          setProblem(refused);
          setErrors(refused.fields);
        },
      },
    );
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    setProblem(null);
    notice.clear();
    const { body, errors: found } = bodyOf(draft, stored);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    if (Object.keys(body).length === 0) {
      notice.say('Nothing was changed, so nothing was saved.');
      return;
    }
    const fields = takenOver(project, changed);
    if (fields.length > 0) setAsked({ body, fields });
    else save(body);
  };

  const undo = () => {
    setEdits({});
    setErrors({});
    setProblem(null);
    notice.say('Your changes were undone.', true);
  };

  return (
    <Card aria-label="Project fields">
      <form aria-label="Project fields" onSubmit={submit} noValidate>
        {retired ? (
          <p className="mb-4 text-sm font-medium">
            The project is retired, so its fields cannot be changed until it is restored.
            {dropped ? ' Your changes that were not saved were dropped.' : ''}
          </p>
        ) : null}
        <fieldset disabled={retired} className="min-w-0">
          <legend className="sr-only">Fields of {project.name}</legend>
          <ProjectFields
            draft={draft}
            errors={errors}
            project={project}
            canRename={allProjects}
            onChange={(field, value) => {
              notice.clear();
              setEdits((now) => ({ ...now, [field]: value }));
            }}
          />
        </fieldset>
        <dl className="mt-4 border-t border-border pt-3">
          <Row label="Created in Nexus">
            <When iso={project.createdAt} />
          </Row>
          <Row label="Last changed">
            <When iso={project.updatedAt} />
          </Row>
        </dl>
        {retired ? null : (
          <div className="mt-4 flex flex-col gap-3">
            {problem ? <ProjectProblemNote problem={problem} /> : null}
            {notice.element}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                aria-disabled={update.isPending || undefined}
                className="aria-disabled:cursor-wait aria-disabled:opacity-60"
              >
                {update.isPending ? 'Saving…' : 'Save changes'}
              </Button>
              {changed.length > 0 && !update.isPending ? (
                <>
                  <Button variant="secondary" onClick={undo}>
                    Undo changes
                  </Button>
                  <span className="text-sm text-fg-muted">Not saved yet</span>
                </>
              ) : null}
            </div>
          </div>
        )}
      </form>
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => (open ? undefined : setAsked(null))}
        title={`Take over the ${asked?.fields.join(' and the ') ?? 'field'} from DATOMS?`}
        confirmLabel="Save changes"
        onConfirm={() => {
          if (!asked) return;
          setAsked(null);
          save(asked.body);
        }}
        description={
          asked ? (
            <>
              <p>
                The {asked.fields.join(' and the ')} of <strong>{project.name}</strong>{' '}
                {asked.fields.length === 1 ? 'comes' : 'come'} from DATOMS today.
              </p>
              <p className="mt-2 font-medium text-fg">
                After you save, DATOMS will no longer update{' '}
                {asked.fields.length === 1 ? 'it' : 'them'}. This cannot be undone in Nexus: from
                then on only an administrator changes {asked.fields.length === 1 ? 'it' : 'them'}.
              </p>
            </>
          ) : null
        }
      />
    </Card>
  );
}
