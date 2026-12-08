import {
  isLocationKey,
  isLocationShown,
  LOCATION_KEY_SUBSTRINGS,
  LOCATION_KEY_TOKENS,
  type CategoryIdList,
} from './location-keys.js';

/**
 * Location privacy for DATOMS events (ADR 0015 section 7; Q55, Q71; message rule interim until Q87).
 *
 * A DATOMS rule can watch a position key, so an event's `rule_params[].param` may be `lat`, `long` or similar, and
 * its `value` and `threshold` are then positions; the event's message is then likely to name the position or a place.
 * The ONE implementation of the rule, used twice:
 *   1. by the worker before an event is stored (D21-03e), with the asset's category at ingest;
 *   2. by the API when it returns an event (D21-04a), with the asset's CURRENT category and the current settings, so an
 *      event stored while its category was shown is hidden once the category is withheld (rows are never deleted).
 *
 * Fail closed: the position of an event may be shown only when the event is linked to an asset whose category is
 * reviewed and not withheld (`isLocationShown`). A site event, an unresolved event (no asset), an asset of an unknown,
 * unreviewed or withheld category and a missing or invalid privacy setting all hide it. Hidden means: position
 * elements removed, free text that looks like a position (`containsCoordinates`) removed, and the whole message of a
 * withheld category removed (D21-03d security review M1; Ahmed's Q71 rule "hide until reviewed"; Q87 still open).
 */

/** A `rule_params` value or threshold as the source reports it: a scalar (the DATOMS client drops anything else). */
export type EventParamScalar = number | string | boolean | null;

/** One `rule_params` element in Nexus names. */
export interface EventRuleParam {
  param: string;
  value: EventParamScalar;
  operator: string | null;
  threshold: EventParamScalar;
  unit: string | null;
}

/** What the redaction needs of an event. Other fields pass through unchanged. */
export interface RedactableEvent {
  ruleParams: readonly {
    param: string;
    value?: unknown;
    threshold?: unknown;
    operator?: unknown;
    unit?: unknown;
  }[];
  message: string | null;
  /** The DATOMS rule template name, when the event type carries it. */
  ruleName?: string | null;
}

export interface EventRedactionResult<T extends RedactableEvent> {
  /** A copy of the event; the input is never changed. */
  event: T;
  /** `rule_params` elements removed because their `param` is a position key. */
  positionParamsRemoved: number;
  /**
   * Text `value` / `threshold` / `operator` / `unit` fields of the kept elements set to null (they look like a position,
   * or the category is withheld).
   */
  positionValuesRemoved: number;
  /**
   * True when a non-empty message was set to null: a position element was removed, the message looks like a position,
   * or the category is withheld.
   */
  messageWithheld: boolean;
  /** True when a non-empty rule name was set to null (a position element was removed, it looks like a position, or the category is withheld). */
  ruleNameWithheld: boolean;
}

export interface EventLocationContext {
  /** The Nexus asset the event is linked to; null for a site event or an unresolved event. */
  assetId: string | null | undefined;
  /** The asset's DATOMS category id (`core.asset.source_type_id`); null when unknown. */
  categoryId: string | null | undefined;
  /** `privacy.location_reviewed_category_ids` (null = missing or invalid). */
  reviewed: CategoryIdList;
  /** `privacy.location_withheld_category_ids` (null = missing or invalid). */
  withheld: CategoryIdList;
}

/**
 * May the position details of this event be kept? True only for an event linked to an asset whose category may show
 * a position (`isLocationShown`). Site events and unresolved events have no category: always false (fail closed).
 */
export function isEventLocationShown(ctx: EventLocationContext): boolean {
  if (ctx.assetId == null || ctx.assetId === '') return false;
  return isLocationShown(ctx.reviewed, ctx.withheld, ctx.categoryId);
}

/**
 * Is the event's asset in a WITHHELD category (Car, Bus, Truck today; `privacy.location_withheld_category_ids`)? Then
 * its free text is withheld entirely while its location is not shown: the message, the rule name and every text value
 * and threshold (D21-03d security review M1, M-b; interim until Q87).
 * Fail closed: an asset whose category is unknown (null) and a missing or invalid withheld list both count as
 * withheld (re-check L-a). Site and unresolved events have no asset: false here. The coordinate detector still applies
 * to them, and the API applies this rule again with the asset's current category once an unresolved event is linked.
 */
