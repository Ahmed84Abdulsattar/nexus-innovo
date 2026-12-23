import { z } from 'zod';
import { boundedText, count, lowerUuid, orNull, webUrl } from './phase2-common.js';

/**
 * Phase 2 `media` contract: cameras and stream tickets (05-architecture.md sections 7.6, 8.9 and 11.5, ADR 0019,
 * openapi-phase2.yaml tags `cctv` and `internal`). Request schemas are strict; answer schemas drop a key they do
 * not name.
 *
 * No public answer carries a camera or recorder address, a channel, a stream path or a snapshot: no schema here
 * for a public route has such a field. A ticket and a `nativeUrl` are never shown, stored or logged.
 *
 * Open objects, on purpose, both on the internal gateway routes only: `streamRef` is a `looseObject` (what the
 * gateway needs to find a stream; its shape follows the connector), and `mediaAuthorizeRequestSchema` is not strict
 * (the media server chosen in P2-16 decides what it sends, and an extra key from it must not refuse a viewer).
 */

// ---- The contract enums ----

/** `media.stream_session.mode`. Playback is in the contract and switched off (`cctv.playback_enabled`). */
export const STREAM_MODES = ['live', 'playback'] as const;
export const streamModeSchema = z.enum(STREAM_MODES);
export type StreamMode = z.infer<typeof streamModeSchema>;

/** How the gateway serves a stream. */
export const STREAM_PROTOCOLS = ['hls'] as const;
export const streamProtocolSchema = z.enum(STREAM_PROTOCOLS);
export type StreamProtocol = z.infer<typeof streamProtocolSchema>;

/** `media.stream_session.end_reason`. */
export const STREAM_END_REASONS = [
  'expired',
  'stopped',
  'replaced',
  'revoked',
  'never_started',
] as const;
export type StreamEndReason = (typeof STREAM_END_REASONS)[number];

/** What the gateway may ask leave for. */
export const MEDIA_AUTHORIZE_ACTIONS = ['read'] as const;

export const CAMERA_DISPLAY_ORDER_MAX = 100_000;

// ---- Path parameters ----

export const projectCameraParamsSchema = z.object({ projectId: lowerUuid, cameraId: lowerUuid });
export const projectStreamSessionParamsSchema = projectCameraParamsSchema.extend({
  sessionId: lowerUuid,
});

// ---- GET /v1/projects/{projectId}/cameras ----

/** Query of the camera list. */
export const cameraListQuerySchema = z.strictObject({
  levelId: lowerUuid.optional(),
  zoneId: lowerUuid.optional(),
});
export type CameraListQuery = z.infer<typeof cameraListQuerySchema>;

/**
 * One enabled camera. `name` and `status` are as the source reports them; `status` null is "—". `statusDisplay` is
 * the colour bucket from `telemetry.status_map`, or `unknown`. Position, level and zone are set by an admin.
 */
export const cameraSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: orNull(boundedText),
  statusDisplay: z.string(),
  statusAt: orNull(z.iso.datetime()).optional(),
  latitude: orNull(z.number().min(-90).max(90)),
  longitude: orNull(z.number().min(-180).max(180)),
  headingDeg: orNull(z.number().min(0).lt(360)).optional(),
  buildingId: orNull(z.uuid()),
  levelId: orNull(z.uuid()),
  zoneId: orNull(z.uuid()),
  canPlayback: z.boolean(),
});
export type Camera = z.infer<typeof cameraSchema>;

/** The viewing limits in force (the `cctv.*` settings). */
export const cameraLimitsSchema = z.object({
  maxStreams: count,
  sessionSeconds: count,
  playbackEnabled: z.boolean(),
});
export type CameraLimits = z.infer<typeof cameraLimitsSchema>;

/** The enabled cameras of a project and the viewing limits. `asOf` is the last complete camera list walk. */
export const cameraListSchema = z.object({
  sourceName: z.string(),
  asOf: orNull(z.iso.datetime()).optional(),
  limits: cameraLimitsSchema,
  items: z.array(cameraSchema),
});
export type CameraList = z.infer<typeof cameraListSchema>;

// ---- POST …/cameras/{cameraId}/stream-tickets ----

/**
 * Body of the stream ticket request. `renewsSessionId` is the session this ticket continues: the caller's own and
 * still open. `from` and `to` are for playback only; playback needs both, with `to` after `from`. Whether playback
 * is on at all (422 `cctv_playback_disabled`), and how long a range may be, are the API's checks from its settings.
 */
