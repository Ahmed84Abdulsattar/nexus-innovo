import { ROLE_CODES, entraIdSchema } from '@nexus/shared';
import { ApiError } from '../../../api/client';
import { describeError } from '../../../api/errors';

/**
 * The role codes the API accepts (the `roles` enum of GET /v1/me, from @nexus/shared). Nexus has
 * no endpoint that lists roles with names yet, so the screen shows the code, made readable. No
 * code is special-cased anywhere in this screen (hard rule 3).
 */
export const ROLE_OPTIONS: readonly string[] = ROLE_CODES;

export function roleLabel(code: string): string {
  const text = code.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const dubai = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Dubai',
});

/** A timestamp in Asia/Dubai, or "—" when there is none (never a guess). */
export function formatDubai(iso: string | null | undefined): string {
  if (!iso) return '—';
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? '—' : `${dubai.format(when)} (Dubai)`;
}

/** Client-side check of a typed Entra group id; the API checks again. Returns the lower-case id. */
export function parseGroupId(text: string): string | undefined {
  const parsed = entraIdSchema.safeParse(text.trim());
  return parsed.success ? parsed.data : undefined;
}

export type AdminAction = 'remove-mapping' | 'revoke-role' | 'deactivate' | 'add' | 'other';

export interface AdminProblem {
  title: string;
  message: string;
  /** How to fix it, when there is a known way. */
  hint?: string;
  /** The API's own detail, as text. */
  detail?: string;
  fieldErrors: string[];
}

/** Turns a failed admin write into what the admin reads: why it was refused, and how to fix it. */
export function describeAdminProblem(error: unknown, action: AdminAction): AdminProblem {
  const view = describeError(error);
  const base = {
    detail: view.problemDetail,
    fieldErrors: error instanceof ApiError ? (error.problem?.errors ?? []).map(fieldText) : [],
  };
  if (error instanceof ApiError && error.status === 409) {
    if (action === 'remove-mapping' || action === 'revoke-role' || action === 'deactivate') {
      // One explanation: the API's own detail when it sent one (it names the exact rule), else ours.
      const fallback =
        action === 'remove-mapping'
          ? 'This is the last group mapping that gives an admin role. Without it nobody could manage access.'
          : action === 'revoke-role'
            ? 'Revoking this role would leave Nexus without an administrator who can sign in.'
            : 'This would leave Nexus without an administrator who can sign in, or it is your own account (you cannot deactivate yourself).';
      return {
        ...base,
        detail: undefined,
        title: 'Nexus must keep an administrator',
        message: base.detail ?? fallback,
        hint: 'Add the new admin group first, then remove the old one.',
      };
    }
    return {
      ...base,
      title: 'Already exists',
      message: 'That change is already in place, so nothing was added.',
    };
  }
  if (view.kind === 'not-found') {
    return {
      ...base,
      title: 'No longer there',
      message:
        'The user, mapping, project or grant was not found. It may have been changed by someone else; the list was refreshed.',
    };
  }
  if (view.kind === 'invalid') {
    return {
      ...base,
      title: 'Not accepted',
      message: 'The values were not accepted. Check the fields below and try again.',
    };
  }
  return { ...base, title: view.title, message: view.message };
}

function fieldText(error: { path: string; message: string }): string {
  return error.path ? `${error.path}: ${error.message}` : error.message;
}

/** Inline error for a failed write. Plain text, announced to screen readers. */
export function AdminProblemView({ error, action }: { error: unknown; action: AdminAction }) {
  const problem = describeAdminProblem(error, action);
  return (
    <div
      role="alert"
      className="rounded-md border border-l-4 border-border border-l-error bg-surface-raised p-3 text-sm"
    >
      <p className="font-semibold">{problem.title}</p>
      <p className="mt-1">{problem.message}</p>
      {problem.hint ? <p className="mt-1 font-medium">{problem.hint}</p> : null}
      {problem.fieldErrors.length > 0 ? (
        <ul className="mt-1 list-disc pl-5">
          {problem.fieldErrors.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : null}
      {problem.detail ? <p className="mt-1 text-fg-muted">{problem.detail}</p> : null}
    </div>
  );
}

export const inputClass =
  'block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg placeholder:text-fg-muted';
