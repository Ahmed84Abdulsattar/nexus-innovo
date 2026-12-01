import type { EnergyValues, TrendRange, TrendResponse } from '@nexus/shared';
import { http, HttpResponse } from 'msw';
import { mockEnergySummary } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. The MSW mock of the energy page (S5-06 to S5-08): GET .../energy/assets pages
 * through the same energy assets as the energy summary, and GET /assets/{id}/trend answers rollup
 * buckets for the values those assets report. The buckets follow the S5-03 contract (docs/10): oldest
 * first, a bucket with no data is absent (here every 17th to 19th bucket is missing, so a chart shows
 * gaps), never a zero. Imported only by src/test/ and the dev-only mock worker.
 */

const BUCKET_SECONDS: Record<TrendRange, number> = {
  day: 300,
  week: 3_600,
  month: 86_400,
  year: 86_400,
};
const BUCKETS: Record<TrendRange, number> = { day: 288, week: 168, month: 30, year: 365 };
const RESOLUTION = { day: '5m', week: '1h', month: '1d', year: '1d' } as const;
/** Dubai is UTC+4 all year: a Dubai midnight is 20:00 UTC. */
const DUBAI_OFFSET_MS = 4 * 3_600_000;

const problem = (status: number, title: string) =>
  HttpResponse.json({ type: 'about:blank', title, status, correlationId: 'mock' }, { status });

/** Every energy asset of every sample project, by id (the same list the summary returns). */
function energyAssets(): Map<string, EnergyValues> {
  const map = new Map<string, EnergyValues>();
  for (const project of SAMPLE_PROJECTS) {
    for (const asset of mockEnergySummary(project.id).assets) map.set(asset.assetId, asset);
  }
  return map;
}

/** Whether bucket `i` is one of the mock's gaps (no data stored for it). */
export const isMockGap = (i: number) => i % 20 >= 17;

/**
 * Trend buckets of one reported value: a smooth curve around the value the asset last reported,
 * with every 18th to 20th bucket of 20 missing. `now` fixes the window for tests.
 */
export function mockTrend(
  asset: EnergyValues,
  parameter: string,
  range: TrendRange,
  now: Date = new Date(),
): TrendResponse {
  const width = BUCKET_SECONDS[range] * 1000;
  const count = BUCKETS[range];
  const daily = range === 'month' || range === 'year';
  // Daily buckets start at Dubai midnight; the others at whole UTC buckets.
  const to = daily
    ? Math.ceil((now.getTime() + DUBAI_OFFSET_MS) / width) * width - DUBAI_OFFSET_MS
    : Math.floor(now.getTime() / width) * width;
  const from = to - count * width;
  const entry = asset.values.find((v) => v.key === parameter);
  const base = typeof entry?.value === 'number' ? entry.value : null;
  const expected = BUCKET_SECONDS[range] / 60;
  const points: TrendResponse['points'] = [];
  if (base !== null) {
    for (let i = 0; i < count; i += 1) {
      if (isMockGap(i)) continue;
      const avg = Math.round((base + Math.max(base, 10) * 0.2 * Math.sin(i / 6)) * 100) / 100;
      const spread = Math.max(Math.abs(avg) * 0.08, 1);
      const packets = i % 7 === 3 ? Math.round(expected / 2) : expected;
      points.push({
        t: new Date(from + i * width).toISOString(),
        min: Math.round((avg - spread) * 100) / 100,
        avg,
        max: Math.round((avg + spread) * 100) / 100,
        last: avg,
        count: packets,
        packets,
        expectedPackets: expected,
      });
    }
  }
  return {
    assetId: asset.assetId,
    parameter,
    displayName: entry?.displayName ?? null,
    unit: entry?.unit ?? null,
    range,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    resolution: RESOLUTION[range],
    bucketSeconds: BUCKET_SECONDS[range],
    timezone: 'Asia/Dubai',
    withheld: false,
    points,
  };
}

const known = (id: string | readonly string[] | undefined) =>
  SAMPLE_PROJECTS.find((p) => p.id === id);

/** GET .../energy/assets (paged by offset here) and GET /assets/{id}/trend of the sample projects. */
export const energyHandlers = () => [
  http.get('*/v1/projects/:projectId/energy/assets', ({ params, request }) => {
    if (!known(params['projectId'])) return problem(404, 'Not found');
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('cursor') ?? 0);
    const items = mockEnergySummary(String(params['projectId'])).assets;
    const next = offset + limit < items.length ? String(offset + limit) : null;
    return HttpResponse.json({ items: items.slice(offset, offset + limit), nextCursor: next });
  }),
  http.get('*/v1/assets/:assetId/trend', ({ params, request }) => {
    const asset = energyAssets().get(String(params['assetId']));
    if (!asset) return problem(404, 'Not found');
    const url = new URL(request.url);
    const range = (url.searchParams.get('range') ?? '') as TrendRange;
    const parameter = url.searchParams.get('parameter') ?? '';
    if (!(range in BUCKET_SECONDS) || parameter === '') return problem(422, 'Validation failed');
    return HttpResponse.json(mockTrend(asset, parameter, range));
  }),
];
