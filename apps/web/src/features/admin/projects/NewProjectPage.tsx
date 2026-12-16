import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useCreateProject } from '../../../api/queries';
import { useAccess } from '../../../auth';
import { NotFound } from '../../../components/feedback';
import { Button, Card, PageHeading } from '../../../components/ui';
import { bodyOf, EMPTY_DRAFT, type Draft, type FieldErrors } from './draft';
import { describeProjectProblem, ProjectProblemNote, type ProjectProblem } from './problems';
import { ProjectFields } from './ProjectFields';
import { projectPath, PROJECTS_PATH, ProjectsLayout } from './shared';

/** What the project page reads from the navigation, to say that the project was just made. */
export const CREATED_STATE = { created: true } as const;

/**
 * `/admin/projects/new`: only a role with all projects may create one (names and codes are global), so for anyone else
 * the page does not exist.
 */
export function NewProjectPage() {
  return useAccess().allProjects ? <NewProject /> : <NotFound />;
}

function NewProject() {
  const navigate = useNavigate();
  const create = useCreateProject();
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [problem, setProblem] = useState<ProjectProblem | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    const { body, errors: found } = bodyOf(draft, EMPTY_DRAFT);
    setErrors(found);
    if (Object.keys(found).length > 0 || body.name === undefined) return;
    create.mutate(
      { ...body, name: body.name },
      {
        // Only while this page is open: a late answer never takes the person away from another page.
        onSuccess: (project) =>
          void navigate(projectPath(project.id), { replace: true, state: CREATED_STATE }),
        onError: (error) => {
          const refused = describeProjectProblem(error, 'create');
          setProblem(refused);
          setErrors(refused.fields);
        },
      },
    );
  };

  return (
    <ProjectsLayout>
      <PageHeading
        eyebrow="Administration"
        title="New project"
        description="Only the name is needed. You can fill the rest, link its DATOMS site and add its equipment afterwards."
        actions={
          <Button asChild variant="secondary">
            <Link to={PROJECTS_PATH}>Back to projects</Link>
          </Button>
        }
      />
      <Card className="mt-4">
        <form aria-label="New project" onSubmit={submit} noValidate>
          <ProjectFields
            draft={draft}
            errors={errors}
            canRename
            onChange={(field, value) => setDraft((d) => ({ ...d, [field]: value }))}
          />
          <div className="mt-6 flex flex-col gap-3">
            {problem ? <ProjectProblemNote problem={problem} /> : null}
            <div>
              <Button
                type="submit"
                aria-disabled={create.isPending || undefined}
                className="aria-disabled:cursor-wait aria-disabled:opacity-60"
              >
                {create.isPending ? 'Creating…' : 'Create project'}
              </Button>
            </div>
          </div>
        </form>
      </Card>
    </ProjectsLayout>
  );
}
