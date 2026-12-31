import {
  DISTANCE_UNIT_METRES,
  UNSET_POSITIONS_LL84,
  metresPerUnit,
} from '../../../../packages/connectors/autodesk-forma/src/shape-transform.js';
import { SHAPE_READER_SWITCH } from './report.js';
import type { Finding, LonLat, SpikeMeasure, Verdict } from './shared/types.js';

/**
 * THE VERDICTS OF `spike:measure` (P2-41a-PREP), pure: from what was read, one finding per item of the spike. The S
 * items are the assumptions of `packages/connectors/autodesk-forma/src/shape-transform.ts` (S1 to S10); the others
 * are the open questions the same reads answer. A measure alone never says PASS for S1, S2, S3, S6, S7 or S10:
 * those need the viewer and a person (the spike page), and `spike:report` puts both together.
 */

export type MeasureFacts = Omit<SpikeMeasure, 'findings' | 'suggestions' | 'person'>;

/**
 * The placement refusals that mean "this model has no location": what S6 must give on an unset model. The same three
 * readings as the S6 header of shape-transform.ts: no `positionLL84` (`no_position`), no matrix and no `refPointLMV`
 * (`no_ref_point`), or a position in `UNSET_POSITIONS_LL84` (`unset_location`).
 */
export const UNSET_REFUSALS: readonly string[] = ['unset_location', 'no_position', 'no_ref_point'];

export interface PersonStatements {
  /** The person states that the model's Revit location was never set (Revit's `<Default>`). */
  locationUnset?: boolean;
  /** `[lon, lat]` pairs read from Revit's own Location dialog (its city list, the `<Default>`), for S6. */
  revitDefaults?: LonLat[];
}

const fmt = (n: number, digits = 3): string => (Number.isFinite(n) ? n.toFixed(digits) : String(n));
const list = (values: readonly number[] | undefined, digits = 4): string =>
  values === undefined ? '—' : `[${values.map((v) => fmt(v, digits)).join(', ')}]`;

const finding = (
  id: string,
  title: string,
  verdict: Verdict,
  evidence: string[],
  suggest?: string[],
): Finding => ({
  id,
  title,
  verdict,
  evidence,
  ...(suggest && suggest.length > 0 ? { suggest } : {}),
});

/** The plan angle of a 3 by 4 matrix (by columns), in degrees, CLOCKWISE seen from above, as S3 reads an angle. */
export function matrixPlanAngleDeg(m: readonly number[]): number | undefined {
  const [m0, m1] = m;
  if (m0 === undefined || m1 === undefined) return undefined;
  return (Math.atan2(-m1, m0) * 180) / Math.PI;
}

/** The difference of two angles, in degrees, from -180 to 180. */
export const angleDelta = (a: number, b: number): number => ((((a - b) % 360) + 540) % 360) - 180;

/** The UAE, roughly, for a hint only: a position there reads as `[lon, lat]`. */
const inUae = ([lon, lat]: readonly number[]): boolean =>
  lon !== undefined && lat !== undefined && lon >= 51 && lon <= 57 && lat >= 22 && lat <= 27;

