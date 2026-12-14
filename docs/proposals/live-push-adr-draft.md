# 0017 · Live push: connection proof, revocation outbox and hint-only messages

> **Deferred (Ahmed 2026-12-14, ADR 0017).** Phase 1 ships the 60 s refresh instead (S4-06). This plan is kept for when push is built (before scaling past the pilot, or in phase 2). Before reviving it: its ADR becomes a new number (0017 is now the refresh decision), its migration takes the next free number, and its open questions (written as Q103 to Q105) take the next free numbers.

- **Status:** proposed. Accepted when Ahmed merges task S4-02a (plan `docs/sprints/S4-live-push.md`). Implements ADR 0008 item 5 and amends it on three points (`summary.updated`, the `portfolio` and `admins` groups, `sync.status`).
- **Date:** 2026-12-14
- **Deciders:** Ahmed (to accept), with the architect agent

## Context
- **ADR 0008 item 5** keeps Azure Web PubSub with slim messages and server-side joins. `POST /v1/live/token` gives a token with no group-join roles. `POST /v1/live/subscriptions` checks permission and scope, then the server adds the connection to `project:{id}`. An access change closes the affected connections. Four things were left open:
  1. **Who owns a connection id?** `docs/08` §4: "The API must confirm that the `connectionId` belongs to the calling user ... settled in S4-02 with the security-reviewer." Web PubSub has no REST call that returns the user of a connection. Without a check, user A (in scope for project X) could add user B's connection to `project:X`, so B would receive X's messages. A could also remove B's connection from its groups.
  2. **What drives the closing?** `docs/08` §2a requires the closing to be driven by the `NOTIFY nexus_access` listener or an outbox, not only by the in-process `AccessChangedBus`. It must also cover a change made by another API instance, a migration or manual SQL. A project retired by the worker (D21-06f) must close its group too, and the worker has no bus. `NOTIFY` alone is lost when no listener hears it: during an API restart, a database failover, or while the listener is unproven.
  3. **`summary.updated` as written cannot be built safely.** ADR 0008 and `docs/10` make it carry the Box 2 and Box 3 objects. The Box 3 object (`energy/summary`) holds parameter values for up to 200 assets, which goes against ADR 0008's own "no parameter values" rule and its size goal. Building it in the worker would copy the API's summary logic (location privacy, energy categories, caps, freshness thresholds) into a second process that must then stay in step with the API.
  4. **`sync.status`, `portfolio` and `admins`** have no defined publisher or initial state. If the worker is down it cannot announce that it is down, and a client that connects later never learns the current state.
- **No Azure yet.** `infra/` is empty and S0-02 waits for Azure access, so S4 must be built and tested without Web PubSub.
- **Entra-side removal.** Disabling a person in Entra is not seen by Nexus (ADR 0008: no Graph). REST stops when their token expires (about 60 to 90 minutes). A live connection that is already open has no expiry of its own.
- **Numbers.** Status and position come from the asset-state job every 60 s (Q54). Values come from the 60 s bulk poll (ADR 0010). R-22 asks for a change on screen within about 2 poll intervals. Users: under 500 now, 5,000 by design. Web PubSub Standard: 1,000 connections per unit, 1 MB per message.

## Decision
Live push carries **identity-free hints and DATOMS status and position changes only**. Joins need a **proof that the caller owns the connection**. Every access reduction is written to a **database outbox by triggers**, and the API turns it into closed connections.

1. **Messages (version 1, `packages/shared/src/live/`).** Every message has the envelope `{ v: 1, type, projectId, at }` and is checked with zod on both sides.
   - `asset.updated` `{ changes[] }`. Each change is `{ assetId }` plus either or both of:
     - the status group `statusSourceValue`, `statusDisplay`, `statusSince`;
     - the position group `latitude`, `longitude`, `locationAt`.

     These are the field names of `GET /v1/projects/{id}/assets`, so the client can patch its cached list. Only physical assets (ADR 0009) of a non-retired project are included, and only those whose status or position changed in that asset-state run. A position is included only when `isLocationShown` allows it (Q55, Q71). `statusDisplay` comes from `telemetry.status_map` (`unknown` when the label is not mapped). A message holds at most 200 changes and at most 64 KiB; larger change sets are split.
   - `values.updated` `{}` (envelope only). The poll wrote at least one new packet for the project (any `kind`). It is a hint: the boxes, an open side panel and an open device card fetch again.
   - `live.proof` (sent to one connection, never to a group): see item 4.
   - **`summary.updated` is not sent** (amends ADR 0008). The boxes fetch again on `asset.updated` and `values.updated`. While the page is open, a safety refetch every 5 minutes also keeps the time-based freshness labels right when no data arrives (ADR 0013).
   - No parameter values in any message. `event.created` follows ADR 0015 §9 (group `project-events:{id}`, task D21-04f).
2. **Groups.**
   - Phase 1 has one group kind: `project:{id}`. Joining needs `project.read` **and** `asset.read`, the project in the caller's scope, and the project not retired.
   - **`portfolio`, `admins` and `sync.status` are deferred** (amends ADR 0008 and `docs/10`). They come back only with a task that defines who publishes them and how a new client learns the current state.
   - The worker's publisher can address project groups only (`projectGroup(id)`), and a test fails if any code sends to another group.
