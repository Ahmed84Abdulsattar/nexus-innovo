import type { PageLevel, SpikeLevel, Verdict } from './types.js';

/**
 * THE PAGE'S LOGIC THAT NEEDS NO VIEWER (P2-41a-PREP), pure and unit-tested: matching our level list to the viewer's
 * floors (floor isolation, S7, Q503, Q507), the viewer's own token refresh margin, the host list for the content
 * security policy (Q438), and how the verdicts of the measure and of the page are put together.
 */

/** One floor as `Autodesk.AEC.LevelsExtension` gives it (`floorSelector.floorData`), as far as the page reads it. */
export interface ViewerFloor {
  name?: string;
  guid?: string;
  zMin?: number;
  zMax?: number;
}

/** Within this many metres a level stands where its elevation says (S7): 5 cm, well under a slab. */
export const LEVEL_ZERO_TOLERANCE_M = 0.05;

/**
 * Matches each level of our list (from `AECModelData.json`, as Nexus stores it) to a floor of the viewer: BY GUID
 * first, as the frontend will (`Level.modelLevelGuid`, Q507); by name only to say that the guid did not match. With
 * `zMin`, the global offset and the unit, how far each floor is from its elevation, in the model's unit and in metres.
 */
export function matchLevels(
  ours: readonly SpikeLevel[],
  floors: readonly ViewerFloor[],
  globalOffsetZ: number,
  metresPerUnit: number | undefined,
): PageLevel[] {
  return ours.map((level) => {
    const byGuid = level.guid ? floors.find((floor) => floor.guid === level.guid) : undefined;
    const byName = byGuid ? undefined : floors.find((floor) => floor.name === level.name);
    const floor = byGuid ?? byName;
    const row: PageLevel = {
      name: level.name,
      ...(level.guid !== undefined ? { guid: level.guid } : {}),
      matchedBy: byGuid ? 'guid' : byName ? 'name' : 'none',
    };
    if (!floor) return row;
    if (floor.name !== undefined) row.floorName = floor.name;
    if (typeof floor.zMin === 'number' && Number.isFinite(floor.zMin)) {
      row.zMin = floor.zMin;
      if (typeof level.elevation === 'number') {
        row.deltaModelUnits = floor.zMin + globalOffsetZ - level.elevation;
        if (metresPerUnit !== undefined) row.deltaM = row.deltaModelUnits * metresPerUnit;
      }
    }
    return row;
  });
}

/**
 * S7 FROM THE PAGE: do the levels and the model's box count from one zero? The viewer draws the geometry in the
 * box's frame less the global offset, so a floor whose `zMin + offset` is its `AECModelData.json` elevation stands in
 * the box's frame. PASS only when every level matched by guid is within the tolerance AND a person saw at least one
 * floor isolate at the right height (otherwise the extension may only be repeating the elevation). A constant shift
 * is a FAIL with the shift: the levels count from another zero (a base point).
 */
export function levelZeroVerdict(rows: readonly PageLevel[]): {
  verdict: Verdict;
  evidence: string[];
  shiftM: number | null;
} {
  const measured = rows.filter((row) => row.matchedBy === 'guid' && row.deltaM !== undefined);
  if (measured.length === 0) {
    return {
      verdict: 'UNKNOWN',
      evidence: ['No level was matched by guid with an elevation and a floor height.'],
      shiftM: null,
    };
  }
  const deltas = measured.map((row) => row.deltaM as number);
  const within = deltas.every((d) => Math.abs(d) <= LEVEL_ZERO_TOLERANCE_M);
  const lookedRight = rows.some((row) => row.isolationLooksRight === true);
  const lookedWrong = rows.some((row) => row.isolationLooksRight === false);
  const spread = Math.max(...deltas) - Math.min(...deltas);
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  const evidence = [
    `${measured.length} level(s) matched by guid; zMin + offset − elevation: ${deltas
      .map((d) => `${d.toFixed(3)} m`)
      .join(', ')}.`,
  ];
  if (lookedWrong) {
    evidence.push('A person saw a floor isolate at the wrong height.');
    return { verdict: 'FAIL', evidence, shiftM: within ? null : mean };
  }
  if (within && lookedRight) {
    evidence.push('Every matched level is within 5 cm, and a person saw a floor isolate right.');
    return { verdict: 'PASS', evidence, shiftM: 0 };
  }
  if (within) {
    evidence.push('Every matched level is within 5 cm, but no person has judged an isolation yet.');
    return { verdict: 'UNKNOWN', evidence, shiftM: 0 };
  }
  if (spread <= LEVEL_ZERO_TOLERANCE_M) {
    evidence.push(
      `Every level is shifted by the same ${mean.toFixed(3)} m: another zero (a base point?).`,
    );
    return { verdict: 'FAIL', evidence, shiftM: mean };
  }
  evidence.push(
    'The levels are off by different amounts: the unit of the elevations may differ (Q503).',
  );
  return { verdict: 'FAIL', evidence, shiftM: null };
}

