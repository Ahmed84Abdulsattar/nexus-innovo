import type {
  AssetParametersResponse,
  DeviceCard,
  DeviceValue,
  ExplorerQuery,
  ExplorerResponse,
  HistoryPoint,
  HistoryResolution,
} from '@nexus/shared';
import { BUCKET_SECONDS } from '@nexus/shared';
import { http, HttpResponse } from 'msw';
import { mockAssets } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. A fictional MSW fake of the explorer API (S7-01) for the S7-03 component tests and
 * the dev mock worker. It follows docs/10: parameters with metadata per source type, latest values
 * with their packet time, buckets that leave a gap where there is no data, and `withheld: true` with
 * no points for a position key of a withheld category. Never imported by application code.
 */

const PROJECT = SAMPLE_PROJECTS[0]!;
const assets = () => mockAssets(PROJECT.id);
const named = (name: string) => assets().find((a) => a.name === name)!;

/** The generator with a full parameter set; another asset reports one key. */
export const EXPLORER_DG = () => named('Diesel generator DG-01');
export const EXPLORER_SOLAR = () => named('Solar inverter SI-01');
/** A truck: its `lat` key is a withheld position (the API answers `withheld: true`). */
export const EXPLORER_TRUCK = () => named('Truck T-01');
/** A generator whose latest packet is days old: the API flags it stale and offline. */
export const EXPLORER_DG_OLD = () => named('Diesel generator DG-02');

const seenAt = '2026-11-30T06:00:00.000Z';

type Param = AssetParametersResponse['items'][number];
const param = (over: Partial<Param> & { key: string }): Param => ({
  displayName: null,
  unit: null,
  dataType: 'number',
  category: null,
  lastSeenAt: seenAt,
  ...over,
});

/** Per asset name: the parameter list. Position keys of the truck are left out, as the API does. */
const PARAMETERS: Record<string, Param[]> = {
  'Diesel generator DG-01': [
    param({ key: 'enrg', displayName: 'Energy', unit: 'kWh', category: 'energy' }),
    param({ key: 'fuel_raw' }),
    param({ key: 'hz', displayName: 'Frequency', unit: 'Hz', category: 'electrical' }),
    param({ key: 'mode', displayName: 'Mode', dataType: 'text', category: 'engine' }),
    param({ key: 'watt', displayName: 'Active power', unit: 'kW', category: 'energy' }),
  ],
  'Solar inverter SI-01': [
    param({ key: 'inv_power', displayName: 'AC power', unit: 'kW', category: 'energy' }),
  ],
  'Truck T-01': [param({ key: 'speed', displayName: 'Speed', unit: 'km/h' })],
  'Diesel generator DG-02': [
    param({ key: 'watt', displayName: 'Active power', unit: 'kW', category: 'energy' }),
  ],
};

/** Per asset name: the latest packet values. `hz` is listed but absent here, so its tile shows "—". */
const LATEST: Record<string, Omit<DeviceValue, 'ts'>[]> = {
  'Diesel generator DG-01': [
    {
      key: 'watt',
      displayName: 'Active power',
      unit: 'kW',
      category: 'energy',
      dataType: 'number',
      value: 312.5,
    },
    {
      key: 'enrg',
      displayName: 'Energy',
      unit: 'kWh',
      category: 'energy',
      dataType: 'number',
      value: 18432.25,
    },
    { key: 'fuel_raw', displayName: null, unit: null, category: null, dataType: null, value: 0 },
    {
      key: 'mode',
      displayName: 'Mode',
      unit: null,
      category: 'engine',
      dataType: 'text',
      value: 'AUTO',
    },
  ],
  'Solar inverter SI-01': [
    {
      key: 'inv_power',
      displayName: 'AC power',
      unit: 'kW',
      category: 'energy',
      dataType: 'number',
      value: 84.2,
    },
  ],
  'Truck T-01': [],
  'Diesel generator DG-02': [
    {
      key: 'watt',
      displayName: 'Active power',
      unit: 'kW',
      category: 'energy',
      dataType: 'number',
      value: 41.75,
    },
    // A key the parameter list does not hold yet: its tile comes from the latest packet only.
    { key: 'oil_temp', displayName: null, unit: null, category: null, dataType: null, value: 88 },
  ],
};

const byId = (id: string | readonly string[] | undefined) => assets().find((a) => a.id === id);

