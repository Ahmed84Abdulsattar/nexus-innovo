import { ApiError } from '../../api/client';
import { describeError, type ErrorView } from '../../api/errors';
import { PartlyMarkedError } from '../../api/queries';

const FIELD_LABELS: Record<string, string> = {
  projectId: 'Project',
  assetId: 'Asset',
  parameterKey: 'Parameter',
  dataFrom: 'Time',
  dataTo: 'Time',
  context: 'Sent from',
};

const MAX_FIELD_ERRORS = 5;

export interface ReportErrorView {
  view: ErrorView;
  /** The API's message about the description (422), shown at the text box. */
  descriptionError?: string;
  /** Sending the same report again can help. */
  retry: boolean;
  /** A 404 to a report with a time: the same report without the time may be accepted (Q141). */
  canLeaveOutTime?: boolean;
}

/** "in 1 minute", "in 12 minutes", "in 3 h 5 min": the `Retry-After` wait, rounded up to the minute. */
export function waitText(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 60) return `in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest === 0 ? '' : ` ${rest} min`}`;
}

const codeOf = (error: ApiError): unknown =>
  (error.problem as { code?: unknown } | undefined)?.code;

/**
 * What the dialog says when a report was not accepted (docs/10 `POST /data-issues`). Every answer below 500 means
 * nothing was stored and says so. With no answer, or a 5xx, nobody knows, and the text says that instead.
 * `hasTime`: a time was sent. The API gives one 404 for everything, and a time before the asset joined the project
 * is one of its reasons (Q110), so the text must not claim that access was lost.
 */
export function describeReportError(error: unknown, hasTime: boolean): ReportErrorView {
  const base = describeError(error);
  // The API's fixed `detail` texts repeat what is said here.
  const view = (title: string, message: string): ErrorView => ({
    kind: base.kind,
    title,
    message,
    ...(base.correlationId ? { correlationId: base.correlationId } : {}),
  });
  if (!(error instanceof ApiError) || error.status >= 500) {
    return {
      view: view(
        'Not confirmed',
        'Nexus did not confirm the report, so it may or may not have been stored. Try again now, or check My reports first.',
      ),
      retry: true,
    };
  }
  switch (error.status) {
    case 401:
      return {
        view: view('Sign-in needed', 'Your sign-in has ended. Nothing was sent.'),
        retry: false,
      };
    case 403:
      return {
        view: view('No access', 'You can no longer send data issue reports. Nothing was sent.'),
        retry: false,
      };
    case 404:
      return {
        view: view(
          'Not available',
          hasTime
            ? 'This project or asset is no longer available to you, or the time is from before the asset joined this project. Nothing was sent.'
            : 'This project or asset is no longer available to you. Nothing was sent.',
        ),
        retry: false,
        canLeaveOutTime: hasTime,
      };
    case 409:
      return {
        view: view('Nexus is busy', 'Nexus was busy and nothing was stored. Try again.'),
        retry: true,
      };
    case 422: {
      const errors = error.problem?.errors ?? [];
      const description = errors.find((entry) => entry.path === 'description');
      const others = errors
        .filter((entry) => entry !== description)
        .slice(0, MAX_FIELD_ERRORS)
        .map((entry) => {
          const label = Object.hasOwn(FIELD_LABELS, entry.path) ? FIELD_LABELS[entry.path] : '';
          return label ? `${label}: ${entry.message}` : entry.message;
        });
      return {
        view: view(
          'Report not accepted',
          [
            'Nothing was stored.',
            ...others,
            ...(description ? ['Correct the description, then send it again.'] : []),
          ].join(' '),
        ),
        ...(description ? { descriptionError: description.message } : {}),
        retry: false,
      };
    }
    case 429: {
      const wait =
        error.retryAfterSeconds === undefined ? 'later' : waitText(error.retryAfterSeconds);
      return {
        view:
          codeOf(error) === 'data_issue_rate_limited'
            ? view(
                'Report limit reached',
                `You have sent many reports recently. Try again ${wait}. Nothing was stored.`,
              )
            : view(
                'Too many requests',
                `Nexus is receiving too many requests from you. Try again ${wait}. Nothing was stored.`,
              ),
        retry: false,
      };
    }
    default:
      return { view: view(base.title, `${base.message} Nothing was stored.`), retry: false };
  }
}

/** What a recipient tried to do with a report. */
export type RecipientAction = 'read' | 'resolve' | 'reopen';

const NOTHING_CHANGED: Record<RecipientAction, string> = {
  read: 'Nothing was marked read.',
  resolve: 'Nothing was changed.',
  reopen: 'Nothing was changed.',
};
const NO_LONGER_ALLOWED: Record<RecipientAction, string> = {
  read: 'You can no longer read data issue reports.',
  resolve: 'You can no longer resolve data issue reports.',
  reopen: 'You can no longer reopen data issue reports.',
};

/**
 * What a recipient is told when marking read, resolving or reopening did not work (docs/10). As for sending: an answer
 * below 500 says that nothing changed; with no answer, or a 5xx, nobody knows, and the text says that.
 */
export function describeRecipientError(
  error: unknown,
  action: RecipientAction,
): { view: ErrorView; noteError?: string } {
  if (error instanceof PartlyMarkedError) {
    const { view } = describeRecipientError(error.cause, action);
    return {
      view: {
        ...view,
        title: 'Not all marked read',
        message: `${error.marked} ${error.marked === 1 ? 'report was' : 'reports were'} marked read. Nexus did not confirm the rest. Try again.`,
      },
    };
  }
  const base = describeError(error);
  const nothing = NOTHING_CHANGED[action];
  const view = (title: string, message: string): ErrorView => ({
    kind: base.kind,
    title,
    message,
    ...(base.correlationId ? { correlationId: base.correlationId } : {}),
  });
  if (!(error instanceof ApiError) || error.status >= 500) {
    return {
      view: view(
        'Not confirmed',
        action === 'read'
          ? 'Nexus did not confirm it, so it may or may not be marked read. Try again.'
          : 'Nexus did not confirm the change, so it may or may not have been stored. Try again.',
      ),
    };
  }
  switch (error.status) {
    case 401:
      return { view: view('Sign-in needed', `Your sign-in has ended. ${nothing}`) };
    case 403:
      return { view: view('No access', `${NO_LONGER_ALLOWED[action]} ${nothing}`) };
    case 404:
      return {
        view: view(
          'Not available',
          `${action === 'read' ? 'This project' : 'This report'} is no longer available to you. ${nothing}`,
        ),
      };
    case 409:
      return { view: view('Nexus is busy', `Nexus was busy. ${nothing} Try again.`) };
    case 422: {
      const note = error.problem?.errors?.find((entry) => entry.path === 'note');
      return {
        view: view('Not accepted', note ? `${nothing} Correct the note, then try again.` : nothing),
        ...(note ? { noteError: note.message } : {}),
      };
    }
    case 429:
      return {
        view: view(
          'Too many requests',
          `Nexus is receiving too many requests from you. Try again ${
            error.retryAfterSeconds === undefined ? 'later' : waitText(error.retryAfterSeconds)
          }. ${nothing}`,
        ),
      };
    default:
      return { view: view(base.title, `${base.message} ${nothing}`) };
  }
}
