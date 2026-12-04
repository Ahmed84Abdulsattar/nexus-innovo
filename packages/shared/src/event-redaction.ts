import { isLocationKey, isLocationShown, type CategoryIdList } from './location-keys.js';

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
 * unreviewed or withheld category and a missing or invalid privacy setting all hide it.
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

/** What the redaction needs of an event: its rule parameters and its message. Other fields pass through unchanged. */
export interface RedactableEvent {
  ruleParams: readonly { param: string }[];
  message: string | null;
}

export interface EventRedactionResult<T extends RedactableEvent> {
  /** A copy of the event; the input is never changed. */
  event: T;
  /** `rule_params` elements removed because their `param` is a position key. */
  positionParamsRemoved: number;
  /** True when a non-empty message was set to null because a position element was removed. */
  messageWithheld: boolean;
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
 * Applies ADR 0015 section 7. When `locationShown` is anything but `true`:
 *   - every `ruleParams` element whose `param` is a position key (`isLocationKey`) is removed; a `param` that is not a
 *     string is treated as a position key (fail closed);
 *   - when at least one element was removed, `message` is set to null (a position rule's message likely names the
 *     position). The rule name is kept. `messageWithheld` is true only when a non-empty message was dropped (an
 *     empty or null message hid nothing, but it is null afterwards all the same).
 * Elements that are not position keys are kept exactly, in order. Values are not inspected: `rule_params` values are
 * scalars (the DATOMS client drops any other shape).
 * Pure: returns a copy and the counts; the input is not changed.
 */
export function redactEventPositions<T extends RedactableEvent>(
  event: T,
  locationShown: boolean,
): EventRedactionResult<T> {
  if (locationShown === true) {
    return {
      event: { ...event, ruleParams: [...event.ruleParams] },
      positionParamsRemoved: 0,
      messageWithheld: false,
    };
  }
  const kept = event.ruleParams.filter(
    (p) => typeof p?.param === 'string' && !isLocationKey(p.param),
  );
  const removed = event.ruleParams.length - kept.length;
  if (removed === 0) {
    return {
      event: { ...event, ruleParams: kept },
      positionParamsRemoved: 0,
      messageWithheld: false,
    };
  }
  return {
    event: { ...event, ruleParams: kept, message: null },
    positionParamsRemoved: removed,
    messageWithheld: typeof event.message === 'string' && event.message !== '',
  };
}
