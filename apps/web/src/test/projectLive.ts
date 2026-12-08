import type {
  EnergySummary,
  EnergyValues,
  EquipmentSummary,
  FreshnessCounts,
  ProjectAssetItem,
  StatusCount,
  TypeSummary,
} from '@nexus/shared';
import { http, HttpResponse } from 'msw';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. Fictional assets for the MSW mock of the project page (S4-04). They follow what
 * the S4-03 API returns (docs/10): a status is the DATOMS label plus a display bucket, a missing
 * status or packet is null, and positions are null for some assets. The status map here (running to
 * running, stopped and offline to off, anything else unknown) stands in for `telemetry.status_map`.
 * Imported only by src/test/ and the dev-only mock worker; the production build checks it is not in dist/.
 */

const STATUS_MAP: Record<string, ProjectAssetItem['statusDisplay']> = {
  running: 'running',
  stopped: 'off',
  offline: 'off',
};
const display = (label: string | null): ProjectAssetItem['statusDisplay'] =>
  (label && STATUS_MAP[label]) || 'unknown';

const STALE_AFTER_S = 300;
const OFFLINE_AFTER_S = 86_400;
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

interface Seed {
  n: number;
  name: string;
  type: string | null;
  typeName: string | null;
  category: string;
  status: string | null;
  /** Age of the newest packet in seconds; null = no packet at all. */
  ageSeconds: number | null;
  /** Offset from the project position in degrees; null = no stored position. */
  offset: [number, number] | null;
  values?: EnergyValues['values'];
}

const SEEDS: Seed[] = [
  {
    n: 1,
    name: 'Tower crane TC-01',
    type: 'tower_crane',
    typeName: 'Tower crane',
    category: 'equipment',
    status: 'running',
    ageSeconds: 45,
    offset: [0.0006, -0.0004],
  },
  {
    n: 2,
    name: 'Tower crane TC-02',
    type: 'tower_crane',
    typeName: 'Tower crane',
    category: 'equipment',
    status: null,
    ageSeconds: null,
    offset: [-0.0005, 0.0007],
  },
  {
    n: 3,
    name: 'Forklift F-01',
    type: 'forklift',
    typeName: 'Forklift',
    category: 'vehicle',
    status: 'stopped',
    ageSeconds: 900,
    offset: [0.0002, 0.0011],
  },
  {
    n: 4,
    name: 'Truck T-01',
    type: 'truck',
    typeName: 'Truck',
    category: 'vehicle',
    status: null,
    ageSeconds: 3 * 86_400,
    offset: null,
  },
  {
    n: 5,
    name: 'Diesel generator DG-01',
    type: 'diesel_generator',
    typeName: 'Diesel generator',
    category: 'energy',
    status: 'running',
    ageSeconds: 30,
    offset: [-0.0009, -0.0006],
    values: [
      { key: 'watt', displayName: 'Active power', unit: 'kW', energyRole: 'load', value: 312.5 },
      { key: 'enrg', displayName: 'Energy', unit: 'kWh', energyRole: null, value: 18432.25 },
    ],
  },
  {
    n: 6,
    name: 'Diesel generator DG-02',
    type: 'diesel_generator',
    typeName: 'Diesel generator',
    category: 'energy',
    status: 'offline',
    ageSeconds: 5 * 86_400,
    offset: [-0.0011, 0.0003],
    values: [
      { key: 'watt', displayName: 'Active power', unit: 'kW', energyRole: 'load', value: 0 },
    ],
  },
  {
    n: 7,
    name: 'Solar inverter SI-01',
    type: 'solar',
    typeName: 'Solar',
    category: 'energy',
    status: 'connected',
    ageSeconds: 60,
    offset: [0.0013, 0.0005],
    values: [
      {
        key: 'inv_power',
        displayName: 'AC power',
        unit: 'kW',
        energyRole: 'generation',
        value: 84.2,
      },
    ],
  },
];

const round = (degrees: number) => Math.round(degrees * 1e6) / 1e6;

function item(projectId: string, seed: Seed): ProjectAssetItem {
  const project = SAMPLE_PROJECTS.find((p) => p.id === projectId);
  const located = seed.offset !== null && project?.latitude != null && project.longitude != null;
  const age = seed.ageSeconds;
  return {
    id: `a0000000-0000-4000-8000-${projectId.slice(-6)}${String(seed.n).padStart(6, '0')}`,
    externalId: `mock-${seed.n}`,
    name: seed.name,
    assetType: seed.type,
    assetTypeName: seed.typeName,
    category: seed.category,
    make: null,
    model: null,
    statusSourceValue: seed.status,
    statusDisplay: display(seed.status),
    statusSince: seed.status === null ? null : ago(2 * 3600),
    lastPacketAt: age === null ? null : ago(age),
    stale: age !== null && age > STALE_AFTER_S,
    offline: age !== null && age > OFFLINE_AFTER_S,
    latitude: located ? round(project!.latitude! + seed.offset![0]) : null,
    longitude: located ? round(project!.longitude! + seed.offset![1]) : null,
    locationAt: located ? ago(600) : null,
  };
}

