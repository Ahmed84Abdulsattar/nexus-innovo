import { PROBLEM_CODES, type ProblemCode } from '@nexus/shared';
import { ApiError } from '../../../api/client';
import { describeError } from '../../../api/errors';
import { DRAFT_FIELDS, type DraftField, type FieldErrors } from './draft';

export type ProjectAction =
  'create' | 'save' | 'retire' | 'restore' | 'link' | 'feed' | 'unlink' | 'assign' | 'remove';

export interface ProjectProblem {
  title: string;
  message: string;
  /** The API's own words, only for a refusal this screen has no words for. */
  detail?: string;
  /** The refusal belongs to these fields of the project form. */
  fields: FieldErrors;
}

const fieldOf = (path: string): DraftField | undefined => {
  const root = path.split('.')[0];
  return DRAFT_FIELDS.find((field) => field === root);
};

/** What a role without all projects may not do (docs/08): names, codes and site ids are global. */
const NEEDS_ALL_PROJECTS: Partial<Record<ProjectAction, string>> = {
  create: 'Creating a project needs a role that covers all projects.',
  save: 'Changing the name or the code needs a role that covers all projects. Nothing was saved; undo that change to save the others.',
  restore: 'Restoring a project needs a role that covers all projects.',
};

const NOT_FOUND: Partial<Record<ProjectAction, string>> = {
  link: 'The project was not found, or your role does not cover all projects, which linking a site needs. Nothing was linked.',
  feed: 'The project or this link was not found. Nothing was changed.',
  unlink: 'The project or this link was not found. Nothing was changed.',
  assign:
    'The project or at least one chosen asset was not found, or is not available to you. Nothing was added. Clear the selection and choose again.',
  remove:
    'The project or at least one chosen asset was not found, or is not available to you. Nothing was removed. Clear the selection and choose again.',
};

type Words = { title: string; message: string; field?: DraftField };

/** The refusals this screen can explain, by the problem `code` (docs/10). Their `detail` is never shown. */
function wordsOf(code: ProblemCode, action: ProjectAction): Words | undefined {
  switch (code) {
    case 'project_name_taken':
      return action === 'restore'
        ? {
            title: 'The name is in use',
            message:
              'Another active project now has the same name, so this one was not restored. Rename the other project first.',
          }
        : {
            title: 'The name is in use',
            message: 'Another active project has this name. Choose another name.',
            field: 'name',
          };
    case 'project_code_taken':
      return {
        title: 'The code is in use',
        message:
          'Another project has this code. A retired project keeps its code, so look among the retired ones too. Choose another code.',
        field: 'code',
      };
    case 'unknown_district':
      return {
        title: 'The district is not known',
        message: 'Nexus no longer has this district. Choose another one.',
        field: 'districtId',
      };
    case 'unknown_time_zone':
      return {
        title: 'The time zone is not known',
        message: 'Nexus does not know this time zone. Use a name such as Asia/Dubai.',
        field: 'timezone',
      };
    case 'project_retired':
      return {
        title: 'The project is retired',
        message:
          'The project was retired in the meantime, so nothing was changed. Restore it first.',
      };
    case 'project_has_created_link':
      return {
        title: 'Its DATOMS site is still linked',
        message: `Nexus created this project from a DATOMS site that is still linked, so the project was not ${
          action === 'restore' ? 'restored' : 'retired'
        }. Unlink that site first, on the DATOMS sites tab.`,
      };
    case 'source_already_linked':
      return {
        title: 'The site is already linked',
        message:
          'This site id is already linked to a project, so nothing was added. Unlink it there first.',
      };
    case 'source_feed_taken':
      return {
        title: 'Another site already fills the fields',
        message:
          'Another site of this project already fills its position and type, so nothing was changed. Stop that one first.',
      };
    case 'source_link_unlinked':
      return {
        title: 'Already unlinked',
        message: 'Someone else unlinked this site in the meantime. Nothing more was changed.',
      };
    case 'source_system_unavailable':
      return {
        title: 'The source system is not available',
        message:
          'Nexus has no source system with this code, or it is switched off. Check the code.',
      };
    case 'source_system_not_linkable':
      return {
        title: 'This source has no sites',
        message:
          'This source holds models, not sites, so a site of it cannot be linked here. Its projects are linked by the project code.',
      };
    case 'asset_retired':
      return {
        title: 'A chosen asset is retired',
        message:
          'At least one chosen asset was retired in the meantime, so nothing was added. Clear the selection and choose again.',
      };
    case 'asset_project_changed':
      return {
        title: 'The equipment changed in the meantime',
        message:
          'At least one chosen asset is no longer where this page showed it, so nothing was added.',
      };
    case 'data_busy':
      return {
        title: 'Nexus was busy',
        message: 'Someone else was changing the same data, so nothing was changed. Try again.',
      };
    default:
      return undefined;
  }
}

