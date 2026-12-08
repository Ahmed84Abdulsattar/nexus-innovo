import {
  SOURCE_EVENT_ENTITY_ASSET,
  SOURCE_EVENT_ENTITY_SITE,
  type SourceEvent,
  type SourceEventParam,
} from '@nexus/connectors-core';
import {
  containsCoordinates,
  eventLocationDecision,
  redactEventPositions,
  type CategoryIdList,
} from '@nexus/shared';

/**
 * The pure rules of the events store (ADR 0015 sections 3, 4 and 7; D21-03e). No database, no clock, no logging:
 * `events-store.ts` and the tests call these.
 *
 * Order matters (D21-03b security review, carried forward): the event is redacted FIRST, and the stored row is built
 * from the redacted copy only. Nothing of the raw event reaches a column, a count with text, a log line or a warning.
 */

/**
 * The two privacy lists, read once per run (`privacy.location_reviewed_category_ids`,
 * `privacy.location_withheld_category_ids`). `null` = missing or unreadable: positions are not shown (fail closed) and
 * every asset counts as a withheld category (`eventLocationDecision`).
 */
export interface EventPrivacyLists {
  reviewed: CategoryIdList;
  withheld: CategoryIdList;
}

/**
 * What the event links to, found by `event-resolver.ts` (identity only, never a name match):
 * - `asset`: a known `core.asset` by (source system, external id), retired included; `categoryId` is its
 *   `source_type_id` (null when not known yet);
 * - `site`: the site's active `core.project_source` link, `projectId` is its project;
 * - `none`: an unknown asset or site, or an `entityType` that is neither (stored unresolved, visible to nobody).
 */
export type EventLink =
  | { kind: 'asset'; assetId: string; categoryId: string | null }
  | { kind: 'site'; projectId: string }
  | { kind: 'none' };

/** `payload.redaction` (ADR 0015 section 7): counts and flags only, never what was removed. */
export interface EventRedactionCounts {
  positionParamsRemoved: number;
  positionValuesRemoved: number;
  messageWithheld: boolean;
  ruleNameWithheld: boolean;
}

/** `events.event.payload`, in Nexus names (ADR 0015 section 3.1). Absent source values are null, never a default. */
export interface EventPayload {
  entityType: string | null;
  entityExternalId: string | null;
  recordedAt: string | null;
  /** The rule name AFTER redaction (null when the source sent none, or when it was withheld). */
  ruleName: string | null;
  /** The rule parameters AFTER redaction. */
  ruleParams: SourceEventParam[];
  redaction?: EventRedactionCounts;
}

/** One row for `events.event`. `severity`, `cleared_at` and the BIM links are never set (ADR 0015 section 3.1). */
export interface EventRow {
  externalId: string;
  occurredAt: Date;
  category: string | null;
  /** DATOMS `trigger_type`, as reported. */
  sourceState: string | null;
  /** As reported (`""` stays `""`); null when absent or withheld. */
  message: string | null;
  /** The redacted rule name, else `''`. Never the message (D21-03d security review L5). */
  title: string;
  payload: EventPayload;
  /** Asset event: the asset. Never together with `projectId` (`event_one_link_check`). */
  assetId: string | null;
  /** Site event: the project of the site's active link. */
  projectId: string | null;
}

export interface BuiltEventRow {
  row: EventRow;
  /** Rule parameter elements removed as positions (`positionRedacted` in the run details). */
  positionParamsRemoved: number;
  /** True when the event has no link (counted as `unresolved`). */
  unresolved: boolean;
}

/** Which entity id the resolver must look up for this event, if any. */
export function entityLookup(
  event: Pick<SourceEvent, 'entityType' | 'entityExternalId'>,
): { kind: 'asset' | 'site'; externalId: string } | undefined {
  if (event.entityExternalId === undefined || event.entityExternalId === '') return undefined;
  if (event.entityType === SOURCE_EVENT_ENTITY_ASSET) {
    return { kind: 'asset', externalId: event.entityExternalId };
  }
  if (event.entityType === SOURCE_EVENT_ENTITY_SITE) {
    return { kind: 'site', externalId: event.entityExternalId };
  }
  return undefined;
}

