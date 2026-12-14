import type {
  DeviceCard,
  EquipmentItem,
  EquipmentSort,
  ProjectAssetItem,
  Timeline,
} from '@nexus/shared';
import { http, HttpResponse } from 'msw';
import { mockAssets, mockEnergySummary } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. The equipment table (S6-01) and the device card (S6-02) of the MSW mock, built on
 * the project-page mock assets so every screen of a sample project agrees. Nameplates, categories
 * and values are fictional; nulls are as the API sends them for a field DATOMS did not report.
 */

const NAMEPLATES: Record<string, Partial<EquipmentItem['nameplate']> & { categoryName?: string }> =
  {
    'Diesel generator DG-01': {
      make: 'Cummins',
      model: 'C500 D5',
      serialNo: 'DG-500-0042',
      ratedKva: 500,
      capacity: null,
      info: { kva: 500, make: 'Cummins', phase: '3', emission_norm: 'CPCB II', sl_no: null },
      categoryName: 'DG Set',
    },
    'Diesel generator DG-02': {
      ratedKva: 250,
      info: { kva: 250, phase: '3' },
      categoryName: 'DG Set',
    },
    'Tower crane TC-01': {
      make: 'Liebherr',
      model: '280 EC-H',
      info: { make: 'Liebherr', model: '280 EC-H' },
      categoryName: 'Tower Crane',
    },
    'Solar inverter SI-01': {
      capacity: '100 kWp',
      info: { system_capacity_kwp: 100 },
      // Q85: the API's unit per asset_info key (core.nameplate_field), sent only where the reference has one.
      units: { system_capacity_kwp: 'kWp' },
      categoryName: 'Solar',
    },
  };

function toEquipment(asset: ProjectAssetItem): EquipmentItem {
  const plate = NAMEPLATES[asset.name] ?? {};
  return {
    id: asset.id,
    externalId: asset.externalId,
    name: asset.name,
    assetType: asset.assetType,
    assetTypeName: asset.assetTypeName,
    category: asset.category,
    categoryName: plate.categoryName ?? null,
    siteName: null,
    lifecycleStatus: asset.statusSourceValue === null ? null : 'active',
    createdAt: '2025-03-01T06:00:00.000Z',
    nameplate: {
      make: plate.make ?? null,
      model: plate.model ?? null,
      serialNo: plate.serialNo ?? null,
      ratedKva: plate.ratedKva ?? null,
      capacity: plate.capacity ?? null,
      info: plate.info ?? {},
      infoTruncated: false,
      units: plate.units ?? {},
      labels: plate.labels ?? {},
    },
    statusSourceValue: asset.statusSourceValue,
    statusDisplay: asset.statusDisplay,
    statusSince: asset.statusSince,
    lastPacketAt: asset.lastPacketAt,
    stale: asset.stale,
    offline: asset.offline,
  };
}

/** The equipment of one sample project (the same set as the project page mock). */
export const mockEquipment = (projectId: string): EquipmentItem[] =>
  mockAssets(projectId).map(toEquipment);

type SortKey = 'name' | 'type' | 'status' | 'statusSince' | 'lastPacket';
const FIELD: Record<SortKey, (item: EquipmentItem) => string | null> = {
  name: (i) => i.name,
  type: (i) => i.assetTypeName,
  status: (i) => i.statusSourceValue,
  statusSince: (i) => i.statusSince,
  lastPacket: (i) => i.lastPacketAt,
};

/** Sorts like the API: by the key, missing values last in both directions, then by id. */
export function sortEquipment(items: readonly EquipmentItem[], sort: EquipmentSort) {
  const key = sort.replace(/^-/, '') as SortKey;
  const sign = sort.startsWith('-') ? -1 : 1;
  return [...items].sort((a, b) => {
    const x = FIELD[key](a);
    const y = FIELD[key](b);
    if (x === null && y === null) return a.id.localeCompare(b.id);
    if (x === null) return 1;
    if (y === null) return -1;
    return sign * x.localeCompare(y) || a.id.localeCompare(b.id);
  });
}

const problem = (status: number, title: string) =>
  HttpResponse.json({ type: 'about:blank', title, status, correlationId: 'mock' }, { status });

/**
 * GET /v1/projects/{id}/equipment with the API's filters (`type`, `category`, `status`, `q`), `sort`
 * and paging (here the cursor is the offset). Any project the mock does not know is a 404.
 */
