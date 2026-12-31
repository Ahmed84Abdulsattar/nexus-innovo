import { createRequire } from 'node:module';
import path from 'node:path';
import * as WebIFC from 'web-ifc';

/**
 * Reads the floor list of an IFC file with web-ifc: every `IfcBuildingStorey`, with its name and its elevation
 * as the file reports them, and how many elements the file puts on it. Nothing is guessed: a storey without a name
 * or an elevation keeps `null`.
 *
 * Both viewers of the bench get their floor list from this one answer, so the two routes cut at the same heights.
 */

export interface StoreyInfo {
  /** The line number of the storey in the IFC file. */
  expressId: number;
  globalId: string | null;
  name: string | null;
  /** `IfcBuildingStorey.Elevation` in metres (the attribute times the file's length unit). `null` when not given. */
  elevationM: number | null;
  /**
   * The height of the storey's own placement in metres, with the placements of the building and the site applied.
   * This is where the storey really is in the model's coordinates, also when `Elevation` is missing or relative.
   */
  placementZM: number | null;
  /** Elements the file contains in this storey, directly or in one of its spaces. */
  elementCount: number;
}

export interface ModelIndex {
  schema: string;
  /** Metres per length unit of the file (0.001 for millimetres). */
  lengthUnitM: number;
  /** Lowest first, by placement height, then by elevation. */
  storeys: StoreyInfo[];
  /** Elements contained in something that is not a storey or a storey's space (the site, the building). */
  elementsOutsideStoreys: number;
}

const SI_PREFIX: Readonly<Record<string, number>> = {
  EXA: 1e18,
  PETA: 1e15,
  TERA: 1e12,
  GIGA: 1e9,
  MEGA: 1e6,
  KILO: 1e3,
  HECTO: 1e2,
  DECA: 1e1,
  DECI: 1e-1,
  CENTI: 1e-2,
  MILLI: 1e-3,
  MICRO: 1e-6,
  NANO: 1e-9,
};

type Line = Record<string, unknown> | null | undefined;

/** web-ifc wraps values as `{ type, value }`. This takes the value out; anything else is returned as it is. */
function plain(wrapped: unknown): unknown {
  if (wrapped !== null && typeof wrapped === 'object' && 'value' in wrapped) {
    return (wrapped as { value: unknown }).value;
  }
  return wrapped ?? null;
}

function text(wrapped: unknown): string | null {
  const value = plain(wrapped);
  return typeof value === 'string' && value !== '' ? value : null;
}

function numberOrNull(wrapped: unknown): number | null {
  const value = plain(wrapped);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The folder of web-ifc's `.wasm` files, with a trailing separator, as web-ifc and the importer want it. */
export function webIfcWasmDir(): string {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve('web-ifc')) + path.sep;
}

export async function readModelIndex(ifcBytes: Uint8Array): Promise<ModelIndex> {
  const api = new WebIFC.IfcAPI();
  api.SetWasmPath(webIfcWasmDir(), true);
  await api.Init();
  // The file's own coordinates are kept: the heights below are compared with the model, not with a moved copy.
  const model = api.OpenModel(ifcBytes, { COORDINATE_TO_ORIGIN: false });
  if (model < 0) throw new Error('web-ifc could not open the file. Is it an IFC (STEP) file?');
  try {
    const line = (id: unknown): Line => {
      const expressId = plain(id);
      if (typeof expressId !== 'number') return null;
      try {
        return api.GetLine(model, expressId) as Line;
      } catch {
        return null;
      }
    };
    const idsOf = (type: number): number[] => {
      const vector = api.GetLineIDsWithType(model, type);
      const ids: number[] = [];
      for (let i = 0; i < vector.size(); i++) ids.push(vector.get(i));
      return ids;
    };

    const lengthUnitM = readLengthUnit(idsOf(WebIFC.IFCUNITASSIGNMENT), line);

    const storeys = new Map<number, StoreyInfo>();
    for (const expressId of idsOf(WebIFC.IFCBUILDINGSTOREY)) {
      const storey = line(expressId);
      if (!storey) continue;
      const elevation = numberOrNull(storey['Elevation']);
      let placementZM: number | null = null;
      const placement = plain(storey['ObjectPlacement']);
      if (typeof placement === 'number') {
        try {
          // A 4x4 matrix, column by column, in the file's units. Element 14 is the height (IFC is Z-up).
          const z = api.GetWorldTransformMatrix(model, placement)[14];
          if (typeof z === 'number' && Number.isFinite(z)) placementZM = round(z * lengthUnitM);
        } catch {
          placementZM = null;
        }
      }
      storeys.set(expressId, {
        expressId,
        globalId: text(storey['GlobalId']),
        name: text(storey['Name']) ?? text(storey['LongName']),
        elevationM: elevation === null ? null : round(elevation * lengthUnitM),
        placementZM,
        elementCount: 0,
      });
    }

    // A space belongs to the storey that aggregates it, so its elements count for that storey.
    const storeyOfSpace = new Map<number, number>();
    for (const id of idsOf(WebIFC.IFCRELAGGREGATES)) {
      const rel = line(id);
      const parent = plain(rel?.['RelatingObject']);
      if (typeof parent !== 'number' || !storeys.has(parent)) continue;
      for (const child of asArray(rel?.['RelatedObjects'])) {
        const childId = plain(child);
        if (typeof childId === 'number') storeyOfSpace.set(childId, parent);
      }
    }

    let elementsOutsideStoreys = 0;
    for (const id of idsOf(WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE)) {
      const rel = line(id);
      const container = plain(rel?.['RelatingStructure']);
      const count = asArray(rel?.['RelatedElements']).length;
      const storeyId =
        typeof container === 'number'
          ? storeys.has(container)
            ? container
            : storeyOfSpace.get(container)
          : undefined;
      const storey = storeyId === undefined ? undefined : storeys.get(storeyId);
      if (storey) storey.elementCount += count;
      else elementsOutsideStoreys += count;
    }

    return {
      schema: api.GetModelSchema(model) ?? 'unknown',
      lengthUnitM,
      storeys: [...storeys.values()].sort(byHeight),
      elementsOutsideStoreys,
    };
  } finally {
    api.CloseModel(model);
  }
}

