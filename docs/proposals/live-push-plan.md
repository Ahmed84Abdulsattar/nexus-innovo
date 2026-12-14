# S4-02 and S4-06 · Live push and live pins and boxes: build plan

> **Deferred (Ahmed 2026-12-14, ADR 0017).** Phase 1 ships the 60 s refresh instead (S4-06). This plan is kept for when push is built (before scaling past the pilot, or in phase 2). Before reviving it: its ADR becomes a new number (0017 is now the refresh decision), its migration takes the next free number, and its open questions (written as Q103 to Q105) take the next free numbers.

- **Planned by:** architect agent, 2026-12-14.
- **Backlog tasks:**
  - **S4-02** "Live push: status changes sent to open browsers (Web PubSub)". Backend, estimate 2 days. Acceptance: "Pin colour changes without refresh; a user whose project access is removed stops receiving that project's messages at once; nothing project-specific is sent to the portfolio group".
  - **S4-06** "Live updates on pins and boxes (WebSocket)". Frontend, estimate 1 day. Acceptance: "Update visible within a minute".
- **Decision record:** ADR 0008 item 5 already decides Web PubSub, slim messages, server-side joins and closing on access change. A new **ADR 0017** (draft next to this file, written by task S4-02a) settles what ADR 0008 left open and amends it on three points. **Read ADR 0008, then ADR 0017 first.** This file splits the work into tasks.
  - Settled: the connection proof, the revocation outbox, idle close, how to run without Azure.
  - Amended: `summary.updated` is not sent; `portfolio`, `admins` and `sync.status` are deferred.
  - The number 0017 is provisional: it is the next free number on `main`. Check the other branches before merging.
- **Inputs:**
  - Rules: `CLAUDE.md`; ADRs 0004, 0005, 0008, 0009, 0010, 0012 (D21-06 amendment), 0013, 0014, 0015 §9.
  - Docs: `02` (R-03, R-21, R-22, R-60, N-03, N-04, N-06, N-07), `03` §2, §4.2 to §4.4, `04`, `05`, `06`, `07` §5, `08` §2, §2a, §4, §5, `09` §4, `10` (live rows, message format), `11` (project page, device card, live updates, states), `12`, `14`.
  - Code read for this plan (main `5ac986b`):
    - worker: `apps/worker/src/state/asset-state.ts`, `jobs/asset-state.job.ts`, `jobs/live-poll.job.ts`, `poll/live-poller.ts`;
    - API: `apps/api/src/common/auth/{access-change-listener,access-context,decorators}.ts`, `modules/admin-access/access-changed.ts`;
    - schema: `db/schema.sql` (`access.notify_access_change`, `telemetry.status_map`);
    - web: `apps/web/src/api/queries/useProjectLive.ts`, `app/queryClient.ts`, `components/map/{types.ts,arcgis/factory.ts}`, `playwright.api.config.ts`.
  - Backlog: S4-02, S4-06, S0-02, S7-02, D21-04f, D21-06f; questions Q19, Q20, Q54, Q55, Q71.
- **Base:** local `main` at `5ac986b`. Migrations 0018 to 0021 are taken (other branches, D21-06 0020, Q64 0021), so this plan uses **migration `0022`**. If a lower number is still unmerged when 0022 is ready, keep 0022 (the runner accepts a gap).
- **Effort scale:** XS under half a day, S about 1 day, M 2 to 3 days, L 4 to 6 days.
- **Rules for every task:**
  - One PR per row. The branch and the PR title start with the task ID (for example `S4-02e live api`).
  - Definition of done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
  - The task's docs, `db/schema.sql` and OpenAPI change in the same PR (CLAUDE.md rule 11).
  - `pnpm db:check` passes whenever a migration is involved.

## 1. Goal and scope

**Goal.** An open project page shows DATOMS status and position changes on its pins, and fresh numbers in its boxes, without a reload, within about 2 poll intervals of DATOMS (R-22, N-03). Push never adds a DATOMS call (rule 4, N-07). Push never sends anything to someone who may not see it, including in the seconds after an admin removes their access (R-03, R-60).

**In (phase 1; data from DATOMS, Entra ID and ArcGIS only):**
- **Shared contract (`packages/shared/src/live/`):** message schemas v1, group names, limits, endpoint DTOs, `sync_run.details.live`.
- **Database (migration 0022):** the revocation outbox `access.live_revocation`, its trigger function on the access tables and on `core.project.retired_at`, grants.
- **API module `live`:**
  - `POST /v1/live/token`;
  - `POST /v1/live/connections` (connection proof);
  - `POST /v1/live/subscriptions` and `POST /v1/live/subscriptions/remove`;
  - `GET /v1/config` gains `live.mode`;
  - the revocation processor, idle close, rate limits, OpenAPI.
- **Worker `publish/`:**
  - `asset.updated` after the asset-state job;
  - `values.updated` after the live poll;
  - chunking, best-effort sending, counts in `sync_run`.
- **Test doubles and local hub (`packages/testing`):** an in-process `FakeLiveHub`, and a dev-only local hub process so push works on a laptop and in the real-API browser tests without Azure.
- **Infra (blocked on Azure access, S0-02):** the Web PubSub resource and hub, managed identity roles, the proof key in Key Vault, CSP `connect-src`.
- **Web:**
  - `LiveProvider`, the client wrapper, the proof handshake, subscribe and leave, reconnect, fallback to polling, a "Live" indicator;
  - pins patched from `asset.updated`;
  - boxes, side panel and device card refetched on the hints;
  - a 5-minute safety refetch;
  - the 2D pulse (waits for Q19).

**Out of scope / later** (pointer: `docs/13-roadmap-future.md`; none of these block or are blocked by this plan):
- **`sync.status`, the `portfolio` and `admins` groups and the "data delayed" banner** (`11` states). Deferred by ADR 0017 until a task defines who publishes the state (the worker cannot announce its own outage) and how a new client learns the current state. Proposed home: S8-02 (monitoring and alerts). Until then nothing is ever sent to `portfolio`, and a test keeps it so.
- **`event.created`** to `project-events:{id}`: D21-04f (ADR 0015 §9), which depends on this plan. The subscribe endpoint is built so that a second group kind with its own permission (`events.read`) is one more rule, not a redesign.
- **`data_issue.created`** (ADR 0016 item 8): later, through the same server-side joins.
- **Live hints on the equipment table and the energy page.** They keep their 60 s polling (`ENERGY_REFRESH_MS`).
- **Pushing changes of admin mappings** (`status_map`, privacy settings): the pages pick them up at their next refetch (at most 5 minutes).
- **The reliable Web PubSub subprotocol**, a connection registry, re-checking subscriptions instead of closing them: only with a new ADR (ADR 0017 "To watch").
- **Below-60 s freshness.** Needs DATOMS streaming or webhooks (Q6, ADR 0004).
- **A load test with 1,000 real WebSocket clients:** S8 load test (`12` §4), once Azure exists.
- **A constant blink of the pins:** only if Q19 says so (task S4-06c builds the documented 10 s pulse, or waits).

## 2. Design

### 2.1 What triggers a message

| Message | Sent by | When | To | Content |
|---|---|---|---|---|
| `asset.updated` | worker, asset-state job (every 60 s, Q54; leader only) | After the run's writes commit, when at least one physical asset of a non-retired project changed status or position in this run | `project:{id}` of the asset's **current** project (`core.asset.project_id`), read at publish time | The changed fields only. A status change: `statusSourceValue` as stored, `statusDisplay` from `telemetry.status_map` (else `unknown`), `statusSince`. A position change: `latitude`, `longitude`, `locationAt`, and only when `isLocationShown` allows it (the job already writes only allowed positions; the publisher checks again with the same settings object). |
| `values.updated` | worker, live poll (every 60 s × slow-down, ADR 0006; leader only) | After the tick, for each non-retired project with at least one asset (any `kind`) whose `latest_packet` the tick replaced | `project:{id}` | Envelope only |
| `live.proof` | API | After `POST /v1/live/connections` | That one connection (`sendToConnection`) | `{ nonce, proof, expiresAt }` |

- **Not sent:**
  - `summary.updated` (ADR 0017 item 1: the boxes refetch on the two hints).
  - `sync.status` (deferred).
  - `event.created` (D21-04f).
- **No message is ever sent because a user connected, subscribed or reconnected.** Publishing is driven only by the worker's own jobs, so the DATOMS call volume does not depend on users (rule 4).
- **Unassigned assets** (`project_id` NULL), **retired assets** and **retired projects** produce no message. `site_metric` assets produce `values.updated` (Box 3 shows them) but never `asset.updated` (they have no pin, ADR 0009).
- **An asset moved between projects:** messages follow the current project at publish time. A change observed just before a move and published just after goes to the new project, whose users are entitled to the asset's live state (`08` §4: live state follows the current project). The old project's page drops the pin at its next refetch.

### 2.2 Message shapes (v1, `packages/shared/src/live/messages.ts`)

```jsonc
// envelope of every message
{ "v": 1, "type": "asset.updated", "projectId": "uuid", "at": "2026-12-14T07:01:00.000Z", /* type fields */ }

// asset.updated: at most 200 changes and 64 KiB per message; larger sets are split into more messages
{ "v": 1, "type": "asset.updated", "projectId": "…", "at": "…",
  "changes": [
    { "assetId": "uuid",
      "statusSourceValue": "running", "statusDisplay": "running", "statusSince": "2026-12-14T07:00:12Z" },
    { "assetId": "uuid",
      "latitude": 25.123456, "longitude": 55.123456, "locationAt": "2026-12-14T07:00:12Z" }
  ] }

// values.updated
{ "v": 1, "type": "values.updated", "projectId": "…", "at": "…" }

// live.proof (to one connection only)
{ "v": 1, "type": "live.proof", "nonce": "…", "proof": "v1.<expiresAt>.<base64url hmac>", "expiresAt": "…" }
```

