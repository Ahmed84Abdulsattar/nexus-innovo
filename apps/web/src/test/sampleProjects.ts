import type { ProjectItem } from '@nexus/shared';
import type { components } from '../api/schema';
import rows from './sampleProjects.data.json' with { type: 'json' };

/** The phase 1 item. The phase 2 live fields (P2-03) are added to the mock with F-1. */
export type SampleProject = ProjectItem;
export type SampleSummary = components['schemas']['ProjectSummaryDto_Output'];

/**
 * TEST DATA ONLY. The ten fictional sample projects of the MSW mock. The rows live in
 * sampleProjects.data.json and mirror db/seeds/dev-sample-projects.sql exactly (name, code, state,
 * type, district, emirate, location), so the mock looks like what the local API serves;
 * apps/api/test/projects-db.test.ts reads the same JSON and compares it with the seeded rows.
 * The names are not real sites (CLAUDE.md hard rule 3). This file is imported only by src/test/
 * and the dev-only mock worker, and the production build checks that none of it is in dist/.
 * District ids are made up here (the database generates its own); equipmentCount is 0 as in the seed.
 */
interface SampleRow {
  n: number;
  name: string;
  code: string | null;
  state: string;
  type: string | null;
  district: string | null;
  emirate: string | null;
  latitude: number;
  longitude: number;
}

const districtId = (name: string) =>
  '00000000-0000-4000-8000-' +
  [...name]
    .reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1e9, 7)
    .toString()
    .padStart(12, '0');

/** Raw rows, as in the seed file. */
export const SAMPLE_ROWS = rows as SampleRow[];

export const SAMPLE_PROJECTS: SampleProject[] = SAMPLE_ROWS.map((row) => ({
  id: '00000000-0000-4000-8000-00000000e0' + String(row.n).padStart(2, '0'),
  name: row.name,
  code: row.code,
  state: row.state,
  type: row.type,
  districtId: row.district === null ? null : districtId(row.district),
  district: row.district,
  emirate: row.emirate,
  latitude: row.latitude,
  longitude: row.longitude,
  equipmentCount: 0,
}));

/** The district ids of the mock, by name. */
export const SAMPLE_DISTRICT_IDS = Object.fromEntries(
  SAMPLE_PROJECTS.flatMap((p) => (p.district && p.districtId ? [[p.district, p.districtId]] : [])),
) as Record<string, string>;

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