function byHeight(a: StoreyInfo, b: StoreyInfo): number {
  const heightOf = (s: StoreyInfo) => s.placementZM ?? s.elevationM ?? 0;
  return heightOf(a) - heightOf(b) || a.expressId - b.expressId;
}

function round(metres: number): number {
  return Math.round(metres * 1000) / 1000;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Metres per length unit, from the project's unit assignment: an SI unit with its prefix, or a conversion-based
 * unit (feet, inches) through its conversion factor. A file that names no length unit is read as metres, which is
 * what the IFC schema's SI default means.
 */
function readLengthUnit(assignments: number[], line: (id: unknown) => Line): number {
  for (const assignmentId of assignments) {
    for (const unitRef of asArray(line(assignmentId)?.['Units'])) {
      const unit = line(unitRef);
      if (!unit || plain(unit['UnitType']) !== 'LENGTHUNIT') continue;
      const si = siScale(unit);
      if (si !== null) return si;
      const factor = line(unit['ConversionFactor']);
      const value = numberOrNull(factor?.['ValueComponent']);
      const base = siScale(line(factor?.['UnitComponent']));
      if (value !== null && base !== null) return value * base;
    }
  }
  return 1;
}

/** The scale of an `IfcSIUnit` line (it has a `Name` such as METRE and maybe a `Prefix`); `null` for other lines. */
function siScale(unit: Line): number | null {
  if (!unit || plain(unit['Name']) !== 'METRE') return null;
  const prefix = plain(unit['Prefix']);
  if (prefix === null) return 1;
  return typeof prefix === 'string' ? (SI_PREFIX[prefix] ?? null) : null;
}

/** One storey whose two heights in the file do not agree. */
export interface StoreyHeightMismatch {
  expressId: number;
  name: string | null;
  elevationM: number;
  placementZM: number;
  /** `placementZM − elevationM`, in metres. */
  differenceM: number;
}

/** Heights that differ by less than this are the same height (rounding in the file). */
export const STOREY_HEIGHT_TOLERANCE_M = 0.01;

/**
 * THE PLACEMENT AGAINST THE ELEVATION. A storey says where it is twice: in its `Elevation` attribute and in its
 * own placement. Both are turned into metres with the file's length unit, so in a sound file they agree. They
 * differ when a file was written with one of them in another unit (millimetres in one, metres in the other), or
 * when the authoring tool keeps `Elevation` relative to a datum of its own.
 *
 * The floor cut uses the placement, because that is where the geometry is. This check does not change a number
 * and does not pick a winner: it lists the storeys that disagree, so a person looks before the cut is trusted.
 * A storey with only one of the two heights cannot disagree and is not listed.
 */
export function storeyHeightMismatches(
  index: Pick<ModelIndex, 'storeys'>,
  toleranceM: number = STOREY_HEIGHT_TOLERANCE_M,
): StoreyHeightMismatch[] {
  const found: StoreyHeightMismatch[] = [];
  for (const storey of index.storeys) {
    const { elevationM, placementZM } = storey;
    if (elevationM === null || placementZM === null) continue;
    const differenceM = Math.round((placementZM - elevationM) * 1e6) / 1e6;
    if (Math.abs(differenceM) > toleranceM) {
      found.push({
        expressId: storey.expressId,
        name: storey.name,
        elevationM,
        placementZM,
        differenceM,
      });
    }
  }
  return found;
}