/** The mock assets of one sample project (the same set for every project). */
export const mockAssets = (projectId: string): ProjectAssetItem[] =>
  SEEDS.map((seed) => item(projectId, seed));

const countBy = (assets: readonly ProjectAssetItem[]): StatusCount[] => {
  const map = new Map<string, StatusCount>();
  for (const a of assets) {
    const key = `${a.statusSourceValue ?? ''}|${a.statusDisplay}`;
    const entry = map.get(key);
    if (entry) entry.count += 1;
    else map.set(key, { sourceValue: a.statusSourceValue, display: a.statusDisplay, count: 1 });
  }
  return [...map.values()];
};

function freshness(assets: readonly ProjectAssetItem[]): FreshnessCounts {
  const packets = assets.flatMap((a) => (a.lastPacketAt ? [a.lastPacketAt] : []));
  return {
    newestPacketAt: packets.length === 0 ? null : packets.sort().at(-1)!,
    noData: assets.filter((a) => a.lastPacketAt === null).length,
    stale: assets.filter((a) => a.stale).length,
    offline: assets.filter((a) => a.offline).length,
  };
}

function byType(assets: readonly ProjectAssetItem[]): TypeSummary[] {
  const groups = new Map<string, ProjectAssetItem[]>();
  for (const a of assets)
    groups.set(a.assetType ?? '', [...(groups.get(a.assetType ?? '') ?? []), a]);
  return [...groups.values()].map((group) => ({
    assetType: group[0]!.assetType,
    displayName: group[0]!.assetTypeName,
    category: group[0]!.category,
    count: group.length,
    byStatus: countBy(group),
    freshness: freshness(group),
  }));
}

const THRESHOLDS = { staleAfterSeconds: STALE_AFTER_S, offlineAfterSeconds: OFFLINE_AFTER_S };

export function mockEquipmentSummary(projectId: string): EquipmentSummary {
  const assets = mockAssets(projectId).filter((a) => a.category !== 'energy');
  return {
    projectId,
    total: assets.length,
    byType: byType(assets),
    byStatus: countBy(assets),
    freshness: freshness(assets),
    thresholds: THRESHOLDS,
  };
}

export function mockEnergySummary(projectId: string): EnergySummary {
  const assets = mockAssets(projectId).filter((a) => a.category === 'energy');
  const values = (a: ProjectAssetItem): EnergyValues => ({
    assetId: a.id,
    externalId: a.externalId,
    name: a.name,
    assetType: a.assetType,
    statusSourceValue: a.statusSourceValue,
    statusDisplay: a.statusDisplay,
    ts: a.lastPacketAt,
    receivedAt: a.lastPacketAt,
    stale: a.stale,
    offline: a.offline,
    values: SEEDS.find((s) => s.name === a.name)?.values ?? [],
  });
  return {
    projectId,
    equipment: {
      total: assets.length,
      byType: byType(assets),
      byStatus: countBy(assets),
      freshness: freshness(assets),
    },
    parameterCategories: ['energy'],
    assets: assets.map(values),
    assetsTruncated: false,
    siteMetrics: [],
    siteMetricsTruncated: false,
    thresholds: THRESHOLDS,
  };
}

const problem = (status: number, title: string) =>
  HttpResponse.json({ type: 'about:blank', title, status, correlationId: 'mock' }, { status });

/** A sample project the mock knows; any other id is the same 404 a project out of scope gets. */
const known = (id: string | readonly string[] | undefined) =>
  SAMPLE_PROJECTS.find((p) => p.id === id);

/** GET /v1/projects/{id}, equipment and energy summaries, assets and energy assets of the sample projects. */
export const projectLiveHandlers = () => [
  http.get('*/v1/projects/:projectId/equipment/summary', ({ params }) =>
    known(params['projectId'])
      ? HttpResponse.json(mockEquipmentSummary(String(params['projectId'])))
      : problem(404, 'Not found'),
  ),
  http.get('*/v1/projects/:projectId/energy/summary', ({ params }) =>
    known(params['projectId'])
      ? HttpResponse.json(mockEnergySummary(String(params['projectId'])))
      : problem(404, 'Not found'),
  ),
  http.get('*/v1/projects/:projectId/assets', ({ params }) =>
    known(params['projectId'])
      ? HttpResponse.json({ items: mockAssets(String(params['projectId'])), nextCursor: null })
      : problem(404, 'Not found'),
  ),
  http.get('*/v1/projects/:projectId', ({ params }) => {
    const project = known(params['projectId']);
    return project
      ? HttpResponse.json({
          ...project,
          address: null,
          timezone: 'Asia/Dubai',
          boundary: null,
          clientName: null,
          consultantName: null,
          managerName: null,
          updatedAt: new Date().toISOString(),
        })
      : problem(404, 'Not found');
  }),
];
