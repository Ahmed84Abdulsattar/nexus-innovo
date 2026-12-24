# 0019 · CCTV through a media gateway: a fourth deployable, short tickets, no stored video

- **Status:** Proposed. Revised 2026-12-22 after the plan review (orchestrator answers S12, S13, S15, S22, N1).
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** the "Architecture" list in CLAUDE.md and `docs/03-architecture.md` section 2 (three deployables become four). ADR 0001 stands: this is not a microservice split of our code.
- **Details:** `docs/proposals/phase2/03-data-sources-skadai-hikvision-biometric-materials.md`, `04-security-and-privacy.md`, `05-architecture.md` sections 5.3, 6, 7.6, 8.9, 9.3, 9.7, 10.3, 11.5, 12.5.

## Context

- Management asked for CCTV from the sites' Hikvision systems in the project page.
- Cameras speak RTSP. Browsers cannot play RTSP. Recorders sit on a site network and must never be reachable from the internet.
- The API and the worker are request and job processes. Neither should hold long video connections, and Azure Container Apps ingress carries HTTP only, not UDP.
- Ahmed, 2026-12-22: legal is fine and viewers in project scope may watch. The safety rules stay: video only through our gateway, tickets, an audit row per ticket, no recording copies in Nexus, the recorder never on the internet. Licences will be bought, so the gateway product is chosen on fit.
- Hard rule 4: user count must not change the load on a source.

## Decision

1. **A media gateway is the one new deployable**, `apps/media-gateway`. It is a pinned media server image plus a small path agent. It pulls RTSP from the recorder over a private path and serves HLS over HTTPS. It does not transcode, record or store. It has no database access. It holds only the recorder credentials and the hook secret.
2. **It is the only process that talks to a recorder for video.** The worker reads the camera list through a `CameraConnector` (ADR 0020). The API and the browser never see a camera address, channel or credential.
3. **Per site, for every project.** A recorder or a HikCentral region is mapped to a Nexus project by an admin, never in code.
4. **H.264 sub-streams only, on demand.** The gateway pulls a camera only while somebody watches, and pulls it once however many watch. A camera whose sub-stream is not H.264 is not enabled. There is no main-stream option.
5. **Tickets.** `POST /v1/projects/{projectId}/cameras/{cameraId}/stream-tickets` checks the flag, `cctv.view`, the project scope, that the camera is enabled, and the caps. It writes a `media.stream_session` row and the audit row `cctv.stream_started` in one transaction. No audit row means no ticket. A ticket must be used within 60 seconds and opens a session of at most 10 minutes. The web renews before the end.
6. **The stream ticket is opaque.** It is 256 random bits. Only its SHA-256 is stored, in the session row. There is no signature and no signing key. The model ticket of ADR 0018 is an HMAC with a plain secret. Neither needs a Key Vault key operation.
7. **The gateway asks the API** on an internal route (`POST /internal/media/authorize`) whether a request may read a path. The API looks the ticket's hash up. So a session can be revoked: when a user loses access, when an admin disables a camera, or when the flag goes off.
8. **The internal routes use a shared secret on a private listener**, the same way on the laptop and in Azure. They are not in the public ingress. The secret comes from Key Vault or the environment.
9. **The API caches an authorize answer for 5 seconds per session.** A revoked session stops within about 5 seconds plus one segment. Without the cache, every segment request would be a database query.
10. **Start-up check.** The API refuses to start with a missing or short ticket secret or hook secret unless `APP_ENV` is `local` or `test`. The check uses `APP_ENV`, never `NODE_ENV`.
11. **Caps** are settings: 4 sessions per user, 10 viewers per camera, 20 tickets per user per minute.
12. **A camera is off until an admin enables it** (`media.camera.enabled`). The admin also places it on the map and sets its level and zone.
13. **No snapshots, no recording, no download, no camera control.** Playback of the recorder's own recordings is in the contract and switched off (`cctv.playback_enabled = false`).
14. **Never fake video.** The player shows "LIVE" only while segments arrive. A failure shows an error and a retry. No sample or looped video is ever shown to a user.
15. **The flag `project.cctv` waits for one thing: a private network path from a site recorder to the gateway.** In production that is a site-to-site VPN, an outbound agent on site, or a path through an HQ HikCentral. For the laptop demo it is the laptop being able to reach the recorder.
16. **MediaMTX is the candidate product.** The spike (task P2-16) proves the ticket and session mechanism and the iPhone fallback, and scores Wowza Streaming Engine and Ant Media Server Enterprise on the same checklist. A licensed server is chosen if it is clearly better.
17. **For the mid-January demo, CCTV is a stretch, not a promise.** It is built after the demo-critical parts unless real access arrives early.

## Options considered

| Option | Why not, or why |
|---|---|
| **Our own gateway, HLS, tickets from the API** | **Chosen.** One place for access, audit and revocation. The recorder stays private. |
| Embed the vendor's web player or Hik-Connect cloud links | No Nexus access check, no audit, vendor accounts for every viewer, and video leaves through the vendor's cloud. |
| Let the browser reach the recorder through a VPN | Every viewer device on the site network. No audit. |
| Put video through the API process | Long connections in a request process. One slow viewer hurts the whole API. |
| WebRTC first | Lower delay, but it needs UDP, which Container Apps ingress does not carry. HLS first; WebRTC can be added later behind the same ticket. |
| Transcode H.265 in the gateway | Heavy CPU for every stream. Ask the installer for H.264 sub-streams instead. |
| Store snapshots for the camera tiles | A stored picture of people on site is a recording copy. Refused. |
| A signed (JWT) stream ticket with a Key Vault key | A key operation per ticket, and the gateway must still ask the API to allow revocation. The random ticket is simpler and can be revoked. |
| The gateway's managed identity for the hook | Works only in Azure. The laptop would run a different, untested path. |

## Consequences

- CLAUDE.md and `docs/03` name four deployables. `infra/modules/mediaGateway.bicep` and a third Container App are added in the hosting stage.
- New schema `media` (migration `0032_media`): `media.camera`, and `media.stream_session` with monthly partitions and real deletion after 90 days. The audit log keeps the long record.
- The same migration grants `cctv.view` to `leadership`, `project_manager`, `site_user` and `viewer` (ADR 0022).
- Two plain secrets, the ticket secret and the hook secret. Two values of each are accepted at once, so they can be rotated without an outage.
- A security review of the ticket design and the gateway image is needed before the flag is turned on anywhere.
- To get from outside: a view-only recorder account, H.264 sub-streams, and the network path. Possibly to buy: HikCentral Professional with its OpenAPI, the site end of a VPN, a media server licence, a Docker Desktop licence for the demo laptop.
- Delay is a few seconds (HLS). That is fine for monitoring and is said in the UI guide.
- iPhone Safari plays HLS by itself and cannot send a header. The fallback carries the same ticket as the first path segment, with `Referrer-Policy: no-referrer` and no path logging. It is proved in the spike before it is offered.
- Not verified yet: the exact MediaMTX mechanism for "60 seconds to start, 10 minutes to watch", and the iPhone fallback. The API contract does not depend on which mechanism is used.