3. **Token.**
   - `POST /v1/live/token` returns a client access URL with `userId = access.app_user.id`, no roles, no groups, valid for 60 minutes. It identifies the user and carries no scope.
   - The URL is never logged or stored by the browser outside memory.
4. **Connection proof.** Web PubSub delivers a message sent to a connection only to that connection, so the API proves ownership through the connection itself:
   - **Step 1.** After `connected`, the client calls `POST /v1/live/connections { connectionId, nonce }`. The answer is always 202, whether or not the connection exists.
   - **Step 2.** The API sends `live.proof { nonce, proof, expiresAt }` to that connection only. The proof is `v1.<expiresAt>.<HMAC-SHA256(key, "v1|hub|connectionId|userId|nonce|expiresAt")>`, valid for 12 hours.
   - **Step 3.** Every subscribe or unsubscribe call carries `{ connectionId, nonce, proof }`. The API checks it with a constant-time compare against the **caller's** user id.
   - **Why it holds.** A proof made for another user's connection reaches only that user's client. That client ignores it, because the nonce is not one it asked for, and could not use it anyway, because the proof is bound to the other user's id.
   - **The key.** `LIVE_PROOF_KEYS` (one or more keys of at least 32 bytes; the first signs, all verify, so a key can be rotated) comes only from Key Vault or the local `.env`.
5. **Joining.**
   - Scope is read **fresh from the database** for each subscribe call, not from the 5-minute access cache.
   - The API adds the connection, **then reads the scope again** and removes the connection from any project no longer in scope. This closes the race with a revocation that commits during the call.
   - Ids that are out of scope, unknown or retired are dropped silently (`docs/10`). At most 20 project ids per call.
6. **Revocation outbox.**
   - Migration 0022 adds `access.live_revocation (kind user|project|all, user_id, project_id, ...)`.
   - It is filled by a `SECURITY DEFINER` trigger function on every change that can **reduce** access:
     - `user_role`, `group_role`, `project_access`, `role`, `role_permission`, `permission`: update, delete, truncate;
     - `app_user`: `is_active` set to false, or a delete;
     - `core.project`: `retired_at` set. This covers worker retirements (D21-06f).
   - **Which kind.** A user grant, a direct role or the active flag queues `user`. A group grant queues `project`. Group mappings, roles and permissions queue `all`.
   - Each row also sends `NOTIFY nexus_live`.
   - **The API processor.** Every API instance runs it, through the existing proven `LISTEN` connection. It wakes on the notification, every 30 s, and whenever the listener is proven again. It claims rows with `FOR UPDATE SKIP LOCKED` and a lease, merges them (any `all` becomes one hub-wide close; otherwise one close per user and per project group), calls Web PubSub, and marks the rows processed.
   - Failures are retried. A row pending for more than 60 s raises an alert. Rows are never deleted (they are few, and they are a record of the closes).
   - The in-process `AccessChangedBus` is removed: it has no other subscriber.
7. **Idle close (Entra-side removal).**
   - Every 5 minutes one API instance (advisory lock) closes the live connections of users whose `last_seen_at` passed `LIVE_IDLE_CLOSE_MINUTES` (default 70) since the last check.
   - An open live page always makes API calls: hint refetches, plus the 5-minute safety refetch. So only a client whose token can no longer be refreshed goes quiet, and a person disabled in Entra stops receiving within about 75 minutes, the same bound as REST (Q105).
