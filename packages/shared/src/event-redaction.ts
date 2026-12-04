import {
  isLocationKey,
  isLocationShown,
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
  ruleParams: readonly { param: string; value?: unknown; threshold?: unknown }[];
  message: string | null;
  /** The DATOMS rule template name, when the event type carries it. */
  ruleName?: string | null;
}

export interface EventRedactionResult<T extends RedactableEvent> {
  /** A copy of the event; the input is never changed. */
  event: T;
  /** `rule_params` elements removed because their `param` is a position key. */
  positionParamsRemoved: number;
  /** String `value` / `threshold` fields of the kept elements set to null because they look like a position. */
  positionValuesRemoved: number;
  /**
   * True when a non-empty message was set to null: a position element was removed, the message looks like a position,
   * or the category is withheld.
   */
  messageWithheld: boolean;
  /** True when a non-empty rule name was set to null because it looks like a position. */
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
 * its message is withheld entirely while its location is not shown (D21-03d security review M1, interim until Q87).
 * A missing or invalid withheld list counts as withheld (fail closed). Site and unresolved events have no category:
 * false here. The coordinate detector still applies to them, and the API applies this rule again with the asset's
 * current category once an unresolved event is linked.
 */
export function isEventCategoryWithheld(ctx: EventLocationContext): boolean {
  if (ctx.assetId == null || ctx.assetId === '') return false;
  const list = ctx.withheld;
  if (list == null) return true;
  if (ctx.categoryId == null) return false;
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

/** Two decimal numbers with at least three decimals, side by side: `25.2048, 55.2708`, `25.204;55.270`, `-1.234 / 2.345`. */
const DECIMAL_PAIR = /-?\d{1,3}\.\d{3,}\s*[,;/ ]\s*-?\d{1,3}\.\d{3,}/;

/**
 * A degree sign after a number (`25°`, `25 ° 12' N`, DMS), as the degree, masculine-ordinal or ring-above sign. A
 * temperature is not a position: `95 °C` and `120°F` do not match.
 */
const DEGREES = /\d{1,3}\s*[°º˚](?!\s*[CF](?![A-Za-z]))/;

/**
 * A position word (LOCATION_KEY_TOKENS, as a whole word, any case) followed, within five characters that are not
 * letters, digits or line breaks, by a number: `lat 25.2`, `Latitude: 25`, `GPS=25.2`, `address 12`, `geofence #3`.
 * The longest words come first in the alternation.
 */
const TOKEN_NUMBER = new RegExp(
  `(?<![A-Za-z])(?:${[...LOCATION_KEY_TOKENS].sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z])[^A-Za-z0-9\\r\\n]{0,5}[-+]?\\d`,
  'i',
);

/**
 * Does this free text look like it carries a position (D21-03d security review M1)? True for a decimal coordinate
 * pair, a degree or DMS form, a position word followed by a number, and any text longer than COORDINATE_SCAN_MAX_CHARS.
 * Over-matching only hides text of events whose location may not be shown.
 */
export function containsCoordinates(text: string): boolean {
  if (text.length > COORDINATE_SCAN_MAX_CHARS) return true;
  return DECIMAL_PAIR.test(text) || DEGREES.test(text) || TOKEN_NUMBER.test(text);
}

/**
 * Applies ADR 0015 section 7 and the D21-03d security review (M1). When `locationShown` is `true` the event comes back
 * unchanged (a copy). Otherwise (fail closed for anything but `true`):
 *   - every `ruleParams` element whose `param` is a position key (`isLocationKey`) is removed; a `param` that is not a
 *     string counts as a position key;
 *   - in the kept elements, a string `value` or `threshold` that `containsCoordinates` is set to null;
 *   - `message` is set to null when an element was removed, when the message `containsCoordinates`, or when
 *     `options.categoryWithheld` is true (a withheld category such as a vehicle: its messages are withheld entirely
 *     until Q87 is answered);
 *   - `ruleName`, when the event has one, is set to null when it `containsCoordinates`.
 * Elements keep their order; numbers and booleans are not inspected. Pure: returns a copy and the counts.
 */
export function redactEventPositions<T extends RedactableEvent>(
  event: T,
  locationShown: boolean,
  options: { categoryWithheld?: boolean } = {},
): EventRedactionResult<T> {
  if (locationShown === true) {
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
    if (typeof v === 'string' && containsCoordinates(v)) {
      positionValuesRemoved += 1;
      return null;
    }
    return v;
  };
  const kept: Param[] = [];
  for (const p of event.ruleParams as readonly (Param | null | undefined)[]) {
    if (typeof p?.param !== 'string' || isLocationKey(p.param)) continue;
    const copy: Param = { ...p };
    if ('value' in copy) copy.value = scrub(copy.value);
    if ('threshold' in copy) copy.threshold = scrub(copy.threshold);
    kept.push(copy);
  }
  const positionParamsRemoved = event.ruleParams.length - kept.length;

  const message = event.message;
  const hideMessage =
    positionParamsRemoved > 0 ||
    options.categoryWithheld === true ||
    (typeof message === 'string' && containsCoordinates(message));
  const ruleName = event.ruleName;
  const hideRuleName = typeof ruleName === 'string' && containsCoordinates(ruleName);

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