- **Field names are those of `GET /v1/projects/{id}/assets`,** so the client patches its cached items by spreading a change. The status trio and the position trio each appear complete or not at all (zod refine). A change has at least one of them.
- **Limits** (`packages/shared/src/live/limits.ts`; technical limits, not data):

  | Limit | Value | Why |
  |---|---|---|
  | Changes per message | 200 | `10` "at most 200" |
  | Message size | 64 KiB | "well under 1 MB" (ADR 0008) |
  | Project ids per subscribe call | 20 | |
  | Proof lifetime | 12 h | |

- **`at`** is the time the job started (as in `sync_run.started_at`). `statusSince` and `locationAt` are the stored `since` and `observed_at` values, the time Nexus observed the change ("observed by Nexus", ADR 0007).
- **Unknown versions or types** are dropped by the client and counted (forward compatible).
- **`asset.updated` carries a position** only under the location rule. A message never carries parameter values, names, nameplate fields, user data or anything about another project.

### 2.3 Groups

| Group | Joined by | Rule (checked by the API) | Messages |
|---|---|---|---|
| `project:{projectId}` | `POST /v1/live/subscriptions` only | The caller holds `project.read` **and** `asset.read`; the project is in the caller's scope (`access.user_project_ids` or all projects) and not retired. Read **fresh** from the database for each call, not from the 5-minute cache. | `asset.updated`, `values.updated` |
| `project-events:{projectId}` | later (D21-04f) | as above plus `events.read` | `event.created` |
| `portfolio`, `admins` | not built (ADR 0017) | — | — |

- **`asset.read` is required** because `asset.updated` carries what `GET /projects/{id}/assets` (`asset.read`) returns. Every seeded role holds both keys. A role without `asset.read` would get no push and its pages fall back to polling: stated in `10` and `08`.
- **The worker's publisher has one method, `sendToProject(projectId, message)`,** built on `projectGroup(id)`. No code path can name another group (unit test plus a grep test for `'portfolio'` in `apps/worker/src` and `apps/api/src/modules/live`). This is how "nothing project-specific is sent to the portfolio group" is enforced: nothing at all is sent there.

### 2.4 Token, connection proof and subscribing

```mermaid
sequenceDiagram
  participant B as Browser (LiveProvider)
  participant A as API (live module)
  participant P as Web PubSub (hub nexus)
  B->>A: POST /v1/live/token (Entra JWT)
  A->>P: client access token for userId = app_user.id, roles [], groups [], 60 min
  A-->>B: { url, expiresAt } (no scope inside)
  B->>P: connect (json.webpubsub.azure.v1)
  P-->>B: system/connected { connectionId }
  B->>A: POST /v1/live/connections { connectionId, nonce }
  A->>P: sendToConnection(connectionId, live.proof { nonce, proof })
  A-->>B: 202 {} (the same whether the connection exists or not)
  P-->>B: live.proof (only the real owner receives it; nonce must match)
  B->>A: POST /v1/live/subscriptions { connectionId, nonce, proof, projectIds }
  A->>A: verify proof for THIS caller; fresh scope read per project
  A->>P: addConnectionToGroup(project:{id}, connectionId) for allowed ids
  A->>A: read scope again; remove any id no longer allowed
  A-->>B: { projectIds: joined }
```

- **How the token gets project scope: it does not.** The client access URL names the user (`userId = access.app_user.id`) and has **no roles and no groups**, so the client can neither join nor send. It lives 60 minutes (`08` §4). Scope is applied only at join time, on the server. That is why the token's lifetime never affects what a user sees, and why revocation works by closing connections rather than by waiting for tokens to expire (ADR 0008).
- **Proof** (ADR 0017 item 4): `v1.<expiresAt unix>.<base64url(HMAC-SHA256(key, "v1|" + hub + "|" + connectionId + "|" + userId + "|" + nonce + "|" + expiresAt))>`.
  - It is checked with `timingSafeEqual` against every configured key.
  - Bad, expired or another user's proof gives **403** with the fixed detail "Live connection not verified." The client then requests a new proof once and otherwise reconnects.
  - The nonce is 16 to 64 base64url characters, made by the client per request. The client accepts only a `live.proof` whose nonce it is waiting for.
- **Connection gone** (`addConnectionToGroup` answers 404, for example after a close): **409** `code: live_connection_gone` (a new `PROBLEM_CODES` entry). It is the caller's own proven connection, so this reveals nothing about others. The client reconnects.
- **Leaving:** `POST /v1/live/subscriptions/remove` with the same body. The connection is removed from those groups. No scope check is needed: leaving is always allowed for a proven connection. `POST …/remove` follows the existing `/assets/remove` pattern, because many proxies drop a `DELETE` body. The `docs/10` "POST/DELETE" row changes.
- **`LIVE_MODE=poll`:** `/v1/config` says `live.mode: "poll"`. The web never calls the live routes, and they answer **503** with the fixed detail "Live push is off."

### 2.5 Access removed "at once"

- **What counts as removed:** every change that can **reduce** what a user may see. Grants (inserts) never reduce access, so they close nothing; the user picks them up at the next page load.

| Change (any writer: admin API, another instance, migration, manual SQL, the worker) | Outbox row | Close |
|---|---|---|
| `access.project_access` for a user: update or delete | `user` | `closeUserConnections(userId)` |
| `access.project_access` for a group: update or delete | `project` | `closeGroupConnections(project:{id})` |
| `access.user_role`: update or delete | `user` | the user |
| `access.app_user`: `is_active` true → false, or delete | `user` | the user |
| `access.group_role`, `access.role`, `access.role_permission`, `access.permission`: update or delete; any truncate | `all` | `closeAllConnections` (hub) |
| `core.project.retired_at`: NULL → a time (admin retire, or the worker, D21-06f) | `project` | the project group |

- **How it runs:**
  1. A `SECURITY DEFINER` trigger function `access.queue_live_revocation()` inserts the row in the writer's own transaction and calls `pg_notify('nexus_live', '')`. A rolled-back change queues nothing; a committed one always queues.
  2. Every API instance's processor wakes up:
     - on the notification, through the existing proven `LISTEN` connection, which also listens on `nexus_live`;
     - every 30 s;
     - when the listener is proven again after a loss.
  3. It claims up to 100 rows (`FOR UPDATE SKIP LOCKED`, a 30 s lease in `claimed_until`) and merges them:
     - any `all` gives one hub-wide close;
     - otherwise one close per distinct user and per distinct project group.
  4. It calls Web PubSub, then sets `processed_at`.
  5. A failed call increases `attempts`, stores a sanitised `last_error` and is retried at the next wake-up.
