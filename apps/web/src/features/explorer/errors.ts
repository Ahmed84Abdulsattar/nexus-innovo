import { ApiError } from '../../api/client';
import { describeError, type ErrorView } from '../../api/errors';

/**
 * What the explorer says when the API refuses a chart or an export (docs/10 S7-01 rows). Our own text
 * explains the situation; the API's problem body (its `code` when it sends one, `detail` when it is
 * not the fixed status text, and the field `errors` of a 422) is shown under it as plain text.
 */
export interface ExplorerErrorView extends ErrorView {
  /** The problem body's `code`, when the API sent one. */
  code?: string;
  /** Field failures of a 422 (`path: message`). */
  fieldErrors?: string[];
}

/** Fixed `detail` texts that only repeat the status (docs/10 Errors); not worth showing twice. */
const PLAIN_DETAILS = new Set([
  'Unprocessable Entity.',
  // A 422 with field failures: they are listed, so this line would add nothing (Q114).
  'The request did not pass validation.',
  'Not found.',
  'Unexpected error.',
]);

const RANGE_LIMITS =
  'The explorer allows 1 to 8 series; ranges of at most 6 hours of raw readings, 7 days of 5-minute, 90 days of hourly and 1,830 days of daily buckets; and 5-minute and raw data only while they are kept.';
const LIMITS = `${RANGE_LIMITS} A chart holds at most 2,200 points per series and 30,000 in all (the previous period counts too).`;
const EXPORT_LIMITS = `${RANGE_LIMITS} A file holds at most 50,000 rows.`;

function problemExtras(error: unknown): Pick<ExplorerErrorView, 'code' | 'fieldErrors'> {
  if (!(error instanceof ApiError) || !error.problem) return {};
  const problem = error.problem as ApiError['problem'] & { code?: unknown };
  const out: Pick<ExplorerErrorView, 'code' | 'fieldErrors'> = {};
  if (typeof problem.code === 'string' && problem.code.trim() !== '') {
    out.code = problem.code.trim().slice(0, 100);
  }
  const fields = (problem.errors ?? [])
    .slice(0, 20)
    .map((e) => (e.path ? `${e.path}: ${e.message}` : e.message));
  if (fields.length > 0) out.fieldErrors = fields;
  return out;
}

function base(error: unknown): ExplorerErrorView {
  const view: ExplorerErrorView = { ...describeError(error), ...problemExtras(error) };
  if (view.problemDetail && PLAIN_DETAILS.has(view.problemDetail)) delete view.problemDetail;
  return view;
}

/** A failed POST /v1/explorer/query. */
export function describeQueryError(error: unknown): ExplorerErrorView {
  const view = base(error);
  if (error instanceof ApiError && error.status === 422) {
    return {
      ...view,
      title: 'Over an explorer limit',
      message: `The chart was not drawn because the request is over a limit. ${LIMITS} Choose fewer series, a shorter range or a coarser resolution.`,
    };
  }
  if (error instanceof ApiError && error.status === 404) {
    return {
      ...view,
      title: 'Series not found',
      message:
        'One of the series does not exist, or its device is not available to you. Remove it and try again.',
    };
  }
  return view;
}

/** A failed POST /v1/explorer/export. */
export function describeExportError(error: unknown): ExplorerErrorView {
  const view = base(error);
  if (!(error instanceof ApiError)) return view;
  switch (error.status) {
    case 403:
      return {
        ...view,
        title: 'CSV export is turned off',
        message:
          'CSV export is switched off for Nexus at the moment. An administrator can turn it on.',
      };
    case 429:
      return {
        ...view,
        title: 'Another export is running',
        message:
          error.retryAfterSeconds === undefined
            ? 'Only one export per person runs at a time. Wait for the other one to finish, then try again.'
            : `Only one export per person runs at a time. Try again in ${error.retryAfterSeconds} s.`,
      };
    case 503:
      return {
        ...view,
        title: 'The export took too long',
        message:
          'The export was stopped after 60 seconds and no file was made. Choose fewer series, a shorter range or a coarser resolution.',
      };
    case 422:
      return {
        ...view,
        title: 'Over an export limit',
        message: `The file was not made because the request is over a limit. ${EXPORT_LIMITS}`,
      };
    case 404:
      return {
        ...view,
        title: 'Series not found',
        message: 'One of the series does not exist, or its device is not available to you.',
      };
    default:
      return view;
  }
}
