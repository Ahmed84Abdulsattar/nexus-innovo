import type { components } from '../api/schema';

export type SampleProject = components['schemas']['ProjectPageDto_Output']['items'][number];
export type SampleSummary = components['schemas']['ProjectSummaryDto_Output'];

/**
 * TEST DATA ONLY. Ten generic sample projects for the MSW mock (S0-09). The names are not real
 * sites (CLAUDE.md hard rule 3); the points are spread over the UAE to exercise clustering and
 * the state tokens. This file is imported only by src/test/ and the dev-only mock worker, and the
 * production build checks that none of it is in dist/. Shapes follow GET /v1/projects (S2-01).
 */
export const SAMPLE_DISTRICTS = {
  'Sample district A': {
    id: '00000000-0000-4000-8000-00000000000a',
    emirate: 'Abu Dhabi',
  },
  'Sample district B': {
    id: '00000000-0000-4000-8000-00000000000b',
    emirate: 'Dubai',
  },
} as const;

function sample(
  n: number,
  state: string,
  latitude: number | null,
  longitude: number | null,
  extra: Partial<SampleProject> = {},
): SampleProject {
  const id = String(n).padStart(2, '0');
  return {
    id: `00000000-0000-4000-8000-0000000001${id}`,
    name: `Sample project ${id}`,
    code: `SP-${id}`,
    state,
    type: null,
    districtId: null,
    district: null,
    emirate: null,
    latitude,
    longitude,
    equipmentCount: n,
    ...extra,
  };
}

const A = {
  districtId: SAMPLE_DISTRICTS['Sample district A'].id,
  district: 'Sample district A',
  emirate: 'Abu Dhabi',
};
const B = {
  districtId: SAMPLE_DISTRICTS['Sample district B'].id,
  district: 'Sample district B',
  emirate: 'Dubai',
};

export const SAMPLE_PROJECTS: SampleProject[] = [
  sample(1, 'active', 24.45, 54.38, { type: 'Residential', ...A }),
  sample(2, 'active', 25.2, 55.27, { type: 'Commercial', ...B }),
  sample(3, 'active', 25.35, 55.4, { type: 'Residential', ...B }),
  sample(4, 'central_store', 25.41, 55.44, { type: 'Infrastructure', ...B }),
  sample(5, 'finished', 25.79, 55.95, { type: 'Commercial' }),
  sample(6, 'in_bid', 25.12, 56.33, { ...A }),
  sample(7, 'active', 24.21, 55.76, { type: 'Residential', ...A }),
  sample(8, 'central_store', 25.56, 55.55, { type: 'Infrastructure' }),
  sample(9, 'finished', 24.11, 52.73, { type: 'Commercial', ...A }),
  sample(10, 'unknown', 23.13, 53.77),
];

/** State labels as the API would serve them in /v1/config enums. */
export const SAMPLE_STATE_LABELS: Record<string, string> = {
  active: 'Active',
  central_store: 'Central store',
  finished: 'Finished',
  in_bid: 'In bid',
  unknown: 'Unknown',
};

/** What GET /v1/projects/summary returns for a list of projects (counts computed from the list). */
export function summarize(items: readonly SampleProject[]): SampleSummary {
  const count = <K extends string>(keys: readonly K[]) => {
    const map = new Map<K, number>();
    for (const key of keys) map.set(key, (map.get(key) ?? 0) + 1);
    return map;
  };
  const districts = new Map<string, SampleSummary['byDistrict'][number]>();
  for (const p of items) {
    if (p.districtId === null || p.district === null) continue;
    const entry = districts.get(p.districtId);
    if (entry) entry.count += 1;
    else
      districts.set(p.districtId, {
        districtId: p.districtId,
        district: p.district,
        emirate: p.emirate,
        count: 1,
      });
  }
  const typed = items.flatMap((p) => (p.type === null ? [] : [p.type]));
  return {
    total: items.length,
    byState: [...count(items.map((p) => p.state))].map(([state, n]) => ({ state, count: n })),
    byDistrict: [...districts.values()],
    withoutDistrict: items.filter((p) => p.districtId === null).length,
    byType: [...count(typed)].map(([type, n]) => ({ type, count: n })),
    withoutType: items.filter((p) => p.type === null).length,
  };
}