/**
 * Builds the stored row of one event (ADR 0015 sections 3.1, 4 and 7):
 * 1. Redaction first, with `redactEventPositions` and `eventLocationDecision` (`@nexus/shared`). A site event, an
 *    unresolved event and an unknown `entityType` have no asset, so their location is never shown (fail closed).
 *    ALL free text is withheld (message, rule name and so the title, text values and thresholds, operator, unit) for:
 *    an asset of a withheld or unknown category (or with an unreadable withheld list), and every UNRESOLVED event (an
 *    asset or site Nexus does not know, or another entity type). An unresolved event may later be linked to an asset
 *    of any category by the resolve pass and is kept for years, so it is stored as if withheld (Q87 "keep strict";
 *    D21-03e/03f security review M2). A linked site event keeps its text unless it looks like a position.
 * 2. `operator` and `unit` follow the same rule as text values (Q87; the shared function does this on the events API
 *    branch, D21-04a): null whenever the text is withheld, and, for any other event whose location is not shown,
 *    when they look like a position. Applied here too, so the result is the same whichever shared version is
 *    installed.
 * 3. `category`, `source_state` (DATOMS `trigger_type`) and `payload.entityType` are vendor free text too: when the
 *    location is not shown they are set to null if they look like a position (security review L7). All three columns
 *    are nullable; null shows as "no data", never a guess.
 * 4. The row is built from the redacted copy only: `title` is the redacted rule name, never the message.
 * 5. Links: asset event -> `assetId` only; site event -> `projectId` only; otherwise both null (unresolved).
 */
export function buildEventRow(
  event: SourceEvent,
  link: EventLink,
  privacy: EventPrivacyLists,
): BuiltEventRow {
  const decision = eventLocationDecision({
    assetId: link.kind === 'asset' ? link.assetId : null,
    categoryId: link.kind === 'asset' ? link.categoryId : null,
    reviewed: privacy.reviewed,
    withheld: privacy.withheld,
  });
  // M2: an unresolved event is stored as withheld (all free text), whatever its entity type.
  const textWithheld = decision.categoryWithheld || link.kind === 'none';
  const redacted = redactEventPositions(event, decision.locationShown, {
    categoryWithheld: textWithheld,
  });
  const safe = redacted.event;

  let positionValuesRemoved = redacted.positionValuesRemoved;
  const shown = decision.locationShown && !textWithheld;
  const scrub = (v: string | null): string | null => {
    if (shown || v === null) return v;
    if (textWithheld || containsCoordinates(v)) {
      positionValuesRemoved += 1;
      return null;
    }
    return v;
  };
  const ruleParams: SourceEventParam[] = safe.ruleParams.map((p) => ({
    param: p.param,
    value: p.value,
    operator: scrub(p.operator),
    threshold: p.threshold,
    unit: scrub(p.unit),
  }));

  const counts: EventRedactionCounts = {
    positionParamsRemoved: redacted.positionParamsRemoved,
    positionValuesRemoved,
    messageWithheld: redacted.messageWithheld,
    ruleNameWithheld: redacted.ruleNameWithheld,
  };
  const anyRemoved =
    counts.positionParamsRemoved > 0 ||
    counts.positionValuesRemoved > 0 ||
    counts.messageWithheld ||
    counts.ruleNameWithheld;

  // L7: vendor labels that look like a position are not kept when the location is not shown.
  const label = (v: string | null | undefined): string | null => {
    if (v === undefined || v === null) return null;
    if (!shown && containsCoordinates(v)) {
      positionValuesRemoved += 1;
      counts.positionValuesRemoved = positionValuesRemoved;
      return null;
    }
    return v;
  };
  const category = label(event.category);
  const sourceState = label(event.triggerType);
  const entityType = label(event.entityType);
  const anyRemovedNow = anyRemoved || counts.positionValuesRemoved > 0;

  const ruleName = safe.ruleName ?? null;
  const payload: EventPayload = {
    entityType,
    entityExternalId: event.entityExternalId ?? null,
    recordedAt: event.recordedAt ? event.recordedAt.toISOString() : null,
    ruleName,
    ruleParams,
    ...(anyRemovedNow ? { redaction: counts } : {}),
  };

  return {
    row: {
      externalId: event.externalId,
      occurredAt: event.occurredAt,
      category,
      sourceState,
      message: safe.message,
      title: ruleName ?? '',
      payload,
      assetId: link.kind === 'asset' ? link.assetId : null,
      projectId: link.kind === 'site' ? link.projectId : null,
    },
    positionParamsRemoved: counts.positionParamsRemoved,
    unresolved: link.kind === 'none',
  };
}

/** The identity of a stored event: one row per (external id, occurrence time) within a source (ADR 0015 section 3.2). */
export function eventKey(externalId: string, occurredAt: Date): string {
  return `${externalId}\u0000${occurredAt.getTime()}`;
}