/** Why the API refused a change, in plain words: what was refused, that nothing changed, and what to do. */
export function describeProjectProblem(
  error: unknown,
  action: ProjectAction,
  /** A `save`: whether it changed the name or the code, which this person's role does not allow. */
  needsAllProjects = action !== 'save',
): ProjectProblem {
  const view = describeError(error);
  const detail = view.problemDetail ? { detail: view.problemDetail } : {};

  if (error instanceof ApiError) {
    const { status, problem } = error;
    const sent = (problem as { code?: string } | undefined)?.code;
    const code = PROBLEM_CODES.find((known) => known === sent);
    const words = code && wordsOf(code, action);
    if (words) {
      return {
        title: words.title,
        message: words.message,
        fields: words.field ? { [words.field]: words.message } : {},
      };
    }
    if (status === 409) {
      return {
        title: 'Not accepted',
        message:
          'The project changed in the meantime, so nothing was done. Check it and try again.',
        ...detail,
        fields: {},
      };
    }
    if (status === 422) {
      const fields: FieldErrors = {};
      const others: string[] = [];
      for (const { path, message } of problem?.errors ?? []) {
        const field = fieldOf(path);
        if (field === undefined) others.push(path ? `${path}: ${message}` : message);
        else {
          const text = path === field ? message : `${path}: ${message}`;
          fields[field] = fields[field] ? `${fields[field]} ${text}` : text;
        }
      }
      return {
        title: 'Not accepted',
        message:
          Object.keys(fields).length > 0
            ? 'Nexus did not accept the marked fields, so nothing was saved.'
            : 'Nexus did not accept the values, so nothing was changed.',
        ...(others.length > 0 ? { detail: others.join(' ') } : {}),
        fields,
      };
    }
    if (status === 403) {
      const message = needsAllProjects ? NEEDS_ALL_PROJECTS[action] : undefined;
      return { title: 'Not allowed', message: message ?? view.message, fields: {} };
    }
    if (status === 404) {
      return {
        title: 'Not found',
        message:
          NOT_FOUND[action] ??
          'The project was not found, or it is no longer available to you. Nothing was changed.',
        fields: {},
      };
    }
    if (status < 500) return { title: view.title, message: view.message, ...detail, fields: {} };
  }
  // No usable answer: the change may have been stored, so never say that nothing happened.
  return {
    title: view.title,
    message:
      'Nexus did not get a clear answer, so the change may or may not have been made. Check the project before you try again.',
    fields: {},
  };
}

/** Someone else moved a chosen asset after this page read it. */
export const isAssetProjectChanged = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.problem as { code?: string } | undefined)?.code === 'asset_project_changed';

export function ProjectProblemNote({ problem }: { problem: ProjectProblem }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm [overflow-wrap:anywhere]"
    >
      <p className="font-semibold">{problem.title}</p>
      <p className="mt-1">{problem.message}</p>
      {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
    </div>
  );
}