export const streamTicketRequestSchema = z
  .strictObject({
    mode: streamModeSchema,
    renewsSessionId: lowerUuid.optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((body, ctx) => {
    const issue = (path: 'from' | 'to', message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (body.mode === 'live') {
      if (body.from !== undefined) issue('from', 'Only for playback.');
      if (body.to !== undefined) issue('to', 'Only for playback.');
      return;
    }
    if (body.from === undefined) issue('from', 'Required for playback.');
    if (body.to === undefined) issue('to', 'Required for playback.');
    if (body.from !== undefined && body.to !== undefined) {
      if (Date.parse(body.to) <= Date.parse(body.from)) issue('to', 'Must be after `from`.');
    }
  });
export type StreamTicketRequest = z.infer<typeof streamTicketRequestSchema>;

/**
 * A ticket to watch one camera. `url` is the gateway playlist address: it holds a random path, never a camera or
 * recorder address. Send `ticket` as `Authorization: Bearer` on every playlist and segment request. Start playing
 * before `expiresAt`; ask for a new ticket before `sessionEndsAt`. `nativeUrl` is only for a browser that plays HLS
 * by itself and cannot send a header; it carries the ticket in its path.
 */
export const streamTicketSchema = z.object({
  sessionId: z.uuid(),
  protocol: streamProtocolSchema,
  url: webUrl,
  nativeUrl: orNull(webUrl).optional(),
  ticket: z.string().min(1),
  expiresAt: z.iso.datetime(),
  sessionEndsAt: z.iso.datetime(),
});
export type StreamTicket = z.infer<typeof streamTicketSchema>;

// ---- Admin: GET /v1/admin/projects/{projectId}/cameras, PATCH …/cameras/{cameraId} ----

/** A camera as an admin sees it, enabled or not. Still no address or path. */
export const adminCameraSchema = cameraSchema.extend({
  enabled: z.boolean(),
  displayOrder: z.number().int(),
  firstSeenAt: orNull(z.iso.datetime()).optional(),
  lastSeenAt: orNull(z.iso.datetime()).optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
  openSessions: count.optional(),
});
export type AdminCamera = z.infer<typeof adminCameraSchema>;

export const adminCameraListSchema = z.object({ items: z.array(adminCameraSchema) });
export type AdminCameraList = z.infer<typeof adminCameraListSchema>;

/**
 * Body of the admin camera change: the admin-held fields only (name and status belong to the source). At least one
 * field. `null` clears a position or a link. Latitude and longitude go together: both numbers, both null, or
 * neither sent.
 */
export const adminCameraPatchSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    latitude: orNull(z.number().min(-90).max(90)).optional(),
    longitude: orNull(z.number().min(-180).max(180)).optional(),
    headingDeg: orNull(z.number().min(0).lt(360)).optional(),
    buildingId: orNull(lowerUuid).optional(),
    levelId: orNull(lowerUuid).optional(),
    zoneId: orNull(lowerUuid).optional(),
    displayOrder: z.number().int().min(0).max(CAMERA_DISPLAY_ORDER_MAX).optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required.',
  })
  .refine(
    (body) =>
      (body.latitude === undefined && body.longitude === undefined) ||
      (body.latitude === null && body.longitude === null) ||
      (typeof body.latitude === 'number' && typeof body.longitude === 'number'),
    { path: ['longitude'], message: 'Latitude and longitude go together.' },
  );
export type AdminCameraPatch = z.infer<typeof adminCameraPatchSchema>;

// ---- Internal routes for the media gateway (private listener, shared secret) ----

/**
 * Body of POST /internal/media/authorize: the gateway asks whether a request may read a camera path. The exact
 * request shape follows the media server chosen in task P2-16, so this is the shape of the proposal, not a fixed one.
 */
export const mediaAuthorizeRequestSchema = z.object({
  /** The gateway path being read. */
  path: z.string().min(1).max(600),
  action: z.enum(MEDIA_AUTHORIZE_ACTIONS),
  ticket: z.string().min(1).max(600),
  clientIp: z.string().max(100).optional(),
});
export type MediaAuthorizeRequest = z.infer<typeof mediaAuthorizeRequestSchema>;

/** The 200 answer of the authorize route. A refusal is a 401 with no reason. */
export const mediaAuthorizeAllowSchema = z.object({
  allow: z.literal(true),
  allowUntil: z.iso.datetime(),
});
export type MediaAuthorizeAllow = z.infer<typeof mediaAuthorizeAllowSchema>;

/**
 * GET /internal/media/paths: one item per enabled camera, its random `gatewayPath` and its `streamRef` (recorder
 * reference and channel). No address and no password: the gateway joins these with its own secrets. This is the
 * only answer that carries a `streamRef`, and it is never served on a public route.
 */
export const mediaPathListSchema = z.object({
  generatedAt: z.iso.datetime(),
  items: z.array(z.object({ gatewayPath: z.string().min(1), streamRef: z.looseObject({}) })),
});
export type MediaPathList = z.infer<typeof mediaPathListSchema>;