export function isEventCategoryWithheld(ctx: EventLocationContext): boolean {
  if (ctx.assetId == null || ctx.assetId === '') return false;
  const list = ctx.withheld;
  if (list == null) return true;
  if (ctx.categoryId == null) return true;
  return list instanceof Set
    ? list.has(ctx.categoryId)
    : (list as readonly string[]).includes(ctx.categoryId);
}

/** The two answers `redactEventPositions` needs, from one context. */
export function eventLocationDecision(ctx: EventLocationContext): {
  locationShown: boolean;
  categoryWithheld: boolean;
} {
  return {
    locationShown: isEventLocationShown(ctx),
    categoryWithheld: isEventCategoryWithheld(ctx),
  };
}

/** Text longer than this is treated as carrying a position, unchecked (fail closed; DATOMS messages are at most 4,096). */
export const COORDINATE_SCAN_MAX_CHARS = 16_384;

/*
 * The coordinate detector (D21-03d security review M1, re-check M-a). Every pattern is linear: each repetition next to
 * another one is bounded (`{0,6}`, `{1,6}`), so no input makes the engine backtrack quadratically (re-check L-b).
 * Over-matching is accepted and written down in ADR 0015 section 7 and Q87: it only hides text of events whose
 * location may not be shown.
 */

/** A latitude, |x| <= 90, with a `.` or `,` decimal mark and an optional sign. */
const LAT = String.raw`[-+]?(?:90(?:[.,]0+)?|[0-8]?\d(?:[.,]\d+)?)`;
/** A longitude-sized number, up to three integer digits. */
const LON = String.raw`[-+]?\d{1,3}(?:[.,]\d+)?`;
/**
 * Two numbers side by side, the first a latitude: `25.2, 55.3`, `25 55`, tab, line-break, NBSP and `|` separators,
 * `25.2048 - 55.2708`, `25.2%2C55.3`, `+55.27`, comma decimals (`25,2048 55,2708`). Neither number may continue a
 * longer number or a word, and a date part (`2026-12-04`, `12/04/2026`) is not a pair. `Voltage 230.45, 231.20` does
 * not match (230 is no latitude).
 */
const PAIR = new RegExp(
  String.raw`(?<![A-Za-z0-9_.,])(?<!\d[-/])${LAT}(?:%2[Cc]|[\s,;/|-]){1,6}${LON}(?![\d]|[.,/-]\d)`,
);
/** Two numbers with three or more decimals in any order (a longitude first, too): `-122.4194, 37.7749`. */
const DECIMAL_PAIR = /-?\d{1,3}\.\d{3,}\s{0,6}[,;/ ]\s{0,6}-?\d{1,3}\.\d{3,}/;
/**
 * A degree sign after a number (`25°`, `25 ° 12' N`, DMS), as the degree, masculine-ordinal or ring-above sign. A
 * temperature is not a position: `95 °C` and `120°F` do not match.
 */
const DEGREES = /\d{1,3}\s{0,3}[°º˚](?!\s{0,3}[CF](?![A-Za-z]))/;
/** Hemisphere letters before the numbers: `N25.2 E55.3`, `N 25.2048, E 55.2708`. */
const HEMI_PREFIX = /(?<![A-Za-z0-9])[NS]\s?\d{1,2}(?:[.,]\d+)?[^A-Za-z0-9]{0,6}[EW]\s?\d{1,3}/;
/** Hemisphere letters after the numbers: `25.2048N 55.2708E`, `25.2 N, 55.3 E`. */
const HEMI_SUFFIX =
  /(?<![\d.,])\d{1,2}(?:[.,]\d+)?\s?[NS][^A-Za-z0-9]{0,6}\d{1,3}(?:[.,]\d+)?\s?[EW](?![A-Za-z])/;