export const equipmentHandler = (items: (projectId: string) => EquipmentItem[] = mockEquipment) =>
  http.get('*/v1/projects/:projectId/equipment', ({ params, request }) => {
    const projectId = String(params['projectId']);
    if (!SAMPLE_PROJECTS.some((p) => p.id === projectId)) return problem(404, 'Not found');
    const url = new URL(request.url);
    const get = (name: string) => url.searchParams.get(name) ?? '';
    const q = get('q').toLowerCase();
    const filtered = items(projectId).filter(
      (i) =>
        (!get('type') || i.assetType === get('type')) &&
        (!get('category') || i.category === get('category')) &&
        (!get('status') || i.statusSourceValue === get('status')) &&
        (!q || i.name.toLowerCase().includes(q)),
    );
    const sorted = sortEquipment(filtered, (get('sort') || 'name') as EquipmentSort);
    const limit = Number(get('limit') || 50);
    const offset = Number(get('cursor') || 0);
    const next = offset + limit < sorted.length ? String(offset + limit) : null;
    return HttpResponse.json({ items: sorted.slice(offset, offset + limit), nextCursor: next });
  });

/** Today in Dubai as the API computes it, and its UTC bounds (Dubai is UTC+4 all year). */
export function dubaiDay(date?: string): Pick<Timeline, 'date' | 'from' | 'to'> {
  const day =
    date ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
  const from = new Date(Date.parse(`${day}T00:00:00+04:00`));
  return {
    date: day,
    from: from.toISOString(),
    to: new Date(from.getTime() + 86_400_000).toISOString(),
  };
}

/** A device card of a mock asset: today's timeline has a gap before the current status. */
export function mockDeviceCard(
  projectId: string,
  asset: ProjectAssetItem,
  date?: string,
): DeviceCard {
  const item = toEquipment(asset);
  const day = dubaiDay(date);
  const energy = mockEnergySummary(projectId).assets.find((a) => a.name === asset.name);
  const ts = asset.lastPacketAt;
  const from = Date.parse(day.from);
  const segments: Timeline['segments'] =
    asset.statusSourceValue === null
      ? []
      : [
          {
            sourceValue: 'stopped',
            display: 'off',
            startedAt: new Date(from - 3_600_000).toISOString(),
            endedAt: new Date(from + 2 * 3_600_000).toISOString(),
          },
          {
            sourceValue: asset.statusSourceValue,
            display: asset.statusDisplay,
            startedAt: new Date(from + 3 * 3_600_000).toISOString(),
            endedAt: null,
          },
        ];
  return {
    id: item.id,
    externalId: item.externalId,
    name: item.name,
    projectId,
    assetType: item.assetType,
    assetTypeName: item.assetTypeName,
    category: item.category,
    categoryName: item.categoryName,
    siteName: null,
    lifecycleStatus: item.lifecycleStatus,
    createdAt: item.createdAt,
    nameplate: item.nameplate,
    status: {
      sourceValue: asset.statusSourceValue,
      display: asset.statusDisplay,
      since: asset.statusSince,
      observedAt: asset.statusSince,
      details: asset.statusSourceValue === null ? null : { mode: 'auto' },
      detailsTruncated: false,
    },
    latest: {
      ts,
      receivedAt: ts,
      valuesTs: ts,
      stale: asset.stale,
      offline: asset.offline,
      values:
        ts === null
          ? []
          : [
              ...(energy?.values ?? []).map((v) => ({
                ...v,
                category: 'energy',
                dataType: 'number',
                ts,
              })),
              {
                key: 'fault_low_oil',
                displayName: 'Low oil pressure',
                unit: null,
                category: 'fault_flags',
                dataType: 'boolean',
                value: false,
                ts,
              },
              {
                key: 'raw_key_7',
                displayName: null,
                unit: null,
                category: null,
                dataType: null,
                value: 0,
                ts,
              },
            ],
    },
    location:
      asset.latitude === null || asset.longitude === null || asset.locationAt === null
        ? null
        : {
            latitude: asset.latitude,
            longitude: asset.longitude,
            altitudeM: null,
            headingDeg: null,
            observedAt: asset.locationAt,
          },
    timeline: { origin: 'observed', timezone: 'Asia/Dubai', ...day, segments },
    thresholds: { staleAfterSeconds: 300, offlineAfterSeconds: 86_400 },
  };
}

/** A mock asset of any sample project, by id, with its project. */
function findAsset(id: string) {
  for (const project of SAMPLE_PROJECTS) {
    const asset = mockAssets(project.id).find((a) => a.id === id);
    if (asset) return { projectId: project.id, asset };
  }
  return undefined;
}

/**
 * GET /v1/assets/{id}: the card of a mock asset, 404 for any other id. `canSeeHistory` stands in for
 * `telemetry.history`: without it a `date` other than today is 403, as the API does (Q68).
 */
export const deviceCardHandler = (canSeeHistory: () => boolean = () => true) =>
  http.get('*/v1/assets/:assetId', ({ params, request }) => {
    const found = findAsset(String(params['assetId']));
    if (!found) return problem(404, 'Not found');
    const date = new URL(request.url).searchParams.get('date') ?? undefined;
    if (date && date !== dubaiDay().date && !canSeeHistory()) return problem(403, 'Forbidden');
    return HttpResponse.json(mockDeviceCard(found.projectId, found.asset, date));
  });

export const equipmentHandlers = () => [equipmentHandler(), deviceCardHandler()];
