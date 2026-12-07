import type { Client } from 'openapi-fetch';
import { api, type ProblemDetails } from './client';

/**
 * TODO-D21-04a: the events endpoints are not in `schema.d.ts` yet (the API branch D21-04a/04b is
 * built at the same time). This file is the plan's contract (docs/sprints/D21-events.md section 3,
 * D21-04a and D21-04b) written in the shape openapi-typescript generates, so the calls below are
 * typed like every other call. When the API merges: run `pnpm --filter @nexus/web api:generate`,
 * use `api` and the generated types in `queries/useEvents.ts`, parse with the shared zod schemas
 * (`packages/shared/src/schemas/events.ts`), and delete this file. Nothing else changes.
 */

/** A `rule_params` value or threshold as DATOMS reported it (ADR 0015; `EventParamScalar` in @nexus/shared). */
export type EventParamScalar = number | string | boolean | null;

/** One `rule_params` element. `displayName` is the asset's own source-type name for `param` (ADR 0011), else null. */
export interface EventRuleParam {
  param: string;
  displayName: string | null;
  value: EventParamScalar;
  operator: string | null;
  threshold: EventParamScalar;
  /** The event's own unit, as reported. */
  unit: string | null;
}

/** One event of `GET /v1/events` and `GET /v1/assets/{assetId}/events`, as stored (ADR 0015 section 6). */
export interface EventItem {
  /** Nexus id. */
  id: string;
  /** The source event id (DATOMS `id`). */
  externalId: string;
  sourceSystem: string;
  /** DATOMS `generated_at` (UTC ISO). */
  occurredAt: string;
  /** DATOMS `recorded_at`, null when absent. */
  recordedAt: string | null;
  /** When Nexus stored the event. */
  receivedAt: string;
  /** As reported; more values may come. Never a list in code. */
  category: string | null;
  /** DATOMS `trigger_type` as reported (`violation`, `revocation`, or a value added later). */
  triggerType: string | null;
  /** `asset` or `site` (or a value added later). */
  entityType: string | null;
  asset: { id: string; name: string; externalId: string } | null;
  /** The in-scope project that made the event visible; null only for an all-projects admin's unassigned time. */
  project: { id: string; name: string } | null;
  /** Null when absent or withheld for privacy. */
  ruleTemplateName: string | null;
  /** `""` when DATOMS recorded none; null when absent or withheld for privacy. */
  message: string | null;
  ruleParams: EventRuleParam[];
  /** Position elements, or the message or rule name, were removed (ADR 0015 section 7). */
  positionWithheld: boolean;
  /** Read by this user (D21-04b). */
  read: boolean;
}

export interface EventPage {
  items: EventItem[];
  nextCursor: string | null;
  /** The window the API used (the default is the last 7 days). */
  window: { from: string; to: string };
}

export interface UnreadCount {
  /** At most 100. The API decides which categories count (`events.bell_categories`). */
  count: number;
  /** True when 100 or more are unread. */
  capped: boolean;
}

export type MarkReadBody =
  | { items: { eventId: string; occurredAt: string }[] }
  | { all: true; projectId?: string; before?: string };

export type MarkReadResponse = { marked: number } | { readBefore: string };

/** Query of `GET /v1/events`. */
export interface EventListQuery {
  projectId?: string;
  assetId?: string;
  /** Comma list, at most 10 values, exact match. */
  category?: string;
  from?: string;
  to?: string;
  unread?: 'true';
  limit?: number;
  cursor?: string;
}

type Problem = { content: { 'application/problem+json': ProblemDetails } };
type Json<T> = { content: { 'application/json': T } };
type Errors = { 401: Problem; 403: Problem; 404: Problem; 422: Problem };
type Unused = {
  put?: never;
  post?: never;
  delete?: never;
  options?: never;
  head?: never;
  patch?: never;
  trace?: never;
};

/** The four events paths, in the generated `paths` shape. */
export interface EventsPaths {
  '/v1/events': {
    parameters: { query?: never; header?: never; path?: never; cookie?: never };
    get: {
      parameters: { query?: EventListQuery };
      requestBody?: never;
      responses: { 200: Json<EventPage> } & Errors;
    };
  } & Unused;
  '/v1/assets/{assetId}/events': {
    parameters: { query?: never; header?: never; path?: never; cookie?: never };
    get: {
      parameters: {
        query?: Omit<EventListQuery, 'projectId' | 'assetId'>;
        path: { assetId: string };
      };
      requestBody?: never;
      responses: { 200: Json<EventPage> } & Errors;
    };
  } & Unused;
  '/v1/events/unread-count': {
    parameters: { query?: never; header?: never; path?: never; cookie?: never };
    get: {
      parameters: { query?: { projectId?: string } };
      requestBody?: never;
      responses: { 200: Json<UnreadCount> } & Errors;
    };
  } & Unused;
  '/v1/events/read': {
    parameters: { query?: never; header?: never; path?: never; cookie?: never };
    post: {
      parameters: { query?: never };
      requestBody: { content: { 'application/json': MarkReadBody } };
      /** 200 or 201: openapi-fetch reads any 2xx as data. */
      responses: { 200: Json<MarkReadResponse>; 201: Json<MarkReadResponse> } & Errors;
    };
  } & Omit<Unused, 'post'>;
}

/** The app's client (same base URL, token and error middleware), typed for the events paths. */
export const eventsApi = api as unknown as Client<EventsPaths>;