/**
 * Q503 FROM THE PAGE: the factor between the floors' heights (in the model's unit) and the elevations, when it is
 * the same for every level with a non-zero elevation: 1 when the elevations are in the model's unit.
 */
export function elevationFactor(
  rows: readonly PageLevel[],
  ours: readonly SpikeLevel[],
  globalOffsetZ: number,
): number | null {
  const ratios: number[] = [];
  for (const row of rows) {
    const level = ours.find((one) => one.guid !== undefined && one.guid === row.guid);
    if (!level || typeof level.elevation !== 'number' || Math.abs(level.elevation) < 1e-6) continue;
    if (row.zMin === undefined) continue;
    ratios.push((row.zMin + globalOffsetZ) / level.elevation);
  }
  if (ratios.length === 0) return null;
  const first = ratios[0] as number;
  return ratios.every((ratio) => Math.abs(ratio - first) <= 0.01 * Math.abs(first)) ? first : null;
}

/**
 * THE VIEWER'S OWN REFRESH MARGIN (the P2-40 list): how long before the end of the life it was given the viewer asked
 * for a token again. The page hands the viewer a SHORTER life than the token has (`?tokenSeconds=`), so the second
 * call comes within minutes. Null with fewer than two calls.
 */
export function refreshMargin(
  calls: readonly { atMs: number; expiresInS: number }[],
): number | null {
  if (calls.length < 2) return null;
  const [first, second] = calls as [
    { atMs: number; expiresInS: number },
    { atMs: number; expiresInS: number },
  ];
  const elapsedS = (second.atMs - first.atMs) / 1000;
  return Math.round((first.expiresInS - elapsedS) * 10) / 10;
}

/** The host of an address, or a word for what is not one (`blob`, `data`, `inline`, `eval`). */
export function originOf(address: string): string {
  const lower = address.trim().toLowerCase();
  if (lower === '' || lower === 'inline' || lower === 'eval' || lower === 'wasm-eval')
    return lower || 'inline';
  if (lower.startsWith('blob:')) return 'blob';
  if (lower.startsWith('data:')) return 'data';
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}`;
  } catch {
    return lower;
  }
}

/** One content security policy report, as Chromium sends it (`report-uri`: `{"csp-report": {...}}`). */
export interface CspReport {
  'csp-report'?: {
    'effective-directive'?: string;
    'violated-directive'?: string;
    'blocked-uri'?: string;
  };
}

/** Adds reports to a directive -> origins map. A report that is not one is skipped. */
export function addCspReports(into: Record<string, string[]>, reports: readonly unknown[]): number {
  let added = 0;
  for (const raw of reports) {
    const body = (raw as CspReport | null)?.['csp-report'];
    if (!body) continue;
    const directive = (body['effective-directive'] ?? body['violated-directive'] ?? '')
      .split(' ')[0]
      ?.trim();
    const blocked = body['blocked-uri'];
    if (!directive || typeof blocked !== 'string') continue;
    const origin = originOf(blocked);
    const list = (into[directive] ??= []);
    if (!list.includes(origin)) {
      list.push(origin);
      list.sort();
    }
    added += 1;
  }
  return added;
}

/**
 * The path class of an Autodesk request, for the count of one opening: the host and the first segments of the path,
 * with ids, URNs and files left out (nothing of a token or a signature is kept).
 */
export function pathClass(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'not an address';
  }
  const parts = url.pathname.split('/').filter(Boolean);
  const kept: string[] = [];
  for (const part of parts) {
    // An id, a urn (base64: long, with capitals), a hash or a file name ends the class.
    if (
      part.length > 24 ||
      /[.:%=]/.test(part) ||
      /\d{3,}/.test(part) ||
      (part.length >= 16 && /[A-Z]/.test(part))
    ) {
      break;
    }
    kept.push(part);
    if (kept.length === 4) break;
  }
  return `${url.host}/${kept.join('/')}`;
}

/**
 * A request that Autodesk meters, by what is known today: calls to its API host other than the token and the
 * viewer's own files. The CDN of the derivatives is counted apart. Kept data-driven: the report lists every class.
 */
export function isMetered(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.hostname !== 'developer.api.autodesk.com') return false;
  if (url.pathname.startsWith('/authentication/')) return false;
  if (url.pathname.startsWith('/modelderivative/v2/viewers/')) return false;
  return true;
}

/**
 * HOW TWO VERDICTS ARE PUT TOGETHER (the measure and the page): a FAIL of either is a FAIL, a PASS of either with no
 * FAIL is a PASS, and UNKNOWN otherwise.
 */
export function combine(...verdicts: (Verdict | undefined)[]): Verdict {
  if (verdicts.includes('FAIL')) return 'FAIL';
  if (verdicts.includes('PASS')) return 'PASS';
  if (verdicts.includes('MEASURED')) return 'MEASURED';
  return 'UNKNOWN';
}