/** Compact DMS with hemisphere letters: `251217N0551615E`. */
const HEMI_COMPACT = /(?<!\d)\d{4,6}(?:[.,]\d+)?[NS]\d{5,7}(?:[.,]\d+)?[EW](?![A-Za-z])/;
/** DMS without a degree sign: `25 12 17N`, `25 12 17.5 E`. */
const DMS_SPACED = /(?<![\d.,])\d{1,3}\s\d{1,2}\s\d{1,2}(?:[.,]\d+)?\s?[NSEW](?![A-Za-z])/;
/** DMS with letters: `25d12m`, `25d 12m 17s`. */
const DMS_LETTERS = /(?<![A-Za-z0-9])\d{1,3}\s?d\s?\d{1,2}(?:[.,]\d+)?\s?m(?![A-Za-z])/;
/** An Open Location Code (plus code): `7HQQ67M6+XX`, `67M6+XX`. */
const PLUS_CODE =
  /(?<![A-Za-z0-9+])[23456789CFGHJMPQRVWX]{4,8}\+[23456789CFGHJMPQRVWX]{2,3}(?![A-Za-z0-9])/;
/** A what3words address: `///filled.count.soap`. */
const WHAT3WORDS = /\/\/\/[a-z]+\.[a-z]+\.[a-z]+/;
/** An MGRS reference: `40RCN1234567890`, `40R CN 12345 67890`. */
const MGRS = /(?<![A-Za-z0-9])\d{1,2}[C-HJ-NP-X]\s?[A-HJ-NP-Z]{2}\s?\d{2,10}(?!\d)/;
/** UTM after a zone: `40R 327000 2789000`, `40R 327000mE 2789000mN`. */
const UTM =
  /(?<![A-Za-z0-9])\d{1,2}[C-HJ-NP-X]\s{1,3}\d{6}(?:[.,]\d+)?\s?m?\s?E?[\s,;/|-]{1,6}\d{7}(?:[.,]\d+)?(?!\d)/;
/**
 * A position word (LOCATION_KEY_TOKENS, as a whole word, any case), then optionally `_` or a space and one more word
 * of up to six letters, then up to five characters that are not letters, digits or line breaks, then a number:
 * `lat 25.2`, `Latitude: 25`, `GPS=25.2`, `lat_deg 25`, `latitude_deg: 25.2`, `address 12`, `geofence #3`. Run on the
 * text after the camelCase split of `splitCamelCase`, so `vehicleLat: 25.2048` and `GPSLat 25` match too.
 */
const TOKEN_NUMBER = new RegExp(
  `(?<![A-Za-z])(?:${[...LOCATION_KEY_TOKENS].sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z])` +
    String.raw`(?:[_ \t][A-Za-z]{1,6}(?![A-Za-z]))?[^A-Za-z0-9\r\n]{0,5}[-+]?\d`,
  'i',
);

/**
 * The long position words of LOCATION_KEY_SUBSTRINGS (Q75) inside a run-together word, any case, with up to 32 more
 * letters after them, then the same number tail as TOKEN_NUMBER: `vehiclelatitude: 25.2`, `vehicleLATitude 25`,
 * `siteGeofenceId 3`. Run on the text as written (the camelCase split would cut `LATitude`). The letters before the
 * word need no pattern (the search is unanchored); the bound after it keeps the scan linear (security review L3).
 */
const SUBSTRING_NUMBER = new RegExp(
  `(?:${[...LOCATION_KEY_SUBSTRINGS].sort((a, b) => b.length - a.length).join('|')})[A-Za-z]{0,32}` +
    String.raw`(?:[_ \t][A-Za-z]{1,6}(?![A-Za-z]))?[^A-Za-z0-9\r\n]{0,5}[-+]?\d`,
  'i',
);