const problem = (status: number, title: string, detail: string, extra: object = {}) =>
  HttpResponse.json(
    { type: 'about:blank', title, status, detail, correlationId: 'mock-correlation', ...extra },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

export function mockParameters(assetId: string): AssetParametersResponse | undefined {
  const asset = byId(assetId);
  return asset ? { assetId, items: PARAMETERS[asset.name] ?? [] } : undefined;
}

export function mockDeviceCard(assetId: string): DeviceCard | undefined {
  const asset = byId(assetId);
  if (!asset) return undefined;
  const ts = asset.lastPacketAt;
  return {
    id: asset.id,
    externalId: asset.externalId,
    name: asset.name,
    projectId: PROJECT.id,
    assetType: asset.assetType,
    assetTypeName: asset.assetTypeName,
    category: asset.category,
    categoryName: null,
    siteName: null,
    lifecycleStatus: null,
    createdAt: null,
    nameplate: {
      make: null,
      model: null,
      serialNo: null,
      ratedKva: null,
      capacity: null,
      info: {},
      infoTruncated: false,
    },
    status: {
      sourceValue: asset.statusSourceValue,
      display: asset.statusDisplay,
      since: asset.statusSince,
      observedAt: asset.statusSince,
      details: null,
      detailsTruncated: false,
    },
    latest: {
      ts,
      receivedAt: ts,
      stale: asset.stale,
      offline: asset.offline,
      values: ts ? (LATEST[asset.name] ?? []).map((v) => ({ ...v, ts })) : [],
    },
    location: null,
    timeline: {
      origin: 'observed',
      timezone: 'Asia/Dubai',
      date: '2026-11-30',
      from: '2026-11-29T20:00:00.000Z',
      to: '2026-11-30T20:00:00.000Z',
      segments: [],
    },
    thresholds: { staleAfterSeconds: 300, offlineAfterSeconds: 86_400 },
  };
}

/** The server's default resolution for a range (docs/10 Conventions), simplified for the mock. */
function autoResolution(spanMs: number): HistoryResolution {
  const hours = spanMs / 3_600_000;
  if (hours <= 6) return 'packet';
  if (hours <= 7 * 24) return '5m';
  if (hours <= 90 * 24) return '1h';
  return '1d';
}

/**
 * Buckets from `from` to `to`, with buckets 3 to 5 missing (a gap) and the value depending on the
 * position, so tests can tell buckets apart. At most 400 buckets per series.
 */
export function mockPoints(
  fromMs: number,
  toMs: number,
  resolution: HistoryResolution,
  base: number,
): HistoryPoint[] {
  const width = (BUCKET_SECONDS[resolution] || 600) * 1000;
  const start = Math.ceil(fromMs / width) * width;
  const points: HistoryPoint[] = [];
  for (let t = start, i = 0; t < toMs && i < 400; t += width, i += 1) {
    if (i >= 3 && i <= 5) continue;
    const v = base + (i % 7);
    points.push({
      t: new Date(t).toISOString(),
      min: v - 1,
      avg: v,
      max: v + 2,
      last: v + 1,
      count: resolution === 'packet' ? 1 : 5,
      packets: resolution === 'packet' ? 1 : i % 4 === 0 ? 3 : 5,
      expectedPackets: resolution === 'packet' ? null : 5,
    });
  }
  return points;
}

export function mockExplorerResponse(body: ExplorerQuery): ExplorerResponse | 'not-found' {
  const fromMs = Date.parse(body.from);
  const toMs = Date.parse(body.to);
  const resolution = body.resolution ?? autoResolution(toMs - fromMs);
  const width = BUCKET_SECONDS[resolution];
  const shiftSeconds =
    width > 0 ? Math.ceil((toMs - fromMs) / 1000 / width) * width : (toMs - fromMs) / 1000;
  const series: ExplorerResponse['series'] = [];
  for (const [i, ref] of body.series.entries()) {
    const asset = byId(ref.assetId);
    if (!asset) return 'not-found';
    const meta = (PARAMETERS[asset.name] ?? []).find((p) => p.key === ref.parameter);
    const withheld = asset.name === 'Truck T-01' && ref.parameter === 'lat';
    series.push({
      assetId: asset.id,
      assetName: asset.name,
      parameter: ref.parameter,
      displayName: meta?.displayName ?? null,
      unit: meta?.unit ?? null,
      withheld,
      points: withheld ? [] : mockPoints(fromMs, toMs, resolution, 100 * (i + 1)),
      compare: body.compare
        ? {
            from: new Date(fromMs - shiftSeconds * 1000).toISOString(),
            to: new Date(toMs - shiftSeconds * 1000).toISOString(),
            shiftSeconds,
            points: withheld
              ? []
              : mockPoints(
                  fromMs - shiftSeconds * 1000,
                  toMs - shiftSeconds * 1000,
                  resolution,
                  50,
                ),
          }
        : null,
    });
  }
  return {
    resolution,
    bucketSeconds: width,
    timezone: 'Asia/Dubai',
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    series,
  };
}

export const MOCK_CSV_HEADER =
  'asset_id,asset_name,parameter,display_name,unit,range,bucket_start_utc,bucket_start_dubai,resolution,min,avg,max,last,count,packets,expected_packets';

export const explorerHandlers = () => [
  http.get('*/v1/assets/:assetId/parameters', ({ params }) => {
    const body = mockParameters(String(params['assetId']));
    return body ? HttpResponse.json(body) : problem(404, 'Not Found', 'Not found.');
  }),
  http.get('*/v1/assets/:assetId', ({ params }) => {
    const body = mockDeviceCard(String(params['assetId']));
    return body ? HttpResponse.json(body) : problem(404, 'Not Found', 'Not found.');
  }),
  http.post('*/v1/explorer/query', async ({ request }) => {
    const result = mockExplorerResponse((await request.json()) as ExplorerQuery);
    return result === 'not-found'
      ? problem(404, 'Not Found', 'Not found.')
      : HttpResponse.json(result);
  }),
  http.post('*/v1/explorer/export', async ({ request }) => {
    const body = (await request.json()) as ExplorerQuery;
    const result = mockExplorerResponse(body);
    if (result === 'not-found') return problem(404, 'Not Found', 'Not found.');
    const rows = result.series.flatMap((s) =>
      s.points.map((p) =>
        [
          s.assetId,
          `"${s.assetName}"`,
          `"${s.parameter}"`,
          `"${s.displayName ?? ''}"`,
          `"${s.unit ?? ''}"`,
          '"selected"',
          p.t,
          '',
          result.resolution,
          p.min,
          p.avg,
          p.max,
          p.last,
          p.count,
          p.packets,
          p.expectedPackets ?? '',
        ].join(','),
      ),
    );
    // As the API: the UTF-8 byte order mark first (docs/10, POST /explorer/export).
    return new HttpResponse('\uFEFF' + [MOCK_CSV_HEADER, ...rows].join('\r\n') + '\r\n', {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nexus-explorer-2026-11-30.csv"',
      },
    });
  }),
];