export function measureFindings(facts: MeasureFacts, person: PersonStatements = {}): Finding[] {
  const out: Finding[] = [];
  const { manifest, levelData, svf, placement, shapeRead, rooms, ties, sheets } = facts;
  const unitM = metresPerUnit(svf.distanceUnit);
  const converted = manifest.exists && manifest.state === 'success';

  // --- The reads themselves ------------------------------------------------------------------------------------
  out.push(
    finding(
      'Q432',
      'AECModelData.json is readable for this URN, with the token of the reads',
      levelData.found
        ? 'PASS'
        : converted && levelData.reason === 'no_level_data'
          ? 'FAIL'
          : 'UNKNOWN',
      [
        `Manifest: ${manifest.exists ? `status ${manifest.state ?? '—'}, outputs ${manifest.outputTypes.join(', ') || '—'}` : 'none (HTTP 404)'}.`,
        levelData.found
          ? `Read: ${levelData.levels.length} level(s), ${levelData.viewports} viewport(s), keys ${levelData.keys.join(', ') || '—'}.`
          : `Not read: ${levelData.reason ?? 'unknown'}.`,
        `Token: ${facts.grant}.`,
      ],
    ),
  );
  out.push(
    finding(
      'Q502',
      'The level data node of the manifest has the role Autodesk.AEC.ModelData',
      manifest.levelDataNode === undefined
        ? 'UNKNOWN'
        : manifest.levelDataNode.role === 'Autodesk.AEC.ModelData'
          ? 'PASS'
          : 'FAIL',
      [
        manifest.levelDataNode
          ? `Role ${manifest.levelDataNode.role ?? '—'}, mime ${manifest.levelDataNode.mime ?? '—'}.`
          : 'The manifest lists no AECModelData.json node.',
      ],
      manifest.levelDataNode && manifest.levelDataNode.role !== 'Autodesk.AEC.ModelData'
        ? [
            'mapping.ts LEVEL_DATA_ROLE: the role Autodesk reports (the file name still finds the node).',
          ]
        : undefined,
    ),
  );
  out.push(
    finding(
      'Q505',
      'The model has an SVF conversion whose .svf pack holds metadata.json (the box without a job)',
      svf.found
        ? 'PASS'
        : svf.reason === 'svf2_not_downloadable' || svf.reason === 'no_graphics_pack'
          ? 'FAIL'
          : 'UNKNOWN',
      [
        svf.found
          ? `metadata.json keys: ${svf.metadataKeys.join(', ') || '—'}.`
          : `Not read: ${svf.reason ?? 'unknown'}.`,
        `Outputs of the manifest: ${manifest.outputTypes.join(', ') || '—'}.`,
      ],
      svf.reason === 'svf2_not_downloadable'
        ? [
            'The shape reader needs an SVF output: ask that the bucket uploads are translated to SVF too (or both), Q431.',
          ]
        : undefined,
    ),
  );

  // --- S1 to S10 ------------------------------------------------------------------------------------------------
  const pos = svf.positionLL84;
  out.push(
    finding('S1', 'positionLL84 is [longitude, latitude, height]', 'UNKNOWN', [
      `positionLL84: ${list(pos, 7)}.`,
      pos && inUae(pos)
        ? 'Read as [lon, lat] it falls in the UAE (a hint, not a proof).'
        : 'No UAE hint.',
      'Confirmed only by S10(a) on the spike page.',
    ]),
  );
  const matrix = Array.isArray(svf.refPointTransform) ? svf.refPointTransform : undefined;
  out.push(
    finding(
      'S2',
      'refPointTransform alone takes a model point to east and north of positionLL84',
      placement.why === 'transform_unreadable' || svf.refPointTransform === 'unreadable'
        ? 'FAIL'
        : 'UNKNOWN',
      [
        `refPointTransform: ${svf.refPointTransform === 'unreadable' ? 'there and unreadable' : list(matrix, 6)}.`,
        `refPointLMV: ${list(svf.refPointLMV)}.`,
        `placeAutodeskBox: ${placement.placed ? 'placed' : `not placed (${placement.why ?? '—'})`}.`,
        'Confirmed only by S10(a): the corners against the viewer.',
      ],
    ),
  );
  const angle = svf.angleToTrueNorth;
  const matrixAngle = matrix ? matrixPlanAngleDeg(matrix) : undefined;
  out.push(
    finding(
      'S3',
      'angleToTrueNorth is in degrees and positive turns the model clockwise',
      'UNKNOWN',
      [
        `angleToTrueNorth: ${angle === undefined ? '—' : fmt(angle, 4)}.`,
        matrixAngle === undefined
          ? 'No matrix to compare with.'
          : `The matrix turns the plan ${fmt(matrixAngle, 4)}° clockwise${
              angle === undefined
                ? '.'
                : `: ${Math.abs(angleDelta(matrixAngle, angle)) < 0.01 ? 'the same as the angle (sign and unit agree)' : Math.abs(angleDelta(matrixAngle, -angle)) < 0.01 ? 'the angle with the OTHER sign (ANGLE_TO_TRUE_NORTH_SIGN = -1?)' : 'not the angle'}.`
            }`,
        'Confirmed only by S10(a) on a model with a non-zero angle and no matrix.',
      ],
      matrixAngle !== undefined &&
        angle !== undefined &&
        Math.abs(angle) > 0.01 &&
        Math.abs(angleDelta(matrixAngle, -angle)) < 0.01
        ? [
            'shape-transform.ts ANGLE_TO_TRUE_NORTH_SIGN = -1, if S10(a) agrees on a model without a matrix.',
          ]
        : undefined,
    ),
  );
  out.push(
    finding(
      'S4',
      'distance unit is a spelling of DISTANCE_UNIT_METRES',
      svf.distanceUnit === undefined ? 'UNKNOWN' : unitM !== undefined ? 'PASS' : 'FAIL',
      [
        `distance unit: ${svf.distanceUnit ?? '—'}${unitM !== undefined ? ` (${unitM} m)` : ''}.`,
        `Known spellings: ${Object.keys(DISTANCE_UNIT_METRES).join(', ')}.`,
      ],
      svf.distanceUnit !== undefined && unitM === undefined
        ? [
            `DISTANCE_UNIT_METRES: add '${svf.distanceUnit.trim().toLowerCase()}' with its metres, if the unit is known.`,
          ]
        : undefined,
    ),
  );
  const up = svf.worldUpVector;
  const zUp = up === undefined || (Array.isArray(up) && up[0] === 0 && up[1] === 0 && up[2] === 1);
  out.push(
    finding(
      'S5',
      'The up axis is model Z (no world up vector, or [0, 0, 1])',
      svf.found ? (zUp ? 'PASS' : 'FAIL') : 'UNKNOWN',
      [
        `world up vector: ${up === undefined ? 'absent' : up === 'unreadable' ? 'there and unreadable' : list(up, 3)}.`,
      ],
    ),
  );
  const unset = pos
    ? UNSET_POSITIONS_LL84.some(
        ([lon, lat]) => Math.abs(lon - pos[0]) < 1e-6 && Math.abs(lat - pos[1]) < 1e-6,
      )
    : false;
  // PASS only on a model the person states is unset AND that the connector's own placement refuses as unset. The
  // coordinates given with --revit-default stay suggestions: they count once they are in UNSET_POSITIONS_LL84 and
  // a model is measured again.
  const refusedAsUnset = placement.why !== undefined && UNSET_REFUSALS.includes(placement.why);
  out.push(
    finding(
      'S6',
      "A model at Revit's default location is recognised as unset",
      !person.locationUnset
        ? 'UNKNOWN'
        : refusedAsUnset
          ? 'PASS'
          : pos && !unset
            ? 'FAIL'
            : 'UNKNOWN',
      [
        `placeAutodeskBox: ${placement.placed ? 'placed' : `not placed (${placement.why ?? '—'})`}.`,
        `positionLL84: ${list(pos, 7)}${unset ? ' (an unset signature already)' : ''}.`,
        person.locationUnset
          ? "The person states that this model's location was never set."
          : "Nobody stated whether this model's location was set.",
        `Revit's own coordinates given: ${person.revitDefaults?.length ?? 0}.`,
        "S6 needs the coordinates of Revit's <Default> and of its UAE cities from Revit's Location dialog (Q762).",
      ],
    ),
  );
  const minZ = svf.boundingBox?.min[2];
  const elevations = levelData.levels.flatMap((l) =>
    typeof l.elevation === 'number' ? [l.elevation] : [],
  );
  out.push(
    finding('S7', 'The box heights and the level elevations count from one zero', 'UNKNOWN', [
      `Box z: ${svf.boundingBox ? `${fmt(svf.boundingBox.min[2])} to ${fmt(svf.boundingBox.max[2])} ${svf.distanceUnit ?? ''}` : '—'}.`,
      `Elevations (unit not stated, Q503): ${elevations.length > 0 ? `${fmt(Math.min(...elevations))} to ${fmt(Math.max(...elevations))}` : '—'}.`,
      minZ !== undefined && elevations.length > 0
        ? `Box bottom less the lowest elevation: ${fmt(minZ - Math.min(...elevations))} (same unit assumed; a hint only).`
        : 'Nothing to compare.',
      "Confirmed on the spike page: each floor's zMin + globalOffset.z against its elevation, and a person's look.",
    ]),
  );
  const box = svf.boundingBox;
  const sizeM =
    box && unitM !== undefined
      ? [0, 1, 2].map((i) => ((box.max[i] as number) - (box.min[i] as number)) * unitM)
      : undefined;
  const site = rooms.categories.filter((c) =>
    /topograph|toposolid|site|planting|parking|entourage/i.test(c.name),
  );
  const tooBig = sizeM !== undefined && Math.max(sizeM[0] as number, sizeM[1] as number) > 1_000;
  out.push(
    finding(
      'S8',
      "The 3D view's box holds the building, not the site, the topography or linked models",
      tooBig ? 'FAIL' : 'UNKNOWN',
      [
        `Box size: ${sizeM ? sizeM.map((v) => `${fmt(v, 1)} m`).join(' × ') : '—'}.`,
        `Level span: ${elevations.length > 1 ? fmt(Math.max(...elevations) - Math.min(...elevations)) : '—'} (elevation unit).`,
        `Linked documents in AECModelData.json: ${levelData.linkedDocuments ?? '—'}.`,
        `Site-like categories in the object tree: ${site.map((c) => `${c.name} (${c.count})`).join(', ') || 'none'}.`,
        'A person confirms on the satellite check (S10(b)) that the outline is the building.',
      ],
    ),
  );
  const aec = levelData.refPointTransformation;
  const s9 =
    aec === undefined || matrix === undefined
      ? 'UNKNOWN'
      : aec.length === matrix.length &&
          aec.every(
            (v, i) => Math.abs(v - (matrix[i] as number)) <= 1e-6 * Math.max(1, Math.abs(v)),
          )
        ? 'PASS'
        : 'FAIL';
  out.push(
    finding(
      'S9',
      "AECModelData.json's refPointTransformation agrees with metadata.json's refPointTransform",
      s9,
      [
        `AECModelData.json: ${list(aec, 6)}.`,
        `metadata.json: ${list(matrix, 6)}.`,
        `locationParameters keys: ${levelData.locationParameterKeys.join(', ') || '—'}.`,
      ],
      s9 === 'FAIL'
        ? [
            'Q760: the two disagree; the reader keeps to metadata.json, and the difference goes to Q761.',
          ]
        : undefined,
    ),
  );
  out.push(
    finding(
      'S10',
      'placeAutodeskBox agrees with the viewer (a) and with the ground (b)',
      'UNKNOWN',
      [
        placement.placed && placement.ring
          ? `Our outline: ${placement.ring
              .slice(0, 4)
              .map(([lon, lat]) => `${fmt(lon, 7)}, ${fmt(lat, 7)}`)
              .join(' | ')}.`
          : `No outline (${placement.why ?? placement.outlineMissing ?? '—'}).`,
        'Run on the spike page: S10(a) corners within 1 m, S10(b) a person on the satellite basemap.',
      ],
    ),
  );

  // --- P2-40 and the rest ---------------------------------------------------------------------------------------
  const twoD = sheets.length;
  out.push(
    finding(
      'P2-40',
      'A 2D view is tied to its level by the model data (viewport, cut plane level)',
      ties.planTies > 0 ? 'PASS' : twoD > 0 && levelData.viewports > 0 ? 'FAIL' : 'UNKNOWN',
      [
        `2D viewables: ${twoD}; viewports: ${levelData.viewports} (${levelData.viewportsWithLevel} naming a level).`,
        `viewGuid = viewableID: ${ties.viewportViewMatches}; sheetGuid = viewableID: ${ties.viewportSheetMatches}; level guid known: ${ties.viewportsNamingAKnownLevel}.`,
        `2D viewables named by no viewport: ${ties.twoDWithoutViewport}. Plan ties: ${ties.planTies}.`,
      ],
    ),
  );
  out.push(
    finding(
      'Q501',
      'A 2D viewable can be told a sheet or a view',
      twoD === 0 ? 'UNKNOWN' : sheets.every((s) => s.kind !== undefined) ? 'PASS' : 'UNKNOWN',
      [
        `With a kind from the viewports: ${sheets.filter((s) => s.kind !== undefined).length} of ${twoD}.`,
        `Keys seen on 2D nodes: ${manifest.keysOf2dNodes.join(', ') || '—'}.`,
      ],
    ),
  );
  out.push(
    finding(
      'Q506',
      'Rooms and their boundaries can be read without a job',
      !rooms.checked
        ? 'UNKNOWN'
        : rooms.roomLike.length === 0
          ? 'FAIL'
          : rooms.boundaryProperties.length > 0
            ? 'UNKNOWN'
            : 'FAIL',
      [
        rooms.checked
          ? `Room-like categories: ${rooms.roomLike.map((r) => `${r.name} (${r.count})`).join(', ') || 'none'}.`
          : `Not checked: ${rooms.reason ?? '—'}.`,
        `Properties that could hold a boundary: ${rooms.boundaryProperties.join(', ') || 'none'}.`,
        'Names and areas are not a boundary. The page records whether the viewer has room geometry.',
      ],
    ),
  );
  const perRead = Object.entries(facts.calls.perRead)
    .map(([name, v]) => `${name} ${v.requests} request(s) in ${v.ms} ms`)
    .join('; ');
  out.push(
    finding('Q527', 'The cost of reading one model version, in requests', 'MEASURED', [
      perRead || '—',
      `Rate limit headers: ${Object.keys(facts.calls.rateLimitHeaders).join(', ') || 'none seen'}.`,
      "The viewer's opening is counted on the spike page.",
    ]),
  );
  if (shapeRead) {
    out.push(
      finding(
        'Q764',
        "The connector's shape reader, end to end on this URN",
        shapeRead.found && shapeRead.outlineKind === 'bounding_box'
          ? 'PASS'
          : shapeRead.found
            ? 'FAIL'
            : 'UNKNOWN',
        [
          shapeRead.found
            ? shapeRead.outlineKind
              ? `Outline: ${shapeRead.outlineKind}, in ${shapeRead.ms} ms, ${shapeRead.attempts} request(s).`
              : `No outline: ${shapeRead.outlineMissing ?? '—'}, in ${shapeRead.ms} ms.`
            : `No answer yet: ${shapeRead.reason ?? '—'}.`,
          `${SHAPE_READER_SWITCH} stays false until S1 to S10 all PASS (spike:report says).`,
        ],
      ),
    );
  }
  for (const check of facts.tokenChecks) {
    out.push(
      finding(`ADR0025-7 ${check.choice}`, `Browser token ${check.choice}`, check.verdict, [
        `Scopes ${check.scopes.join(' ')}: this model ${check.thisModel ?? '—'}, another model ${check.otherModel ?? '—'}, source download ${check.sourceDownload ?? '—'}.`,
        check.note,
      ]),
    );
  }
  return out;
}