/** Splits camelCase words the way `locationKeyWords` does (`GPSLat` -> `GPS Lat`, `vehicleLat` -> `vehicle Lat`). */
function splitCamelCase(text: string): string {
  return text.replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

const PATTERNS: readonly RegExp[] = [
  PAIR,
  DECIMAL_PAIR,
  DEGREES,
  HEMI_PREFIX,
  HEMI_SUFFIX,
  HEMI_COMPACT,
  DMS_SPACED,
  DMS_LETTERS,
  PLUS_CODE,
  WHAT3WORDS,
  MGRS,
  UTM,
];

/**
 * Does this free text look like it carries a position (D21-03d security review M1, re-check M-a)? True for a
 * coordinate pair (any precision, the first number a latitude), a degree, DMS or hemisphere form, a position word
 * followed by a number, a plus code, a what3words address, an MGRS or UTM reference, and any text longer than
 * COORDINATE_SCAN_MAX_CHARS. Over-matching only hides text of events whose location may not be shown.
 */
export function containsCoordinates(text: string): boolean {
  if (text.length > COORDINATE_SCAN_MAX_CHARS) return true;
  return (
    PATTERNS.some((re) => re.test(text)) ||
    TOKEN_NUMBER.test(splitCamelCase(text)) ||
    SUBSTRING_NUMBER.test(text)
  );
}

/**
 * Applies ADR 0015 section 7 and the D21-03d security review (M1, re-check M-b, L-c). The event comes back unchanged
 * (a copy) only when `locationShown` is `true` and `options.categoryWithheld` is not `true`. Otherwise (fail closed):
 *   - every `ruleParams` element whose `param` is a position key (`isLocationKey`) is removed; a `param` that is not a
 *     string counts as a position key;
 *   - in the kept elements, a string `value` or `threshold` is set to null when it `containsCoordinates`, or always
 *     for a withheld category;
 *   - `message` is set to null when an element was removed, when the message `containsCoordinates`, or for a
 *     withheld category (`options.categoryWithheld`: a vehicle, or an asset of unknown category; until Q87);
 *   - `ruleName`, when the event has one, is set to null on the same three conditions (the stored `title`, the rule
 *     name, is then `''`).
 * Elements keep their order; numbers and booleans are never changed. Pure: returns a copy and the counts.
 */
export function redactEventPositions<T extends RedactableEvent>(
  event: T,
  locationShown: boolean,
  options: { categoryWithheld?: boolean } = {},
): EventRedactionResult<T> {
  const categoryWithheld = options.categoryWithheld === true;
  if (locationShown === true && !categoryWithheld) {
    return {
      event: { ...event, ruleParams: [...event.ruleParams] },
      positionParamsRemoved: 0,
      positionValuesRemoved: 0,
      messageWithheld: false,
      ruleNameWithheld: false,
    };
  }
  type Param = T['ruleParams'][number];
  let positionValuesRemoved = 0;
  const scrub = (v: unknown): unknown => {
    if (typeof v === 'string' && (categoryWithheld || containsCoordinates(v))) {
      positionValuesRemoved += 1;
      return null;
    }
    return v;
  };
  const kept: Param[] = [];
  for (const p of event.ruleParams as readonly (Param | null | undefined)[]) {
    // A key that is itself position-like text (`25.2048,55.2708`) goes like a position key (D21-03f re-check nit).
    if (typeof p?.param !== 'string' || isLocationKey(p.param) || containsCoordinates(p.param)) {
      continue;
    }
    const copy: Param = { ...p };
    if ('value' in copy) copy.value = scrub(copy.value);
    if ('threshold' in copy) copy.threshold = scrub(copy.threshold);
    // `operator` and `unit` are free text too (Q87, security review M1 of D21-04a): same rule as value/threshold.
    if ('operator' in copy) copy.operator = scrub(copy.operator);
    if ('unit' in copy) copy.unit = scrub(copy.unit);
    kept.push(copy);
  }
  const positionParamsRemoved = event.ruleParams.length - kept.length;

  const message = event.message;
  const hideMessage =
    positionParamsRemoved > 0 ||
    categoryWithheld ||
    (typeof message === 'string' && containsCoordinates(message));
  const ruleName = event.ruleName;
  const hideRuleName =
    typeof ruleName === 'string' &&
    (positionParamsRemoved > 0 || categoryWithheld || containsCoordinates(ruleName));

  const out: T = { ...event, ruleParams: kept };
  if (hideMessage) out.message = null;
  if (hideRuleName) out.ruleName = null;
  return {
    event: out,
    positionParamsRemoved,
    positionValuesRemoved,
    messageWithheld: hideMessage && typeof message === 'string' && message !== '',
    ruleNameWithheld: hideRuleName && ruleName !== '',
  };
}
