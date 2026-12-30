import { z } from 'zod';
import { MODEL_DELIVERIES } from './bim.js';

// ---- Timing marks from the browser (P2-36a; docs/proposals/phase2/06-model-loading-performance.md section 8.5) ----
// `POST /v1/client-timings` takes the marks the viewer sets while a model or a drawing loads, so production shows
// how long users wait. A mark says how long one step took and on what kind of device and network. It never says
// who: there is no user, name, email, address, project or free text in it, and the API records none of those
// next to it (docs/10 "Client timings"). Every number has a bound; a value outside it, or any other field, is a 422.

/**
 * The marks, fixed so that the test and production agree (`06` section 8.5). `*.open` is the start (its `ms` is 0);
 * every other mark is the time since the matching `open`.
 */
export const CLIENT_TIMING_MARKS = [
  'model.open',
  'model.access',
  'model.first_visible',
  'model.full_detail',
  'model.level',
  'plan.open',
  'plan.first_view',
  'plan.zoom',
] as const;
export const clientTimingMarkNameSchema = z.enum(CLIENT_TIMING_MARKS);
export type ClientTimingMarkName = z.infer<typeof clientTimingMarkNameSchema>;

/**
 * Which way the model or the sheet reached the browser: the delivery of the model version (`bim.ts`), so the two
 * lists never drift apart. `aps_viewable` is the Autodesk viewer, which shows models and Forma sheets (ADR 0025);
 * `arcgis_scene_layer` is route A1, not built yet. The `blob_glb` and `plan` values of `06` went with route B and
 * stored drawings (ADR 0026, Q714).
 */
export const clientTimingDeliverySchema = z.enum(MODEL_DELIVERIES);

/** `warm`: the browser's resource timing shows fewer bytes on the wire than the body holds (a 304). */
export const CLIENT_TIMING_CACHES = ['cold', 'warm', 'first_3d_use'] as const;
/** The browser's own network class (`navigator.connection.effectiveType`), or `unknown` when it gives none. */
export const CLIENT_TIMING_NETWORKS = ['slow-2g', '2g', '3g', '4g', 'unknown'] as const;
/** The web app's breakpoints. */
export const CLIENT_TIMING_DEVICES = ['phone', 'tablet', 'desktop'] as const;

/** Most marks in one call. */
export const CLIENT_TIMINGS_MAX_MARKS = 20;
/** Calls a minute per user; then 429 `client_timings_rate_limited` with `Retry-After`. */
export const CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE = 10;
/** Metric lines a minute for the whole API process; past it marks are dropped and counted (P2-36a review L3). */
export const CLIENT_TIMINGS_MAX_LINES_PER_MINUTE = 2_000;
/** The longest wait a mark may report: 10 minutes. */
export const CLIENT_TIMING_MAX_MS = 600_000;
/** Bytes transferred until the mark: up to the largest 32-bit signed number. */
export const CLIENT_TIMING_MAX_BYTES = 2_147_483_647;
export const CLIENT_TIMING_MAX_FPS = 240;
export const CLIENT_TIMING_MAX_MEMORY_MB = 16_384;
export const CLIENT_TIMING_MAX_RESOURCE_VERSION = 1_000_000;
/**
 * The web app's build stamp (Q719): its package version, `major.minor.patch`, and optionally `+` and the commit
 * (7 to 40 lower-case hex digits), for example `0.0.0+3f999ed`. Digits, dots, one `+` and hex only: no underscore and
 * no free letters, so `app` can never carry a text a log alert searches for (`audit.write_failed`, Q718).
 */
export const CLIENT_TIMING_APP_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\+[0-9a-f]{7,40})?$/;

const wholeNumber = (max: number) => z.number().int().min(0).max(max);

/** One mark. Strict: an unknown field is refused, so nothing about the caller can be slipped in. */
export const clientTimingMarkSchema = z.strictObject({
  mark: clientTimingMarkNameSchema,
  /** Milliseconds since the matching `open`; 0 for the `open` itself. */
  ms: wholeNumber(CLIENT_TIMING_MAX_MS),
  delivery: clientTimingDeliverySchema,
  cache: z.enum(CLIENT_TIMING_CACHES),
  network: z.enum(CLIENT_TIMING_NETWORKS),
  device: z.enum(CLIENT_TIMING_DEVICES),
  /** Bytes transferred until the mark, when the browser can tell. */
  bytes: wholeNumber(CLIENT_TIMING_MAX_BYTES).optional(),
  /** Once per model session: the average frame rate of the user's first 10 seconds of movement. */
  fps: z.number().min(0).max(CLIENT_TIMING_MAX_FPS).optional(),
  /** Once per model session, from the viewer, when it reports one. */
  usedMemoryMb: wholeNumber(CLIENT_TIMING_MAX_MEMORY_MB).optional(),
  /** Once per model session, from the viewer: 1 is full quality. */
  quality: z.number().min(0).max(1).optional(),
  /** The model version id (or a sheet's id). An id only, never a name. */
  resourceId: z.uuid().optional(),
  /** The version number that goes with `resourceId`, when it has one. */
  resourceVersion: z.number().int().min(1).max(CLIENT_TIMING_MAX_RESOURCE_VERSION).optional(),
  /** The web app's build version. */
  app: z.string().regex(CLIENT_TIMING_APP_PATTERN),
});
export type ClientTimingMark = z.infer<typeof clientTimingMarkSchema>;

/** The body of `POST /v1/client-timings`: 1 to 20 marks and nothing else. */
export const clientTimingsBodySchema = z.strictObject({
  marks: z.array(clientTimingMarkSchema).min(1).max(CLIENT_TIMINGS_MAX_MARKS),
});
export type ClientTimingsBody = z.infer<typeof clientTimingsBodySchema>;
