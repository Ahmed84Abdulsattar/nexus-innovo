import type { EquipmentItem, EquipmentSort, ProjectAssetItem } from '@nexus/shared';
import { http, HttpResponse } from 'msw';
import { mockAssets } from './projectLive';
import { SAMPLE_PROJECTS } from './sampleProjects';

/**
 * TEST DATA ONLY. The equipment table (S6-01) of the MSW mock, built on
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

export const equipmentHandlers = () => [equipmentHandler()];
