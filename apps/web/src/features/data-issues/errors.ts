import { ApiError } from '../../api/client';
import { describeError, type ErrorView } from '../../api/errors';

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
