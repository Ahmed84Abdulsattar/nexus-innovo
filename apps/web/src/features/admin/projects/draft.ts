import type { AdminProject, AdminProjectCreate } from '@nexus/shared';

/** Every field the API takes, as the text of its control. `''` is "no value". */
export const DRAFT_FIELDS = [
  'name',
  'code',
  'state',
  'type',
  'districtId',
  'address',
  'latitude',
  'longitude',
  'clientName',
  'consultantName',
  'managerName',
  'timezone',
  'boundary',
] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number];
export type Draft = Record<DraftField, string>;
export type FieldErrors = Partial<Record<DraftField, string>>;
/** The body of both POST (with a name) and PATCH. */
export type ProjectFieldsBody = Partial<AdminProjectCreate>;

export const EMPTY_DRAFT: Draft = Object.fromEntries(
  DRAFT_FIELDS.map((field) => [field, '']),
) as Draft;

export function draftOf(project: AdminProject): Draft {
  const text = (field: DraftField): string => {
    const value = project[field];
    if (value === null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  };
  return Object.fromEntries(DRAFT_FIELDS.map((field) => [field, text(field)])) as Draft;
}

/** Six decimals, as the database keeps a coordinate. Only for "is it another value?"; what was typed is what is sent. */
const DECIMALS = 1e6;
/** The number in a coordinate field; null for an empty field, undefined for text that is not a number in range. */
export function coordinateOf(text: string, limit: 90 | 180): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^[+-]?\d{1,3}(\.\d+)?$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Math.abs(value) <= limit ? value : undefined;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isSame(field: DraftField, a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  if (field === 'latitude' || field === 'longitude') {
    const limit = field === 'latitude' ? 90 : 180;
    const [x, y] = [coordinateOf(a, limit), coordinateOf(b, limit)];
    return (
      typeof x === 'number' &&
      typeof y === 'number' &&
      Math.round(x * DECIMALS) === Math.round(y * DECIMALS)
    );
  }
  if (field === 'boundary') {
    const [x, y] = [parsedJson(a), parsedJson(b)];
    return x !== undefined && JSON.stringify(x) === JSON.stringify(y);
  }
  return false;
}

/** The fields whose value differs from the stored one. */
export const changedFields = (draft: Draft, stored: Draft): DraftField[] =>
  DRAFT_FIELDS.filter((field) => !isSame(field, draft[field], stored[field]));

/**
 * The body for the API: only the changed fields (latitude and longitude are one field to it, so both go), `null` for a
 * cleared one. Here only what cannot be sent at all is refused; every other rule is the API's, shown on its field.
 */
export function bodyOf(
  draft: Draft,
  stored: Draft,
): { body: ProjectFieldsBody; errors: FieldErrors } {
  const changed = new Set(changedFields(draft, stored));
  const body: Record<string, unknown> = {};
  const errors: FieldErrors = {};

  for (const field of changed) {
    if (field === 'latitude' || field === 'longitude' || field === 'boundary') continue;
    body[field] = draft[field].trim() || null;
  }
  if (draft.name.trim() === '') errors.name = 'Give the project a name.';
  if (changed.has('timezone') && draft.timezone.trim() === '') {
    errors.timezone = 'Give a time zone, for example Asia/Dubai.';
  }

  if (changed.has('latitude') || changed.has('longitude')) {
    const latitude = coordinateOf(draft.latitude, 90);
    const longitude = coordinateOf(draft.longitude, 180);
    if (latitude === undefined) {
      errors.latitude = 'Latitude is a number from -90 to 90, for example 25.2048.';
    }
    if (longitude === undefined) {
      errors.longitude = 'Longitude is a number from -180 to 180, for example 55.2708.';
    }
    if (latitude === null && typeof longitude === 'number') {
      errors.latitude = 'Give both latitude and longitude, or neither.';
    }
    if (longitude === null && typeof latitude === 'number') {
      errors.longitude = 'Give both latitude and longitude, or neither.';
    }
    body['latitude'] = latitude;
    body['longitude'] = longitude;
  }

  if (changed.has('boundary')) {
    const boundary = draft.boundary.trim() === '' ? null : parsedJson(draft.boundary);
    if (draft.boundary.trim() !== '' && (typeof boundary !== 'object' || boundary === null)) {
      errors.boundary =
        'This is not GeoJSON. Paste one object such as {"type":"Polygon","coordinates":[…]}.';
    }
    body['boundary'] = boundary;
  }
  return { body: body as ProjectFieldsBody, errors };
}