8. **Client.**
   - It uses `@azure/web-pubsub-client` with the plain JSON subprotocol (`json.webpubsub.azure.v1`), not the reliable one. Any drop then gives a new connection id, which must be proven and subscribed again through the scope check.
   - After a reconnect it fetches the project's queries again.
   - A close by the server is followed by a reconnect after a random wait of 0 to 10 s, so a hub-wide close does not bring every client back at once.
   - After 60 s without a working subscription, the project page polls every 60 s until push works again.
   - The mode comes from `GET /v1/config` `live.mode` (`pubsub` | `poll`, the API's `LIVE_MODE`). The web needs no build-time variable.
   - The connection opens when the first live screen opens (project page, device card) and closes 2 minutes after the last one closes. Sign-out closes it at once.
9. **Auth to Web PubSub.**
   - In Azure, the API and the worker use their **managed identities** (`@azure/identity`), and local auth (access keys) is turned off on the resource. So there is no Web PubSub secret.
   - The hub has **no event handlers**: clients cannot send to the server or to groups.
   - `WEB_PUBSUB_CONNECTION_STRING` is accepted only when `APP_ENV=local` and the endpoint host is loopback, for the local hub (item 10).
10. **Without Azure.**
    - **Unit and integration tests** use an in-process `FakeLiveHub` (`packages/testing`): server operations plus simulated client connections, no sockets.
    - **Local development and the real-API browser tests** use a dev-only local hub process (`packages/testing`, TypeScript, the `ws` package). It binds to `127.0.0.1` only and speaks the subset of the Web PubSub REST and JSON client protocol that the two Azure SDKs use. So the same adapter code runs locally and in Azure; only the credential differs.
    - The subset is checked against the real service in the dev environment once Azure exists (QA plan).
    - `LIVE_MODE=poll` stays the default for local development.
11. **Publishing never harms a job.**
    - The worker publishes after the job's database commit, best effort: one try per message, 5 s per call, at most 8 calls at a time.
    - A failure is counted (`sync_run.details.live`, metric `nexus.live.publish_failed`), never thrown.
    - Only the leader publishes. Nothing in the live path calls DATOMS or asks the worker for work (hard rule 4).

## Options considered
| Option | Pros | Cons |
|---|---|---|
| **Connection ownership** | | |
| (a) HMAC proof sent to the connection (chosen) | Stateless across API replicas; uses only connection-level operations; no inbound webhook | One more request per connection; a new secret (`LIVE_PROOF_KEYS`) |
| (b) `connected` event handler (webhook to the API) and a connection table | The way Azure documents it; gives a connection registry | A public webhook endpoint to secure (abuse-protection handshake, signature or managed identity auth); a table to keep and clean; harder to fake locally |
| (c) `addUserToGroup(userId)` instead of connections | No proof needed | All of a user's tabs share groups (leaving one tab removes the others); how membership carries over to later connections is not something we can rely on here |
| (d) Groups inside the client token (short lifetime) | Simplest client | A revoked user can reuse a saved URL until it expires: the gap ADR 0008 closed |
| **Revocation trigger** | | |
| (e) In-process `AccessChangedBus` only | Exists today | Misses other instances, SQL changes and worker retirements (`08` §2a) |
| (f) `NOTIFY` only | Immediate, no table | Lost when no listener hears it; a hub-wide close on every listener restart would cause reconnect storms on each scale-out |
| (g) Trigger-fed outbox + `NOTIFY` wake-up (chosen) | Durable; covers every writer; merges closes; no storms | One table, one trigger function, one processor |
| **Box figures** | | |
| (h) `summary.updated` with the box objects (ADR 0008 as written) | No refetch | Parameter values in messages; large messages; summary logic copied into the worker |
| (i) Hints, refetch from the API (chosen) | One source of truth for the boxes; small messages | About 2 to 4 extra API reads per open page per minute (`12` estimate) |
| **Local and test** | | |
| (j) Poll only locally, fakes in tests | Least work | Nobody sees push before Azure exists; no end-to-end browser test |
| (k) Microsoft's Web PubSub local emulator | Official | Needs the .NET SDK on developer machines (`scripts/pg-local.ps1` exists because machines are locked down); preview tool |
| (l) Own in-process fake plus a small local hub (chosen) | TypeScript only; real SDKs exercised locally and in e2e | About 300 to 400 lines to keep in step with the protocol (checked against Azure in dev) |

## Consequences
- **Docs changed with the tasks:**
  - `03` §2, §4.2, §4.3, §4.4: flows, the proof, the outbox, the failure rows;
  - `04`: environment variables `LIVE_PROOF_KEYS`, `LIVE_IDLE_CLOSE_MINUTES`, `LIVE_RATE_LIMIT_PER_MINUTE`, `WEB_PUBSUB_CONNECTION_STRING` (local only), `LIVE_HUB_PORT`; `ws` as a dev dependency; `LIVE_MODE` no longer read by the web;
  - `05`: API `modules/live/`, worker `publish/`, web `live/`, `packages/testing/src/live/`;
  - `06`: `access.live_revocation`, its triggers and grants;
  - `08` §2a and §4: the proof, the outbox, idle close, the bus removed;
  - `10`: live endpoints, `/config` `live.mode`, the message format, `summary.updated`, `sync.status`, `portfolio` and `admins` deferred;
  - `11`: live updates, project page, device card;
  - `12`: message and refetch estimates;
  - `14`: checklist;
  - runbook: revocation alert, local hub, Web PubSub down.
- **Easier:** the box logic has one home (the API). Every access reduction from any writer closes connections. S4 can be built and shown with no Azure.
- **Harder:**
  - A new secret to rotate (`LIVE_PROOF_KEYS`, runbook every 90 days like the others).
  - The local hub must follow the protocol subset the SDKs use.
  - API read load grows with open project pages, by about 2 to 4 requests per page per minute. This is covered by the N-04 load test (S8).
- **To watch:**
  - Hub-wide closes (`kind = all`) after group-mapping or permission changes make every client reconnect within about 10 s. This is fine at 1,000 connections; at 5,000, consider re-checking subscriptions instead (needs a connection registry, a new ADR).
  - Web PubSub outbound messages are about 2 per subscribed connection per minute (`12`).
  - The idle-close bound is Q105.
- **To reverse:**
  - Box figures in messages again: a new ADR, plus a shared summary module used by both processes.
  - The `connected` webhook instead of the proof: a new ADR. The subscribe endpoint keeps its body, minus `nonce` and `proof`.
  - `sync.status` and `portfolio`: a later task, with an amendment to this ADR.