export function measureSuggestions(
  facts: MeasureFacts,
  person: PersonStatements = {},
): SpikeMeasure['suggestions'] {
  const unsetPositions: SpikeMeasure['suggestions']['unsetPositions'] = [];
  const pos = facts.svf.positionLL84;
  if (person.locationUnset && pos) {
    unsetPositions.push({
      lonLat: [Number(pos[0].toFixed(7)), Number(pos[1].toFixed(7))],
      why: 'positionLL84 of a model whose Revit location was never set (stated by the person who ran the spike)',
    });
  }
  for (const lonLat of person.revitDefaults ?? []) {
    unsetPositions.push({
      lonLat,
      why: "from Revit's own Location dialog (its <Default> or city list)",
    });
  }
  const notes: string[] = [];
  if (unsetPositions.length > 0) {
    notes.push(
      `UNSET_POSITIONS_LL84 in shape-transform.ts: add ${unsetPositions.map((u) => `[${u.lonLat[0]}, ${u.lonLat[1]}]`).join(', ')} (S6, Q762).`,
    );
  }
  if (!facts.svf.found && facts.svf.reason === 'svf2_not_downloadable') {
    notes.push('The model is SVF2 only: the shape reader cannot read its box (Q505).');
  }
  return { unsetPositions, notes };
}