- **Why it is "at once":**
  - The close follows the commit within milliseconds while a listener is up, and within 30 s if all are deaf.
  - **No message published after the close reaches the user.** The client reconnects (new connection id) and subscribes again through the fresh scope read, so the removed project is no longer joined. The page's next request for the project answers 404, and the page shows not-found (the `useAccessLoss` pattern).
  - Metric `nexus.live.revocation_pending_seconds` (age of the oldest unprocessed row). Alert above 60 s (added to S8-02's list).
- **The join race** is closed by "add, then read the scope again" (§2.4). A subscribe that read the scope just before a revocation committed either:
  - joined before the close, so the close removes it; or
  - re-reads after the commit and removes itself.
- **Idle close** (ADR 0017 item 7): every 5 minutes, one instance (`pg_try_advisory_xact_lock`) closes the connections of users whose `access.app_user.last_seen_at` crossed `LIVE_IDLE_CLOSE_MINUTES` (default 70) since the last check.
  - An open live page always makes API calls (hint refetches and the 5-minute safety refetch), so only a client that can no longer get a token goes quiet.
  - This bounds a removal in **Entra** (which Nexus does not see) to about 75 minutes, like REST (Q105).
- **`AccessChangedBus`** has no other subscriber and is removed with its `emit` calls (S4-02f). `08` §2a changes.

### 2.6 Reconnect and fallback to polling

| Situation | Client behaviour |
|---|---|
| `/v1/config` `live.mode = "poll"` | No connection. The project page's queries refetch every 60 s (today the page does not refresh at all). |
| First live screen opens (project page or device card) | Connect, prove, subscribe to its project. More screens add their project (reference counted). |
| Last live screen closed | Leave its groups. Disconnect after 2 minutes with no live screen. |
| Network drop / Web PubSub restart | The SDK reconnects with its own backoff. **Any** new connection id is proven and subscribed again, then the open project queries refetch once (messages may have been missed). |
| Server closed the connection (revocation, idle close, hub-wide close) | Reconnect after a random 0 to 10 s wait (spreads a hub-wide close), then as above. Projects no longer in scope are simply not joined; the page's 404 handling takes over. |
| No working subscription for more than 60 s | Fallback: the project queries refetch every 60 s until a subscription works again (`11` "Live updates"). The indicator says "Live updates paused, refreshing every minute". |
| `POST /live/token` answers 401 or 403 | Stop live; the app's normal 401/403 handling applies (the REST calls fail the same way). |
| Sign-out or account change | Disconnect at once and drop live state (`08` §5). |
| Tab hidden | Stay connected. Hints mark the queries stale without fetching (`refetchType: 'none'`). The queries fetch once when the tab is visible again. |
| Hint arrives | Refetch after a random 0 to 2 s wait. The `asset.updated` and `values.updated` of one minute merge into one refetch per query. |
| Nothing arrives | A safety refetch every 5 minutes (`LIVE_SAFETY_REFETCH_MS`) keeps the time-based labels right (stale and "No data for 24 h", ADR 0013) when a whole project stops reporting. |

- **Patching rule (hard rule 1, nothing invented):**
  - A change is applied to a cached asset only when its time is not older than the cached one (`statusSince`, `locationAt`). A late chunk therefore never overwrites a newer refetch.
  - An `assetId` that is not in the cache (for example newly assigned) makes the asset list refetch instead of being added.
  - The client never computes a status, a colour bucket or a freshness label: `statusDisplay` comes from the message, freshness from the API.

### 2.7 Local development and tests without Azure

| Where | What | Notes |
|---|---|---|
| Unit and integration tests (api, worker) | `FakeLiveHub` (`packages/testing/src/live/fake-live-hub.ts`), in process, no sockets | Implements the server port (`LiveTransport`: client URL, add, remove, sendToGroup, sendToConnection, close user, group and all) and gives tests simulated clients (`hub.connect(userId)` → `{ connectionId, received[], closed }`). One hub instance can serve the worker publisher and the API live service in the same test, which is the cross-process path without processes. |
| Web component tests | A fake `LiveClient` (`apps/web/src/test/liveFake.ts`) plus MSW for the four routes | Tests push messages, drops and closes by hand. |
| Local development, real-API browser tests | **Local hub** (`packages/testing/src/live/local-hub/`, started by `pnpm live:hub`, and by `playwright.api.config.ts` as a third web server) | Binds `127.0.0.1` only. Speaks the subset of the Web PubSub REST API and the `json.webpubsub.azure.v1` client protocol that `@azure/web-pubsub` and `@azure/web-pubsub-client` use. The API and worker use the **same Azure SDK adapter** as in the cloud, with `WEB_PUBSUB_CONNECTION_STRING=Endpoint=http://127.0.0.1:<LIVE_HUB_PORT>;AccessKey=<local random>;Version=1.0;`. That variable is accepted only when `APP_ENV=local` and the endpoint host is loopback (the `AUTH_MODE=dev` guard pattern). |
| Default local setting | `LIVE_MODE=poll` (unchanged, `04`) | A developer turns push on with `LIVE_MODE=pubsub` plus the hub. |
| Dev cloud (once Azure exists) | Real Web PubSub, managed identity | The QA smoke run checks the local hub's subset against the real service (§7 item 8). |

## 3. Task table

| Backlog ID | Task | Agent | Files / folders touched | Depends on | Acceptance check | Requirement IDs |
|---|---|---|---|---|---|---|
| **S4-02a** | Docs: ADR 0017, README ADR row, backlog rows for S4-02 and S4-06, scope file row, open questions (no code) | architect | `docs/adr/0017-live-push.md` (new), `docs/00-README.md`, `docs/source/backlog.md`, `docs/scope/api-availability.md`, `docs/open-questions.md` | Ahmed accepts this plan | §9 "S4-02a" edits applied word for word; ADR in the README table; `pnpm lint` (markdown) passes | R-22, R-03, R-60 |
| **S4-02b** | Shared live contract: message schemas v1, `projectGroup()`, limits, endpoint DTOs, `PROBLEM_CODES` `live_connection_gone`, `sync_run.details.live` for `asset_state` and `live_poll`, `/v1/config` `live` DTO | backend-api (architect review: `packages/shared`) | `packages/shared/src/live/{messages,groups,limits,transport,index}.ts` (new), `packages/shared/src/schemas/{live,config,problem-codes}.ts`, `packages/shared/src/sync-run.ts`, `packages/shared/src/index.ts`, `packages/shared/test/live-*.test.ts` | none | Every message type round-trips; a change with half a status or position trio, no field group, more than 200 changes or a message over 64 KiB is refused; unknown `v` or `type` is refused by the strict schema and accepted by the lenient router schema; `projectGroup` refuses a non-UUID; `sync-run` old rows still parse (optional `live`) | R-22, N-06 |
| **S4-02c** | Migration 0022: `access.live_revocation`, `access.queue_live_revocation()` (SECURITY DEFINER, fixed `search_path`), triggers on the access tables and `core.project.retired_at`, grants | database | `db/migrations/0022_live_revocation.sql`, `db/schema.sql`, `db/roles.sql`, `db/src/types.ts` (generated), `db/test/live-revocation.test.ts`, `docs/06` §1, §3, §9 | none | `pnpm db:check` green (0001 to 0022); the trigger truth table of §4 S4-02c passes (each reducing change queues exactly the stated kind; inserts and no-op updates queue nothing; a rolled-back change queues nothing); a worker retire queues `project` with no worker grant on the table; API cannot INSERT or DELETE (42501) and can UPDATE only the processing columns; worker has no privilege (42501) | R-03, R-60, N-06 |
| **S4-02d** | Test doubles and local hub: in-process `FakeLiveHub`, local hub process (WS client protocol subset + REST subset), `pnpm live:hub`, `.env.example` lines | backend-api | `packages/testing/src/live/{fake-live-hub,live-transport-port,index}.ts`, `packages/testing/src/live/local-hub/{server,rest,client-protocol,auth}.ts`, `packages/testing/package.json` (`ws` dev dependency, `live:hub` script), root `package.json` (`live:hub`), `.env.example`, `packages/testing/test/live-*.test.ts`, `docs/04`, `docs/05`, `README.md` (run locally) | S4-02b | The real `@azure/web-pubsub` `WebPubSubServiceClient` (connection string) and the real `@azure/web-pubsub-client` (JSON protocol) run against the local hub in a test: token, connect, `connected` frame, add/remove, sendToGroup, sendToConnection, close user, group and all; a bad JWT signature is 401; the hub refuses to bind to a non-loopback address; `FakeLiveHub` passes the same behaviour suite as the local hub (one shared test table) | R-22 |
| **S4-02e** | API live module: `LiveTransport` with the Azure adapter (managed identity; connection string only local); `POST /live/token`, `POST /live/connections`, `POST /live/subscriptions`, `POST /live/subscriptions/remove`; fresh scope read, add-then-verify; `/v1/config` `live.mode`; per-user live rate limit; env validation; OpenAPI | backend-api | `apps/api/src/modules/live/` (new: `live.module.ts`, `live.controller.ts`, `live.service.ts`, `live-proof.ts`, `live-scope.repository.ts`, `transport/{live-transport,azure-live-transport}.ts`, `live-config.ts`), `apps/api/src/modules/config/`, `apps/api/src/config/env.ts`, `apps/api/src/app.module.ts`, `apps/api/package.json` (`@azure/web-pubsub`, `@azure/identity`), `apps/api/openapi.json`, `apps/web/src/api/schema.d.ts`, `apps/api/test/live-*.test.ts`, `docs/10`, `docs/08` §4, `docs/04`, `docs/05` | S4-02b, S4-02d (fake for tests) | The §4 S4-02e test list passes, including: the token has no roles or groups; another user's proof is 403; an out-of-scope, unknown or retired project id is dropped silently with the same response as an absent one; a user without `asset.read` joins nothing; scope revoked between add and re-check leaves the connection out of the group; 503 in poll mode; the URL and proof never appear in logs (log capture test); default-deny test passes; OpenAPI regenerated; boundary test: no DATOMS import | R-03, R-22, R-60, N-06 |
| **S4-02f** | API revocation processor and idle close; the listener also LISTENs `nexus_live`; remove `AccessChangedBus` | backend-api | `apps/api/src/modules/live/revocation/{revocation-processor,idle-close}.ts`, `apps/api/src/common/auth/access-change-listener.ts`, `apps/api/src/modules/admin-access/` and `admin-projects/` (bus removed), `apps/api/test/live-revocation*.test.ts`, `docs/08` §2a, §4, `docs/03` §4.4, `docs/runbooks/runbook.md` | S4-02c, S4-02e | **Backlog acceptance (b):** with `FakeLiveHub`, a viewer joined to `project:A` receives nothing sent to A after an admin revokes the grant (API route, direct SQL and a group grant revoke each tested), and the close happens within 2 s of the commit with the listener up and within 35 s with it down; a re-subscribe after the close joins nothing for A; a project retired by the `nexus_worker` role closes its group; 10 queued `user` rows for 3 users make 3 closes; an `all` row makes one hub-wide close and covers the rest; a failed close is retried and `attempts` counts; two API instances never close the same row twice (SKIP LOCKED); idle close closes a user 70 minutes after `last_seen_at` once and not a user seen 1 minute ago | R-03, R-60, N-06 |
| **S4-02g** | Worker publisher: `LivePublisher` port, Azure adapter, no-op (poll mode); message builder and chunker; hooks after the asset-state run and the live-poll tick; `details.live`; metric | datoms-integration | `apps/worker/src/publish/` (new: `live-publisher.ts`, `azure-live-publisher.ts`, `noop-live-publisher.ts`, `live-messages.ts`, `project-targets.ts`), `apps/worker/src/state/asset-state.ts` (returns the change sets), `apps/worker/src/jobs/asset-state.job.ts`, `apps/worker/src/poll/{live-poller,poll-store}.ts` (written asset ids), `apps/worker/src/jobs/live-poll.job.ts`, `apps/worker/src/config/env.ts`, `apps/worker/package.json`, `apps/worker/test/live-publish*.test.ts`, `docs/07` §5, `docs/03` §4.2 | S4-02b, S4-02d | **Backlog acceptance (a), worker half:** a fixture status change for an asset of project A produces exactly one `asset.updated` to `project:A` with the stored label and the `status_map` display; position only for a reviewed, not withheld category; unassigned, retired, `site_metric` assets and retired projects produce no `asset.updated`; 450 changes give 3 messages, each at most 200 and 64 KiB; one `values.updated` per project per tick; **no send to any group but `project:*`** (spy test plus grep test); a hub that throws or hangs never fails or delays the job by more than 10 s and is counted in `details.live.failed`; poll mode sends nothing; the number of connector calls is the same with 0 and 100 fake subscribers | R-21, R-22, N-03, N-07 |
| **S4-02h** | Infra: Web PubSub module (hub `nexus`, no event handlers, anonymous clients off, local auth off), role assignments for the API and worker identities, `LIVE_PROOF_KEYS` secret, env parameters, CSP `connect-src` for the hub host | devops | `infra/modules/webPubSub.bicep`, `infra/main.bicep`, `infra/env/{dev,prod}.bicepparam`, `apps/web/public/staticwebapp.config.json` (CSP), `docs/runbooks/runbook.md`, `docs/03` §6, `docs/04` | S0-02 (Azure access), Q103 | `az deployment what-if` clean; the resource has `disableLocalAuth: true` and no event handler; only the two managed identities hold data-plane roles; the CSP allows `wss://<hub host>` and nothing wider; the runbook has the key rotation step | N-06, R-22 |
| **S4-06a** | Web live client: `LiveClient` wrapper (the only `@azure/web-pubsub-client` import), `LiveProvider`, `useLiveProject`, proof handshake, subscribe and leave (reference counted), reconnect with jitter, 60 s fallback, `live.mode` from `/v1/config`, sign-out, "Live" indicator; lint rule for the import | frontend | `apps/web/src/live/` (new: `LiveProvider.tsx`, `useLiveProject.ts`, `live-client.ts`, `azure/azure-live-client.ts`, `router.ts`, `LiveStatus.tsx`, `index.ts`), `apps/web/src/app/providers.tsx`, `apps/web/src/api/queries/{useConfig,useLive}.ts`, `apps/web/src/test/{liveFake,live}.ts` (fake client, MSW), `apps/web/package.json`, `eslint.config.js` (restricted import), `apps/web/test/live-provider.test.tsx`, `docs/11` "Live updates", `docs/05` | S4-02b (schemas; MSW and fake client until S4-02e merges) | No connection in poll mode or without a live screen; one connection for several screens; every new connection id is proven before any subscribe; a `live.proof` with an unknown nonce is ignored; after a server close the client waits 0 to 10 s, reconnects, proves and re-subscribes; after 60 s without a subscription the indicator says "Live updates paused, refreshing every minute" and polling starts; sign-out disconnects; the token URL is never written to storage or the console; axe clean | R-22, R-03, N-09 |
| **S4-06b** | Web live consumers: patch the project asset list (pins and list) from `asset.updated`; boxes, side panel and device card refetch on hints; poll-mode and fallback intervals; 5-minute safety refetch; hidden-tab rule | frontend | `apps/web/src/live/handlers.ts`, `apps/web/src/api/queries/{useProjectLive,useDeviceCard}.ts`, `apps/web/src/features/project/ProjectPage.tsx`, `apps/web/src/features/equipment/DeviceCardPage.tsx`, `apps/web/test/live-project.test.tsx`, `apps/web/test/live-device-card.test.tsx`, `docs/11` (project page, device card), `docs/09` §4 | S4-06a | **Backlog acceptance (a), web half, and S4-06's "visible within a minute":** a pushed status change recolours that pin and its list row without a reload and without refetching the asset list; boxes refetch once for a burst of hints; a change older than the cached `statusSince` is ignored; an unknown `assetId` refetches the list; a message for a project the page did not subscribe is ignored; a hidden tab fetches only when visible again; in poll mode the page refetches every 60 s; a 404 after revocation shows not-found; no `@arcgis/*` import outside `components/map/arcgis/` (existing check) | R-21, R-22, R-24, R-25, R-23 |
| **S4-06c** | Web: 2D pulse for 10 s on a pushed status change (`MapMarker.pulse`), never in 3D; reduced-motion respected | frontend | `apps/web/src/components/map/arcgis/` (pulse drawing), `apps/web/src/live/handlers.ts`, `apps/web/test/map-pulse.test.ts`, `docs/09` §4 | S4-06b, **Q19** | As the answer to Q19 states. With the documented behaviour: only the changed pin pulses, for 10 s, 2D only; `prefers-reduced-motion` gives a static ring instead; nothing blinks constantly | R-21 |
| **S4-06d** | QA for S4-02 and S4-06: cross-process integration, real-API browser tests with the local hub, revocation timing, rule-4 check, message size, security tests; dev-cloud smoke once Azure exists | qa | `apps/web/e2e-api/live.spec.ts` (new), `apps/web/playwright.api.config.ts` (local hub as a third server), `apps/api/test/live-cross-process.test.ts`, `tests/load/live-hints.js` (k6, API side), `docs/14` (checklist lines) | S4-02b to S4-06b (S4-06c when built); dev smoke after S4-02h | §7 QA plan passes; results pasted in the PR; the dev-cloud smoke is a separate PR comment once Azure exists | R-03, R-22, R-60, N-03, N-04, N-07 |

**Estimate:**

| Task | Effort | Days |
|---|---|---|
| S4-02a | XS | 0.5 |
| S4-02b | S | 1 |
| S4-02c | S | 1.5 |
| S4-02d | M | 2 |
| S4-02e | M | 3 |
| S4-02f | M | 2.5 |
| S4-02g | M | 2.5 |
| S4-02h | S | 1 (after S0-02 and Q103) |
| S4-06a | M | 2.5 |
| S4-06b | M | 2 |
| S4-06c | XS | 0.5 (after Q19) |
| S4-06d | M | 2 |

- **About 21 days in total.** The backlog's 3 days (S4-02 2 days, S4-06 1 day) did not include:
  - the connection proof, the revocation outbox and idle close (security, R-03 and R-60);
  - working without Azure (local hub and fakes);
  - the fallback and safety refetch.
  - **Backend:** about 14 days (Ahmed and the agents), including 1 day of infra that waits for Azure.
  - **Frontend:** about 5 days (the colleague).
  - **QA:** 2 days.
- **Leaner option, about 18.5 days, if Ahmed prefers:**
  - Drop the local hub (S4-02d becomes the in-process fake only, 0.5 days). The browser tests then mock the socket with Playwright's `routeWebSocket` instead of running end to end, and nobody sees real push before Azure exists.
  - Drop idle close (0.5 days), which leaves Q105's exposure without a bound.
  - Not recommended: the first change loses the only end-to-end check before Azure, the second leaves an exposure open.
- **The critical path** is S4-02b → S4-02e → S4-02f, with S4-02c alongside. S4-02g and S4-02d run in parallel with the API work.

## 4. Task details

### S4-02a · Docs and ADR (architect, XS)
- Write ADR 0017 from the draft (`0017-live-push.md`), using the next free number when merging.
- Apply the §9 "S4-02a" edits exactly.
- Behaviour docs (`03`, `04`, `05`, `06`, `07`, `08`, `09`, `10`, `11`, `12`, `14`, runbook) change with their tasks (rule 11).

### S4-02b · Shared contract (backend-api, S)
1. **`live/messages.ts`:**
   - `liveEnvelopeSchema`;
   - `assetUpdatedSchema`, `valuesUpdatedSchema`, `liveProofSchema` (strict, with the refines of §2.2);
   - `liveMessageSchema` (discriminated union on `type`);
   - `parseLiveMessage(raw)`, which returns `{ ok, message } | { ok: false, reason }` and never throws (the web router uses it).
2. **`live/groups.ts`:** `projectGroup(projectId)` (lower-case UUID only, else throws) and `isProjectGroup(name)`. **No other group helper.**
3. **`live/limits.ts`:** `MAX_CHANGES_PER_MESSAGE = 200`, `MAX_LIVE_MESSAGE_BYTES = 65_536`, `MAX_PROJECTS_PER_SUBSCRIBE = 20`, `LIVE_PROOF_TTL_SECONDS = 43_200`.
4. **`schemas/live.ts`:**
   - `liveTokenResponseSchema { url, expiresAt }`;
   - `liveConnectionRequestSchema { connectionId (1 to 128, ^[A-Za-z0-9_=.-]+$), nonce (16 to 64 base64url) }`;
   - `liveSubscriptionRequestSchema { connectionId, nonce, proof (at most 200), projectIds (1 to 20 lower-cased UUIDs, unique) }`;
   - `liveSubscriptionResponseSchema { projectIds }`.
5. **`schemas/config.ts`:** `live: { mode: 'pubsub' | 'poll' }` (always sent; optional in the schema so older clients stay valid, as `displayFormat`).
6. **`problem-codes.ts`:** `live_connection_gone` (409).
7. **`sync-run.ts`:** optional `live { projects, messages, failed, skipped }` on `asset_state` and `live_poll` details. `skipped` is set in poll mode.
8. **`live/transport.ts`** (types only: no runtime code, no Azure import). The `LiveTransport` port that the API adapter, the worker adapter, `FakeLiveHub` and the local hub implement:
   - `clientAccessUrl(userId, minutes)`;
   - `addConnectionToGroup(group, connectionId)` and `removeConnectionFromGroup`;
   - `sendToGroup(group, message)` and `sendToConnection(connectionId, message)`;
   - `closeUserConnections(userId)`, `closeGroupConnections(group)`, `closeAllConnections()`.

   Every method rejects on failure. "Not found" is a typed result, not an error.

**Tests:** schema round trips and refusals; `projectGroup`; old `sync_run` rows still parse.

**Docs:** none here (the contract is described in `10` by S4-02e).

### S4-02c · Migration 0022 (database, S)

**`db/migrations/0022_live_revocation.sql`** (up and down; `db/schema.sql` updated to match; Kysely types regenerated; `db:check`).

1. **`access.live_revocation`:**

   | Column | Type | Rule |
   |---|---|---|
   | `id` | `bigint GENERATED ALWAYS AS IDENTITY` PK | Order of processing |
   | `kind` | `text NOT NULL` | CHECK `IN ('user','project','all')` |
   | `user_id` | `uuid` | NOT NULL exactly when `kind = 'user'` (CHECK). No FK, so a deleted user still closes |
   | `project_id` | `uuid` | NOT NULL exactly when `kind = 'project'` (CHECK). No FK |
   | `source` | `text NOT NULL` | `<table>:<op>` for the record, CHECK `^[a-z_.]+:[a-z]+$` |
   | `created_at` | `timestamptz NOT NULL DEFAULT now()` | |
   | `claimed_until` | `timestamptz` | Lease of the processor |
   | `processed_at` | `timestamptz` | NULL = pending |
   | `attempts` | `integer NOT NULL DEFAULT 0` | CHECK ≥ 0 |
   | `last_error` | `text` | CHECK at most 300 characters (sanitised by the API) |

   - Index `(id) WHERE processed_at IS NULL` (the processor's scan).
   - Not partitioned: a few rows a day. **Never deleted** (no DELETE grant to anyone but the migrator). The rows are the record of closes.
2. **`access.queue_live_revocation()`** (plpgsql, `SECURITY DEFINER`, owner `nexus_migrator`, `SET search_path = pg_catalog, pg_temp`, every name schema-qualified). It inserts the row(s) of §2.5 and then calls `pg_notify('nexus_live', '')`.
   - **Row triggers** `AFTER UPDATE OR DELETE` on `access.user_role`, `access.group_role`, `access.project_access`, `access.role`, `access.role_permission`, `access.permission`.
     - `UPDATE` queues only when a column that affects access changed: `IS DISTINCT FROM` on the row minus timestamps. So an `updated_at` touch queues nothing.
   - `AFTER UPDATE OF is_active ... WHEN (OLD.is_active AND NOT NEW.is_active)` and `AFTER DELETE` on `access.app_user`.
   - **Statement triggers** `AFTER TRUNCATE` on the same tables queue `all`.
   - `AFTER UPDATE OF retired_at ON core.project ... WHEN (OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL)` queues `project`.
   - **The existing `access.notify_access_change()` is not changed.** The cache invalidation stays as it is.
3. **Grants (`db/roles.sql`):**
   - `nexus_api`: `SELECT` and `UPDATE (claimed_until, processed_at, attempts, last_error)` on `access.live_revocation`. No INSERT (the trigger runs as definer), no DELETE.
   - `nexus_worker`: nothing. Its `core.project` retire still queues, through the definer.
   - `EXECUTE` on the function is revoked from `PUBLIC`.
4. **Down:** drop the triggers, the function and the table. It is lossy (the pending queue is lost); state this in the header.

**Tests (`db/test/live-revocation.test.ts`):**
- **The truth table**, as `nexus_api` and as `nexus_worker` where they may write:
  - a user grant delete gives `user`; a group grant delete gives `project`;
  - a grant insert gives nothing; a `user_role` delete gives `user`; a `group_role` delete gives `all`;
  - a `role_permission` delete gives `all`; deactivation gives `user`; activation gives nothing;
  - a project retire gives `project` (also by `nexus_worker`); a restore gives nothing;
  - a no-op update gives nothing; a truncate gives `all`; a rolled-back delete gives nothing.
- `NOTIFY nexus_live` is heard after commit.
- The grants: the API INSERT and DELETE give 42501; the API UPDATE of `kind` gives 42501; any worker access gives 42501.
- The function owner and `search_path` are pinned.

**Docs:**
- `docs/06` §1: the table, owner module `live`.
- `docs/06` §3: a new item "Live revocation outbox".
- `docs/06` §9: grants.

### S4-02d · Test doubles and local hub (backend-api, M)
1. **`LiveTransport` port:** the type comes from `packages/shared/src/live/transport.ts` (S4-02b), so `packages/testing` never imports an app.
2. **`FakeLiveHub`** implements the port and adds `connect(userId)`, `received(connectionId)`, `isOpen`, `groupsOf`, and failure injection (`failNext('sendToGroup', error)`, `delay(ms)`).
3. **Local hub** (`local-hub/`), started by `pnpm live:hub` (`LIVE_HUB_PORT`, default 8090; `LIVE_HUB_ACCESS_KEY` from `.env`, refusing a key shorter than 32 bytes).
   - **REST** under `/api/hubs/{hub}/…`: the operations of the port (generate token is not needed: with a connection string the SDK signs client tokens itself). The bearer JWT is checked with the access key (HS256) and its `aud`.
   - **WebSocket** `/client/hubs/{hub}?access_token=…`:
     - checks the client JWT (signature, `exp`, `aud`);
     - takes `sub` as the user id;
     - **ignores and refuses any roles** (no join or send from clients: a client frame other than a ping closes the connection with an error, as the real hub refuses unauthorised actions);
     - sends `system/connected`, then `message` frames (`from: group` / `from: server`);
     - closes with a `system/disconnected` frame.
   - Binds `127.0.0.1` only. An attempt to bind elsewhere throws.
   - Shares its state machine with `FakeLiveHub` (one core, two front ends).
4. **One behaviour suite** run against both front ends (`packages/testing/test/live-hub-behaviour.test.ts`), using the real Azure SDKs for the local hub.
5. **`.env.example`:** `LIVE_HUB_PORT=`, `LIVE_HUB_ACCESS_KEY=`, `WEB_PUBSUB_CONNECTION_STRING=` (with "local only" comments). **`README.md`** "Run locally": how to turn push on.

**Docs:**
- `docs/04`: `ws` (dev dependency of `packages/testing` only), the three variables.
- `docs/05`: `packages/testing/src/live/`; the `docker-compose.yml` comment ("Web PubSub emulator later") becomes "local hub: `pnpm live:hub`".

### S4-02e · API live module (backend-api, M)

**Config (`apps/api/src/config/env.ts`, `live-config.ts`):**

| Variable | Rule |
|---|---|
| `LIVE_MODE` | `pubsub` \| `poll`. Default `poll` when `APP_ENV=local`; required in dev and prod. |
| `WEB_PUBSUB_ENDPOINT` + `WEB_PUBSUB_HUB` | Required with `pubsub`. https only, except loopback when local. |
| `WEB_PUBSUB_CONNECTION_STRING` | Only with `APP_ENV=local` and a loopback endpoint (startup error otherwise; the error names the variable, never its value). |
| `LIVE_PROOF_KEYS` | Required with `pubsub`. Comma-separated base64 keys of at least 32 bytes; at most 3. |
| `LIVE_RATE_LIMIT_PER_MINUTE` | Default 60, 1 to 600. |
| `LIVE_IDLE_CLOSE_MINUTES` | Default 70, 30 to 1440 (used by S4-02f). |

In Azure the credential is `DefaultAzureCredential` (managed identity).

**Endpoints** (controller methods; every one `Cache-Control: no-store`):
1. **`POST /v1/live/token`**, `@AnySignedIn()`:
   - `transport.clientAccessUrl(ctx.userId, 60)` returns `{ url, expiresAt }`;
   - roles and groups are never passed (a unit test inspects the call and, for the local hub, decodes the JWT: no `role` claim);
   - 503 in poll mode.
2. **`POST /v1/live/connections`**, `@AnySignedIn()`:
   - makes the proof (§2.4) and `sendToConnection(connectionId, live.proof)`;
   - a not-found connection is swallowed;
   - always **202 `{}`**.
3. **`POST /v1/live/subscriptions`**, `@RequirePermission('project.read', 'asset.read')`:
   1. Verify the proof for `ctx.userId` (403 "Live connection not verified.").
   2. `LiveScopeRepository.allowedProjects(ctx, ids)`: one query, **not cached**. `access.user_project_ids(userId, tokenGroupIds)` or all projects, intersected with the ids, `core.project.retired_at IS NULL`, and the caller's current permissions read from the database for the token's groups (`access.user_roles`), so a just-removed `asset.read` also counts.
   3. `addConnectionToGroup` for each allowed id (a not-found connection gives 409 `live_connection_gone`).
   4. Run step 2 again and `removeConnectionFromGroup` for any id no longer allowed.
   5. Return the ids still joined.

   Unknown, out-of-scope and retired ids are absent from the answer, and the answer is the same whichever of these applies.
4. **`POST /v1/live/subscriptions/remove`**, `@AnySignedIn()`: verify the proof, `removeConnectionFromGroup` for each id (not-found ignored), return the ids.

**Also:**
- **Rate limit:** a fixed one-minute window per user across the four routes (`LIVE_RATE_LIMIT_PER_MINUTE`), in memory per instance like `08` §6; 429 with `Retry-After`. The global limits still apply.
- **Logging:** pino `redact` for `url`, `proof`, `access_token` and `nonce` in any logged object. Request bodies of `/live/*` are never logged. A test captures the logs of a full handshake and finds neither the URL nor the proof.
- **`/v1/config`:** `live: { mode }`.
- **Errors from Web PubSub** (timeout 5 s per call): 503 problem with the fixed detail, logged with the correlation id.

**Tests (`apps/api/test/live-*.test.ts`, `FakeLiveHub` through a provider override):**
- token claims;
- the proof: own, another user's, expired, tampered, a second key (rotation), unknown nonce;
- 202 for existing and missing connections (same body);
- **the scope matrix:**
  - users: admin all projects, leadership, a PM of A, a site user of A, a viewer granted A, a viewer without a grant, a user with no `asset.read` (a test role);
  - data: projects A, B and a retired one;
  - joined ids exactly as expected; a dropped id gives the same body as an absent one;
- **add-then-verify:** revoke the grant inside the fake's `addConnectionToGroup` hook; the connection ends outside the group;
- 409 on a closed connection; 20-id cap (422 at 21);
- rate limit; poll mode 503; log redaction; default deny; OpenAPI current.

**Docs:**
- `docs/10`: the four rows, `/config` `live`, the problem code, the message format section rewritten from §2.2, `summary.updated` struck with "not sent (ADR 0017)", `sync.status` "later (ADR 0017)".
- `docs/08` §4: the token, the proof, the join rules, rate limit.
- `docs/04`: variables.
- `docs/05`: the API tree.

### S4-02f · Revocation processor and idle close (backend-api, M)
1. **Listener:** `AccessChangeListener` also runs `LISTEN nexus_live` and exposes `onLiveWake(handler)` and `onProven(handler)`. The probe logic is unchanged.
2. **`RevocationProcessor`** (`OnApplicationBootstrap`, only when `LIVE_MODE=pubsub`):
   - **Runs on:** a wake-up (debounced 100 ms), a 30 s timer, and each time the listener is proven again.
   - **One pass:**
     1. claim: `UPDATE … SET claimed_until = now() + 30 s WHERE id IN (SELECT id … WHERE processed_at IS NULL AND (claimed_until IS NULL OR claimed_until < now()) ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING …`;
     2. merge (§2.5);
     3. call the transport, at most 4 at a time, 5 s each;
     4. on success set `processed_at`; on failure set `attempts + 1` and a sanitised `last_error` (300 characters) and clear the lease;
     5. repeat while a full batch was claimed.
   - **Metric** `nexus.live.revocation_pending_seconds`. A log `nexus.live.revocation_failed` with kind and counts, never ids in bulk.
3. **`IdleClose`:** every 5 minutes, in a transaction with `pg_try_advisory_xact_lock(hashtext('nexus-live-idle-close'))`:
   - pick users with `last_seen_at` in `[now − idle − 10 min, now − idle)` that were not closed for idleness in the last `idle` minutes (kept in memory; a duplicate close after a restart is harmless);
   - `closeUserConnections` for each (at most 500 a pass).
4. **Remove `AccessChangedBus`:** delete `access-changed.ts` and its `emit` calls in `admin-access` and `admin-projects`, and the tests of the emit. The database triggers now cover every case the bus did.

**Tests:**
- the acceptance list in §3 (S4-02f row), with the listener up, with it down (timer path), and with a lost-then-proven listener;
- two processors on one database;
- a transport that fails twice then works;
- idle close with a fake clock.

**Docs:**
- `docs/08` §2a: replace "In-process signal for S4-02" and "Requirement for S4-02 (live revocation)" with the outbox text.
- `docs/08` §3: replace "also signals `AccessChangedBus`" with "queues a live close (outbox)".
- `docs/08` §4: the revocation table of §2.5 and idle close.
- `docs/03` §4.4: the failure rows.
- `docs/runbooks/runbook.md`: "Live revocation pending" alert and what to do (check Web PubSub health, `access.live_revocation` pending rows, `last_error`).

### S4-02g · Worker publisher (datoms-integration, M)
1. **Config:** `LIVE_MODE`, `WEB_PUBSUB_ENDPOINT`, `WEB_PUBSUB_HUB`, `WEB_PUBSUB_CONNECTION_STRING` (same rules as the API). No proof key: the worker never handles connections.
2. **`LivePublisher` port:** `sendToProject(projectId, message)`, built on `projectGroup`. Adapters:
   - `AzureLivePublisher` (`@azure/web-pubsub` `sendToGroup`, JSON);
   - `NoopLivePublisher` (poll mode, counts `skipped`);
   - in tests, `FakeLiveHub`.
3. **`live-messages.ts`** (pure):
   - `buildAssetUpdated(projectId, at, changes)` returns messages, each validated with the strict shared schema before sending;
   - chunked at 200 changes **and** 64 KiB (measured `Buffer.byteLength` of the JSON).
4. **`project-targets.ts`:** one query per run for the changed asset ids:
   - `core.asset` (`project_id`, `kind`, `retired_at`, `source_type_id`) joined to `core.project` (`retired_at IS NULL`);
   - plus `telemetry.status_map` for the display.

   For the poll: `SELECT DISTINCT project_id` for the written ids (non-retired project, any `kind`).
5. **Asset-state hook:**
   - `runAssetStateSync` returns the committed `statusChanges` and `locationChanges` (with the values written), changing no write logic;
   - `publishAssetChanges` runs after the data commits and before the `sync_run` row (step 8); publishing never changes the run's `status`;
   - the location again passes `isLocationWithheld` with the run's `privacy` object.
6. **Poll hook:**
   - `PollStore.writeBatch` returns the asset ids whose `latest_packet` it replaced;
   - `LivePoller` gathers them per tick;
   - `LivePollJob` publishes one `values.updated` per project after the tick.
7. **Sending:** at most 8 at a time, 5 s per call, 10 s budget per run (the rest is counted `failed`), one try. Never throws; never awaited by the leader-loss path (aborts with the term `signal`).
8. **Counts:** publish after the data transactions commit and **before** inserting the run's `sync_run` row, so `details.live` lands in the same row. The data is already committed, so a hint never comes before its data. The metric `nexus.live.publish_failed` counts failures.

**Tests:** the acceptance list in §3 (S4-02g row); fixture replay of two asset-state runs with a status flip; a 5,000-asset replay sends at most one `values.updated` per project per tick within the 10 s budget against `FakeLiveHub` with 1 ms latency.

**Docs:**
- `docs/07` §5: the `asset-state` and `live-poll` rows ("then publish …", replacing "and the Web PubSub messages (docs/10, a later task)").
- `docs/03` §4.2: the publish step text (no `summary`).
- `docs/05`: the worker tree `publish/`.

### S4-02h · Infra (devops, S; waits for S0-02 and Q103)
- **`webPubSub.bicep`:**
  - SKU and units from parameters (Q103);
  - `disableLocalAuth: true`, `disableAadAuth: false`, public network access as Q20 decides;
  - hub `nexus` with **no event handlers** and anonymous connect off;
  - diagnostic settings to Log Analytics.
- **Roles:** "Web PubSub Service Owner" for the API and worker managed identities. A custom role with only send for the worker if the data actions allow it (security point 6).
- **Key Vault:** secret `live-proof-keys`, referenced by the API Container App.
- **CSP** (`staticwebapp.config.json`, coordinated with S7-02): `connect-src` adds `wss://<hub host>` (exact host per environment).
- **Docs:** `docs/03` §6, `docs/04` platform row, runbook (deploy, key rotation every 90 days, "Web PubSub down").

### S4-06a · Web live client and provider (frontend, M)
1. **`live-client.ts`:** the `LiveClient` interface (`start(getUrl)`, `stop()`, `on('connected' | 'disconnected' | 'stopped' | 'message')`).
   - `azure/azure-live-client.ts` wraps `WebPubSubClient` with `WebPubSubJsonProtocol()` and `autoReconnect: true`.
   - The URL callback calls `POST /v1/live/token` on each connect.
   - ESLint `no-restricted-imports` for `@azure/web-pubsub-client` outside `src/live/azure/`.
2. **`LiveProvider`:**
   - reads `useConfig().live.mode`;
   - holds the connection, the current proof (per connection id) and the reference-counted project set;
   - exposes `status: 'off' | 'connecting' | 'live' | 'fallback'`.
   - **Handshake:** on `connected`, `POST /live/connections` with a fresh nonce, wait up to 10 s for the matching `live.proof` (3 tries, then fallback and reconnect), then `POST /live/subscriptions` for the set.
   - Server close: a 0 to 10 s jitter before reconnecting. 409 `live_connection_gone`: reconnect. 403 on subscribe: one new proof, then reconnect.
3. **`useLiveProject(projectId)`:** subscribe on mount, leave on unmount; returns `status`.
4. **Router (`router.ts`):**
   - `parseLiveMessage`;
   - drop messages for projects not in the set;
   - dispatch to the handlers registered by S4-06b;
   - count drops (dev console only, never the payload).
5. **`LiveStatus.tsx`:** a small text indicator in the project page header (`role="status"`): "Live", "Connecting…", "Live updates paused, refreshing every minute", nothing in poll mode. Text, not colour alone (N-09).
6. **Sign-out:** `stop()` and clear (the existing sign-out hook).

**Tests (`test/live-provider.test.tsx`, fake client and MSW):** the S4-06a acceptance list; 44 px is not relevant (no control); axe on the indicator.

**Docs:** `docs/11` "Live updates" rewritten from §2.6; `docs/05` web `live/` line.

### S4-06b · Web live consumers (frontend, M)
1. **`handlers.ts`:**
   - **`asset.updated`:**
     - `queryClient.setQueryData` on `[...projectsQueryKey, 'live', id, 'assets']` (infinite pages): spread the change into the matching item under the monotonic rule;
     - an unknown id invalidates the list;
     - then invalidate `equipment` and `energy` summaries with a 0 to 2 s jitter, merged.
   - **`values.updated`:**
     - invalidate the two summaries (merged);
     - the open device card of that project: `assetQueryKey(id)`.
   - Hidden tab: `refetchType: 'none'`, then a refetch on `visibilitychange`.
2. **Project page:** `useLiveProject(project.id)`; the live queries get:
   - `refetchInterval` 60 s in poll mode or fallback;
   - 5 minutes (`LIVE_SAFETY_REFETCH_MS`) while live;
   - `refetchIntervalInBackground: false`.
3. **Pins:** no map change. The markers are built from the patched list, and `MapView` already applies only the changed features (`arcgis/factory.ts`, `applyEdits`).
4. **Device card:** `useLiveProject(card.projectId)` when the card has a project. The existing 404 handling covers revocation.
5. **Side panel:** its values come from the energy summary (`11`), so the summary refetch covers it.

**Tests (`test/live-project.test.tsx`, `test/live-device-card.test.tsx`):** the S4-06b acceptance list; the asset list row label changes with the pin (text, N-09); axe.

**Docs:**
- `docs/11`: project page "Data" (live and poll), device card "Live" (replacing "none yet").
- `docs/09` §4: "Live updates" (patched list, `MapView` diff; no layer rebuild).

### S4-06c · Pulse (frontend, XS; waits for Q19)
Build exactly what Q19 answers. If the answer keeps the documented behaviour (`09` §4, R-21):
- `MapMarker.pulse` is set for 10 s on assets whose status changed by push;
- 2D only (ADR 0008 item 4);
- `prefers-reduced-motion` gives a static ring;
- never on a refetch or on first load.

### S4-06d · QA (qa, M)
See §7.

## 5. Order of work

```
S4-02a (docs, first)
S4-02b ──┬── S4-02d ──┬── S4-02e ── S4-02f ──┐
         │            └── S4-02g ─────────────┤
S4-02c ──┴────────────────────── (S4-02f) ────┤
S4-02b ── S4-06a (MSW + fake client) ── S4-06b ┴── S4-06d
Q19 ── S4-06c (after S4-06b)
S0-02 + Q103 ── S4-02h ── dev-cloud smoke (S4-06d item 8)
```

- **Backend:** S4-02b and S4-02c first (in parallel); then S4-02d; then S4-02e and S4-02g in parallel; then S4-02f.
- **Frontend:** S4-06a can start once the S4-02b schemas are committed, on MSW and the fake client. Switch to the local hub when S4-02d and S4-02e merge.
- **Nothing waits on DATOMS** (fixtures drive the worker; ADR 0005 holds). Only S4-02h and the cloud smoke wait on Azure.

## 6. Design review against the hard rules and ADRs

| Rule / ADR | How the plan meets it |
|---|---|
| 1 Data as reported | `asset.updated` carries the stored DATOMS label, the admin's `status_map` bucket (as the REST list does) and the times Nexus observed the change. No value, threshold, alarm or computed figure. The client patches only fields the API itself returns and computes no status or freshness. A missing field stays absent, never 0. |
| 2 DATOMS only in datoms-client | Nothing new touches DATOMS. The worker publishes from its own committed data. The API and web never import DATOMS code (boundary tests). |
| 3 Nothing hard-coded | No site, type, parameter or status list. Groups are built from project ids. Limits are technical constants (ADR 0017); rate limit, idle close and mode come from env. |
| 4 Users never add DATOMS calls | Subscribing, reconnecting and refetching touch only the API, the database and Web PubSub. Test: the connector call count is identical with 0 and 100 subscribers (S4-02g); k6 check (S4-06d). |
| 5 DATOMS limits | Unchanged: no new DATOMS call, no change to the budget or the poll. |
| 6 Permission and scope on every endpoint | `/live/token` and `/live/connections`: `@AnySignedIn` (`10` lists them). `/live/subscriptions`: `@RequirePermission('project.read','asset.read')` plus a fresh per-project scope read. `/remove`: `@AnySignedIn` plus the proof. The default-deny test covers all four. Server-side joins only; out-of-scope ids are dropped silently (ADR 0008). |
| 7 ArcGIS only behind MapView | No ArcGIS change. Pins update through the `MapView` markers prop; the pulse (S4-06c) is drawn inside `components/map/arcgis/`. |
| 8 Never delete; BIM-ready | No synced row is touched. The outbox has no DELETE grant. 0001 is untouched; new migration 0022 plus `db/schema.sql`; `db:check`. |
| 9 Time | Messages carry UTC ISO times. The web shows Dubai time where a time is shown. |
| 10 Secrets | No Web PubSub key in the cloud (managed identity, local auth off). `LIVE_PROOF_KEYS` only from Key Vault or the local `.env`. The client URL and the proof are never logged. |
| ADR 0004 | One worker, no queue. Publishing is a side step of the existing jobs. |
| ADR 0005 / 0006 | Not affected (no DATOMS call, no interval change). |
| ADR 0007 | Not affected (no rollup or partition change). The outbox is small and unpartitioned. |
| ADR 0008 | Implemented: slim messages, a token without join rights, server-side joins, close on access change, `LIVE_MODE=poll` fallback. Amended by ADR 0017: no `summary.updated`; `portfolio`, `admins` and `sync.status` deferred. |
| ADR 0009 | `asset.updated` only for `kind = 'physical'`; `values.updated` for any kind (Box 3 shows site records). |
| ADR 0010 | Values hint from the bulk poll; status and position from the asset-state job (ADR 0013, Q54), as `07` §3.6 already says. |
| ADR 0012 (D21-06) | A worker-retired project closes its group (trigger on `core.project.retired_at`), the follow-up recorded by D21-06f. Scope stays by project id; the link table is never used. |
| ADR 0013 | Freshness labels stay the API's; the 5-minute safety refetch keeps them right when nothing arrives. |
| ADR 0014 | Push delivers DATOMS data and Nexus's own connection state only; no placeholder, no derived figure. |
| ADR 0015 §9 | `event.created` stays with D21-04f on `project-events:{id}`; the subscribe design takes a second group kind. |
| R-03, R-60 | Fresh scope at join; add-then-verify; trigger-fed outbox closes on every reducing change from any writer; idle close for Entra-side removal (Q105). |
| R-22, N-03 | Status: asset-state (60 s) + push (seconds). Values: poll (60 s) + push and a refetch (seconds). Within 2 poll intervals of DATOMS. |

## 7. QA plan (S4-06d plus each task's own tests)

1. **Unit:**
   - message schemas and chunking (200 changes, 64 KiB, mixed status and position);
   - proof sign and verify (rotation, expiry, tampering, wrong user, wrong nonce);
   - `projectGroup`;
   - the merge of revocation rows;
   - the client router (unknown type, wrong project, old change).
2. **Database:**
   - migration 0022 up, down, up;
   - the trigger truth table;
   - the grant matrix;
   - `db:check`.
3. **Cross-process integration** (`apps/api/test/live-cross-process.test.ts`; one `FakeLiveHub`, the real API module, the real worker publisher and asset-state code on the test database with fixtures):
   1. A viewer granted A and a PM of B connect, prove and subscribe (the viewer asks for A and B and joins only A).
   2. A fixture status flip on an A asset reaches the viewer as one `asset.updated` with the stored label; the PM of B receives nothing.
   3. Revoking the viewer's grant closes the viewer within 2 s. The next A message reaches nobody, and a re-subscribe joins nothing.
   4. Retiring B through the worker role closes the PM's connection.
   5. A spy on the hub shows **no send to any group but `project:*`** during the whole test (**backlog acceptance (c)**).
4. **Real-API browser test** (`apps/web/e2e-api/live.spec.ts`; Playwright starts the local hub, the API with `LIVE_MODE=pubsub` and the hub connection string, and Vite; the run's own `nexus_e2e_api_<suffix>` database):
   1. **(a)** A site user opens project A; the asset list shows `running`. The spec writes a status change (asset-state code on fixtures, or the publisher with a seeded change). **Without a reload** the row label and the pin's `colorKey` change (`e2e/pins.ts` hook) within 10 s, and the box counts follow. The network log shows no `GET …/assets` refetch for a known asset.
   2. **(b)** The admin revokes the site user's grant through `DELETE /v1/admin/project-access/{id}`. The site user's socket closes within 5 s and the page shows not-found after its refetch. A message the spec then sends to `project:A` is not received (hub delivery log).
   3. **Fallback:** stopping the hub shows "Live updates paused, refreshing every minute" after 60 s, and a value change appears by polling. Restarting the hub brings back "Live".
   4. Axe clean; no sideways scroll at 1440 and 390 px.
5. **Timing (R-22, S4-06 acceptance):** in the e2e run, the time from the asset-state commit to the pin change is under 10 s, and from a poll write to the boxes' refetch under 5 s. Results recorded in the PR.
6. **Load (API side, `tests/load/live-hints.js`, k6):** 1,000 virtual pages, each refetching two summaries on a hint every 60 s plus the 5-minute safety refetch, at 500 projects / 25,000 assets: p95 under 300 ms (N-04). `integration.api_call` shows the same DATOMS calls as a run with no users (N-07).
7. **Security tests (with the security-reviewer):**
   - another user's connection id with and without a proof;
   - a replayed proof after reconnect;
   - a 21-id subscribe;
   - 61 calls a minute;
   - an out-of-scope id answer identical to an absent one;
   - the log capture (no URL, no proof);
   - the local hub refusing a non-loopback bind and a client frame;
   - `WEB_PUBSUB_CONNECTION_STRING` refused with `APP_ENV=dev`.
8. **Dev-cloud smoke (after S4-02h):** the same e2e flow against the dev Web PubSub with managed identity. This checks the local hub's protocol subset. Also: a hub-wide close with 50 test clients reconnects all within 15 s; `disableLocalAuth` is confirmed (a connection-string call fails).
9. **Regression:** the project page, device card, energy page, admin access and admin projects suites (the bus removal), and the access-cache listener tests stay green.

## 8. Security review points (for the security-reviewer on each PR)

1. **Token (S4-02e):**
   - identity only: `userId = app_user.id`, no roles, no groups, 60 minutes;
   - returned with `no-store`;
   - never logged (pino redact plus no body logging);
   - held in memory by the client only.
2. **Connection ownership (S4-02e, S4-06a):**
   - the HMAC proof is bound to hub, connection id, user id, nonce and expiry, delivered only to the connection, and compared in constant time;
   - the key is at least 32 bytes, from Key Vault, and rotatable through the key list;
   - 202 whatever the connection's state, so no oracle;
   - the client ignores a proof with a nonce it did not ask for.
   - **This settles the open point of `08` §4. The security-reviewer signs it off in S4-02e.**
3. **Scope at join:**
   - both permissions; scope and retired state read fresh from the database (not the cache) for the token's groups;
   - add, then verify;
   - at most 20 ids;
   - out-of-scope, unknown and retired ids give identical answers.
4. **Revocation:**
   - DB triggers, so every writer is covered, including manual SQL, migrations and the worker;
   - the `SECURITY DEFINER` function has a pinned `search_path`, schema-qualified names and no `EXECUTE` for `PUBLIC`;
   - the outbox survives restarts; merged closes;
   - an alert when a row waits more than 60 s;
   - idle close bounds Entra-side removal (Q105).
5. **Message content:**
   - no parameter values;
   - positions only under `isLocationShown`; physical assets of non-retired projects only;
   - the publisher can address only `project:*`; nothing is sent to `portfolio` (test);
   - the client checks `projectId` against its own set.
6. **Least privilege on Web PubSub:**
   - managed identities only, local auth off, no event handlers (clients cannot send or join);
   - the worker ideally has a send-only custom role. If Azure's data actions do not allow one, both apps hold "Service Owner" and that is recorded as accepted risk in S4-02h.
7. **Abuse:**
   - per-user live rate limit plus the global limits;
   - body limit;
   - validated connection ids;
   - a proof lives 12 hours;
   - `/live/connections` costs one outbound message, so it is limited per user.
8. **Local-only paths:**
   - `WEB_PUBSUB_CONNECTION_STRING` only with `APP_ENV=local` and a loopback endpoint;
   - the local hub binds `127.0.0.1` only, checks its JWTs, refuses client frames, and is never in an image (`packages/testing` is a dev dependency; `check-api-dist` style test that `dist/` holds no `local-hub`).
9. **Client:**
   - messages are validated with zod; text is rendered as React text only;
   - the CSP allows only the exact hub host;
   - sign-out disconnects and clears.
10. **Availability:**
    - publishing never fails or delays a worker job by more than 10 s;
    - Web PubSub down means polling every 60 s;
    - the processor retries;
    - a hub-wide close spreads reconnects over 10 s.

## 9. Exact doc edits (applied by the task named in brackets)

**`docs/adr/0017-live-push.md` [S4-02a]:** the draft next to this plan, unchanged except the status date.

**`docs/00-README.md` [S4-02a]:**
- ADR table, new row after 0016: "| 0017 | Live push: connection proof, revocation outbox, hint-only messages (implements and amends 0008: no `summary.updated`; `portfolio`, `admins`, `sync.status` deferred) |".
- Row 0008: append " (live push details and amendments: 0017)".
- "Open questions" row: "Q1–Q88" becomes the current range (up to Q105, or as numbered).

**`docs/source/backlog.md` [S4-02a]** (and the spreadsheet by hand):
- **S4-02:**
  - Step 1: replace "no parameter values; values.updated hint; summary.updated; chunked well under 1 MB (docs/10, ADR 0008)" with "no parameter values; `asset.updated` (status and position changes) and a `values.updated` hint; no `summary.updated` (ADR 0017); at most 200 changes and 64 KiB per message (docs/10, ADR 0008, ADR 0017)".
  - Step 3: replace "Settle with the security-reviewer how the API confirms a connectionId belongs to the caller." with "The API confirms the connection belongs to the caller with a proof sent to the connection (ADR 0017); access reductions are queued by database triggers (`access.live_revocation`) and closed by the API."
  - Step 4: "(status and position from the Asset List every 300 s, Q54)" becomes "(status and position from the Asset List every 60 s, Q54, D21-02)".
  - Add step 5: "5. Build plan: `docs/sprints/S4-live-push.md` (S4-02a to S4-02h, S4-06d QA; migration 0022; ADR 0017)."
  - Estimate: "about 14 (plan)".
  - Acceptance check: append "; nothing at all is sent to `portfolio` in phase 1 (ADR 0017)".
- **S4-06:**
  - Steps: add "3. Patch pins from `asset.updated`; refetch boxes, side panel and device card on hints; poll every 60 s in poll mode and after 60 s without push; 5-minute safety refetch. 4. Build plan: `docs/sprints/S4-live-push.md` (S4-06a to S4-06d)."
  - External blocker: "Q19 (pulse only, S4-06c)".
  - Estimate: "about 7 (plan, incl. QA)".
- **A new section** "S4 live push (ADR 0017)" with one row per task of §3, in the D21-06 format.
- **D21-04f:** Depends on: unchanged. Add to Steps: "Joins `project-events:{id}` through the S4-02e subscribe endpoint (a second group rule) with the same proof."
- **D21-06f:** add "The worker retirement closes live groups through the 0022 trigger on `core.project.retired_at` (no worker code)."
- **S0-02:** add to Steps: "Web PubSub: local auth off, no event handlers, managed identity roles (S4-02h)."
- **S7-02:** add to step 4: "`connect-src` includes the exact Web PubSub host (S4-02h)."
- **S8-02:** add: "Alert on `nexus.live.revocation_pending_seconds` > 60 and `nexus.live.publish_failed`; decide `sync.status` / data-delayed banner (deferred by ADR 0017)."

**`docs/scope/api-availability.md` [S4-02a]:** row S4-02, Decision cell: replace "`event.created` comes back with D21-04f after S4-02." with "No `summary.updated` (the boxes refetch on the hints) and no `sync.status` yet (ADR 0017). `event.created` comes back with D21-04f after S4-02."

**`docs/open-questions.md` [S4-02a]:**
- Add Q103, Q104, Q105 (§10).
- Q19, Blocks cell: append "; S4-06c (the pulse task) waits for it".
- Q20, Blocks cell: append "; Web PubSub client endpoint exposure (S4-02h): browsers must reach `wss://<hub>` (Q104)".

**Behaviour docs, with their tasks:**
- `docs/03` §2 Live push row, §4.2, §4.3, §4.4 [S4-02e, S4-02f, S4-02g]
- `docs/04` variables, libraries, local development [S4-02d, S4-02e, S4-02g, S4-02h]
- `docs/05` trees and `docker-compose.yml` comment [S4-02d, S4-02e, S4-02g, S4-06a]
- `docs/06` §1, §3, §9 [S4-02c]
- `docs/07` §5 [S4-02g]
- `docs/08` §2a, §3, §4 [S4-02e, S4-02f]
- `docs/09` §4 [S4-06b, S4-06c]
- `docs/10` live rows, `/config`, problem code, message format [S4-02e]
- `docs/11` live updates, project page, device card, states ("stale (data delayed banner from `sync.status`)" becomes "later, ADR 0017") [S4-06a, S4-06b]
- `docs/12`, a new row under triggers: "Hub-wide live closes (`kind = all`) frequent at more than 2,000 connections → consider a connection registry and re-checking (ADR 0017)"; and in the estimates: "live: about 2 Web PubSub messages per subscribed connection per minute; about 2 to 4 API reads per open project page per minute" [S4-06d]
- `docs/14` checklist [S4-06d]:
  - "Every live join needs the connection proof and a fresh scope read; nothing is sent to `portfolio`";
  - "Every access-reducing change queues an `access.live_revocation` row (trigger test)".
- `docs/runbooks/runbook.md` (live push section: modes, local hub, revocation alert, key rotation, Web PubSub down) and `docs/runbooks/handover.md` (the "Live push" line points to this plan) [S4-02f, S4-02h]
- `docs/guide/user-guide.md` (the "Live" indicator and what "refreshing every minute" means) [S4-06a]

## 10. New open questions

The numbers are provisional. This plan was written without a shell, so `git log --all -G "Q103"` was not run. `main` ends at Q98; the caller reports Q99 to Q102 on other branches. Renumber when S4-02a merges if Q103 to Q105 are taken.

| # | Question | For | Blocks |
|---|---|---|---|
| Q103 | **Azure Web PubSub tier and identity.** Which tier and how many units for dev (Free: 20 connections) and prod (Standard, 1 unit = 1,000 connections; messages above the included daily quota are billed)? Is the cost approved? May the resource have local auth (access keys) turned off, with only the API's and worker's managed identities holding data-plane roles? | Innovo IT / Ahmed | S4-02h and the dev-cloud smoke only. The code, tests and local hub do not wait. |
| Q104 | **WebSocket on Innovo's networks.** Can browsers on Innovo office, site and VPN networks open `wss://` connections to `*.webpubsub.azure.com` (port 443), and is there a TLS-inspecting proxy that blocks or cuts long-lived WebSockets? If not, those users silently fall back to refreshing every 60 s (still within R-22's 2 poll intervals for values, about 2 minutes for status). | Innovo IT | Nothing (fallback works); tells whether live push reaches most users. Related to Q20. |
| Q105 | **How long may someone disabled in Entra keep receiving live status and positions on a page they already have open?** Nexus does not see Entra changes (ADR 0008: no Graph). Removal inside Nexus (roles, project access, deactivation) closes live connections at once. A person disabled only in Entra keeps REST until their token expires (about 60 to 90 min). The plan closes the live connections of users who have made no API call for 70 minutes, which gives about 75 minutes. Options: (a) 70 minutes as planned; (b) shorter (for example 30 minutes, which makes open pages reconnect more often); (c) also close every connection once a day at 03:00 Dubai. | Innovo (security) / Ahmed | Nothing (the default is 70 minutes, an environment value). |
