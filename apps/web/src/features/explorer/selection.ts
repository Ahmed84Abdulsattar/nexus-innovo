import {
  EXPLORER_MAX_SERIES,
  HISTORY_MAX_TIME,
  HISTORY_MIN_TIME,
  HISTORY_RESOLUTIONS,
  MAX_RANGE_SECONDS,
  type ExplorerQuery,
  type ExplorerSeriesRef,
  type HistoryResolution,
} from '@nexus/shared';
import { dubaiLocalToUtcMs } from './time';

/**
 * What the explorer shows, held in the URL query string so a link reproduces the view:
 * `?project=<id>&asset=<id>&s=<assetId>:<parameter>&s=...&range=7d&res=1h&compare=previous`
 * plus `from` and `to` (Dubai `YYYY-MM-DDTHH:mm`) for a custom range. `&p=<assetId>:<projectId>` (one per charted
 * device) keeps the project each device was picked from, so a data issue report can name it (DI-05). A malformed value
 * is ignored.
 */
export const RANGES = ['24h', '7d', '30d', 'custom'] as const;
export type RangeKey = (typeof RANGES)[number];

export const RANGE_LABELS: Record<RangeKey, string> = {
  '24h': '24 h',
  '7d': '7 days',
  '30d': '30 days',
  custom: 'Custom',
};

const RANGE_MS: Record<Exclude<RangeKey, 'custom'>, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

export type ResolutionChoice = 'auto' | HistoryResolution;

export const RESOLUTION_LABELS: Record<ResolutionChoice, string> = {
  auto: 'Auto',
  packet: 'Raw readings',
  '5m': '5 minutes',
  '1h': '1 hour',
  '1d': '1 day (Dubai)',
};

export interface Selection {
  project: string | undefined;
  asset: string | undefined;
  series: ExplorerSeriesRef[];
  /** The project each charted device was picked from, by asset id. Absent when the link does not say. */
  projectOf: Readonly<Record<string, string>>;
  range: RangeKey;
  /** Dubai wall-clock times of a custom range, as typed. */
  from: string | undefined;
  to: string | undefined;
  resolution: ResolutionChoice;
  compare: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export const isUuid = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

/** `<assetId>:<parameter>`; the asset id is a UUID (no colon), so the key may hold any character. */
export function parseSeries(value: string): ExplorerSeriesRef | undefined {
  const at = value.indexOf(':');
  if (at < 0) return undefined;
  const assetId = value.slice(0, at);
  const parameter = value.slice(at + 1);
  if (!isUuid(assetId) || parameter === '' || parameter.length > 200 || CONTROL.test(parameter)) {
    return undefined;
  }
  return { assetId: assetId.toLowerCase(), parameter };
}

export const seriesKey = (s: ExplorerSeriesRef) => `${s.assetId}:${s.parameter}`;

export function sameSeries(a: ExplorerSeriesRef, b: ExplorerSeriesRef): boolean {
  return a.assetId === b.assetId && a.parameter === b.parameter;
}

export function readSelection(params: URLSearchParams): Selection {
  const series: ExplorerSeriesRef[] = [];
  for (const raw of params.getAll('s')) {
    const ref = parseSeries(raw);
    if (ref && !series.some((s) => sameSeries(s, ref)) && series.length < EXPLORER_MAX_SERIES) {
      series.push(ref);
    }
  }
  const charted = new Set(series.map((s) => s.assetId));
  const projectOf: Record<string, string> = {};
  for (const raw of params.getAll('p')) {
    const [assetId, projectId, ...rest] = raw.toLowerCase().split(':');
    if (isUuid(assetId) && isUuid(projectId) && rest.length === 0 && charted.has(assetId)) {
      projectOf[assetId] = projectId;
    }
  }
  const range = params.get('range');
  const res = params.get('res');
  const project = params.get('project');
  const asset = params.get('asset');
  return {
    project: isUuid(project) ? project.toLowerCase() : undefined,
    asset: isUuid(asset) ? asset.toLowerCase() : undefined,
    series,
    projectOf,
    range: (RANGES as readonly string[]).includes(range ?? '') ? (range as RangeKey) : '24h',
    from: params.get('from') ?? undefined,
    to: params.get('to') ?? undefined,
    resolution: (HISTORY_RESOLUTIONS as readonly string[]).includes(res ?? '')
      ? (res as HistoryResolution)
      : 'auto',
    compare: params.get('compare') === 'previous',
  };
}

export function writeSelection(selection: Selection): URLSearchParams {
  const next = new URLSearchParams();
  if (selection.project) next.set('project', selection.project);
  if (selection.asset) next.set('asset', selection.asset);
  for (const s of selection.series) next.append('s', seriesKey(s));
  for (const assetId of new Set(selection.series.map((s) => s.assetId))) {
    const projectId = selection.projectOf[assetId];
    if (projectId) next.append('p', `${assetId}:${projectId}`);
  }
  if (selection.range !== '24h') next.set('range', selection.range);
  if (selection.range === 'custom') {
    if (selection.from) next.set('from', selection.from);
    if (selection.to) next.set('to', selection.to);
  }
  if (selection.resolution !== 'auto') next.set('res', selection.resolution);
  if (selection.compare) next.set('compare', 'previous');
  return next;
}

export type Window = { from: string; to: string } | { error: string };

/**
 * The time window of the chart. A preset ends at `anchorMs` (the time the range was picked or
 * refreshed, so the query key is stable). A custom range is checked against the API bounds that
 * do not depend on the server's choices: from before to, 2000-01-01 to 2100-12-31, at most the
 * longest range of the chosen resolution (the API still has the final say, with a 422).
 */
export function windowOf(selection: Selection, anchorMs: number): Window {
  if (selection.range !== 'custom') {
    return {
      from: new Date(anchorMs - RANGE_MS[selection.range]).toISOString(),
      to: new Date(anchorMs).toISOString(),
    };
  }
  const from = selection.from ? dubaiLocalToUtcMs(selection.from) : null;
  const to = selection.to ? dubaiLocalToUtcMs(selection.to) : null;
  if (from === null || to === null) return { error: 'Enter a start and an end (Dubai time).' };
  if (from >= to) return { error: 'The start must be before the end.' };
  if (from < HISTORY_MIN_TIME || to > HISTORY_MAX_TIME) {
    return { error: 'Times must be between 1 Jan 2000 and 31 Dec 2100.' };
  }
  const longest = MAX_RANGE_SECONDS[selection.resolution === 'auto' ? '1d' : selection.resolution];
  if ((to - from) / 1000 > longest) {
    const days = Math.round(longest / 86_400);
    return {
      error:
        selection.resolution === 'packet'
          ? 'Raw readings can be shown for at most 6 hours.'
          : `This resolution can show at most ${new Intl.NumberFormat('en-AE').format(days)} days.`,
    };
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

/** The request body of POST /v1/explorer/query and /export; undefined when nothing can be asked. */
export function queryBody(selection: Selection, window: Window): ExplorerQuery | undefined {
  if (selection.series.length === 0 || 'error' in window) return undefined;
  return {
    series: selection.series,
    from: window.from,
    to: window.to,
    ...(selection.resolution === 'auto' ? {} : { resolution: selection.resolution }),
    ...(selection.compare ? { compare: 'previous_period' as const } : {}),
  };
}
