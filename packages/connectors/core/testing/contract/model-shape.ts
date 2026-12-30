import { cleanBuildingFootprint } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import type { SourceModelProjectRef } from '../../src/model-source-connector.js';
import type {
  ModelShapeReader,
  SourceModelBox,
  SourceModelOutline,
  SourceModelShapeRead,
} from '../../src/model-shape-reader.js';
import { PERSON_KEY_PATTERN, abortedSignal, deepKeys, extraKeys, isCount } from './checks.js';

/**
 * The contract every `ModelShapeReader` keeps (P2-48b, P2-48c; `07b` section 1.5): an outline in clean WGS 84 or
 * the reason there is none, never both; a box in metres whose zero is shared with the levels only when proven; a
 * "cannot answer yet" with a short fixed code; and no person carried.
 */

export const SHAPE_READ_FOUND_KEYS = [
  'found',
  'outline',
  'outlineMissing',
  'box',
  'attempts',
] as const satisfies readonly (keyof Extract<SourceModelShapeRead, { found: true }>)[];
export const SHAPE_READ_NOTHING_KEYS = [
  'found',
  'reason',
  'attempts',
] as const satisfies readonly (keyof Extract<SourceModelShapeRead, { found: false }>)[];
export const SHAPE_OUTLINE_KEYS = [
  'kind',
  'geometry',
] as const satisfies readonly (keyof SourceModelOutline)[];
export const SHAPE_BOX_KEYS = [
  'bottomM',
  'topM',
  'sharesLevelZero',
] as const satisfies readonly (keyof SourceModelBox)[];
const OUTLINE_KINDS: readonly string[] = ['outline', 'bounding_box'];
const OUTLINE_MISSING: readonly string[] = ['no_georeference', 'outline_not_readable'];
/** The reason of a `found: false`: the pattern the shape fill takes as it is (`bim-shape-fill.step.ts`). */
export const SHAPE_NOTHING_REASON_PATTERN = /^[a-z0-9_]{1,64}$/;
/** The bounds the shape fill holds a reader's own time limit to (`READ_TIMEOUT_MS_MIN`, `…_MAX`). */
export const SHAPE_READ_TIMEOUT_MS_BOUNDS = { min: 1_000, max: 600_000 } as const;

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** The rules one answer breaks, as text. Pure; never throws. */
export function shapeReadViolations(read: SourceModelShapeRead): string[] {
  const out: string[] = [];
  if (typeof read !== 'object' || read === null) return ['read: not an object'];
  if (read.attempts !== undefined && !isCount(read.attempts)) {
    out.push('read: attempts is not a count');
  }
  const people = [...deepKeys(read)].filter((key) => PERSON_KEY_PATTERN.test(key));
  if (people.length > 0) out.push(`read: carries a person (${people.join(', ')})`);

  if (read.found === false) {
    const extra = extraKeys(read, SHAPE_READ_NOTHING_KEYS);
    if (extra.length > 0) out.push(`read: unknown keys ${extra.join(', ')}`);
    if (typeof read.reason !== 'string' || !SHAPE_NOTHING_REASON_PATTERN.test(read.reason)) {
      out.push('read: reason is not a short fixed code');
    }
    return out;
  }
  if (read.found !== true) return [...out, 'read: found is not a boolean'];

  const extra = extraKeys(read, SHAPE_READ_FOUND_KEYS);
  if (extra.length > 0) out.push(`read: unknown keys ${extra.join(', ')}`);
  if (read.outline === null) {
    if (read.outlineMissing === undefined || !OUTLINE_MISSING.includes(read.outlineMissing)) {
      out.push('read: no outline and no reason of the contract');
    }
  } else if (typeof read.outline !== 'object' || read.outline === undefined) {
    out.push('read: outline is neither an outline nor null');
  } else {
    if (read.outlineMissing !== undefined) out.push('read: an outline and a reason both');
    const extraOutline = extraKeys(read.outline, SHAPE_OUTLINE_KEYS);
    if (extraOutline.length > 0) out.push(`outline: unknown keys ${extraOutline.join(', ')}`);
    if (!OUTLINE_KINDS.includes(read.outline.kind))
      out.push('outline: kind is not of the contract');
    const clean = cleanBuildingFootprint(read.outline.geometry);
    if (!clean.ok) out.push(`outline: geometry is refused (${clean.reason})`);
  }
  if (read.box !== undefined) {
    const box = read.box;
    const extraBox = extraKeys(box, SHAPE_BOX_KEYS);
    if (extraBox.length > 0) out.push(`box: unknown keys ${extraBox.join(', ')}`);
    if (!finite(box.bottomM) || !finite(box.topM)) out.push('box: a height is not a number');
    else if (box.bottomM > box.topM) out.push('box: the bottom is above the top');
    if (typeof box.sharesLevelZero !== 'boolean') out.push('box: sharesLevelZero is not a boolean');
  }
  return out;
}

export interface ShapeContractSubject {
  reader: ModelShapeReader;
  /** Versions the reader can answer for. At least one must give an outline: a run that places nothing proves nothing. */
  versions: { externalId: string; project: SourceModelProjectRef }[];
}

export function describeModelShapeReaderContract(
  name: string,
  make: () => ShapeContractSubject | Promise<ShapeContractSubject>,
): void {
  describe(`ModelShapeReader contract: ${name}`, () => {
    it('answers every version within the contract, and places at least one', async () => {
      const { reader, versions } = await make();
      expect(versions.length).toBeGreaterThan(0);
      let placed = 0;
      for (const version of versions) {
        const read = await reader.readShape(version);
        expect(shapeReadViolations(read), version.externalId).toEqual([]);
        if (read.found && read.outline !== null) placed += 1;
      }
      expect(placed).toBeGreaterThan(0);
    });

    // Repeatable reads only: that a read writes nothing is each source's own no-write test (review N4).
    it('gives the same answer when a version is read again', async () => {
      const { reader, versions } = await make();
      for (const version of versions) {
        expect(await reader.readShape(version), version.externalId).toEqual(
          await reader.readShape(version),
        );
      }
    });

    it('reads nothing when the signal is already aborted', async () => {
      const { reader, versions } = await make();
      // A throw before the promise and a rejected promise are both a refusal.
      const read = async (): Promise<SourceModelShapeRead> =>
        reader.readShape(versions[0]!, { signal: abortedSignal() });
      await expect(read()).rejects.toThrow();
    });

    it('states a read time limit only within the bounds of the shape fill', async () => {
      const { reader } = await make();
      if (reader.readTimeoutMs !== undefined) {
        expect(Number.isInteger(reader.readTimeoutMs)).toBe(true);
        expect(reader.readTimeoutMs).toBeGreaterThanOrEqual(SHAPE_READ_TIMEOUT_MS_BOUNDS.min);
        expect(reader.readTimeoutMs).toBeLessThanOrEqual(SHAPE_READ_TIMEOUT_MS_BOUNDS.max);
      }
    });
  });
}
